/** One session on a running host, with its own client, deadline, and cleanup. */
import type { ExecutorAttempt } from '../agent/executor.ts';
import type { AgentContext } from '../agent/invocation.ts';
import type { ResolvedConfig, ResolvedTarget } from '../config/resolve.ts';
import type { TargetSession } from '../engine/surface.ts';
import type { DebugTrace } from '../internal/debug.ts';
import { classifyError, ConfigurationError, InfrastructureError, serializeError, TestTimeoutError, type E2EError, type SerializedError } from '../internal/errors.ts';
import { uuidv7 } from '../internal/ids.ts';
import { Deadline, MAX_TIMER_MS, withTimeout } from '../internal/time.ts';
import { createAttemptArtifacts, type AttemptArtifacts, type ContextArtifacts } from './artifacts.ts';
import { AttemptBudget } from './budget.ts';
import type { EngineHost, RestoredState, SessionPlan } from './engine-host.ts';
import { createClient, type Client, type ClientEnvironment } from './client.ts';
import { routeDownloads } from './downloads.ts';
import { redactForSession, sessionLedger } from './secrecy.ts';
import { StepRecorder, type StepRecorderOptions } from './steps.ts';
import { ModelAdapters } from './model-adapters.ts';

export interface StandaloneSessionOptions {
  readonly overrides?: object | undefined;
  readonly parentBudget?: AttemptBudget;
  readonly signal: AbortSignal;
  /** Session deadline from launch, positive and finite; omit for an unlimited session. */
  readonly timeoutMs?: number | undefined;
  readonly agent?: string | undefined;
  readonly onProgress?: StepRecorderOptions['onProgress'];
  /**
   * The record of the attempt this session is one context of, in place of a
   * record of its own: a context `launch()` makes files its steps
   * and artifacts in its test's. That recorder controls progress and redaction.
   */
  readonly report?: SessionReport | undefined;
  /**
   * Makes closing the way the session's owner cancels what runs on it.
   * Absent, a step still running at close was not awaited and fails the
   * attempt as `STEP_NOT_AWAITED`.
   */
  readonly cancelsOnClose?: {
    /** What an operation started after the close fails with. */
    readonly closed: () => E2EError;
    /** What a step still running at the close fails with; `call` is its api and, when it has one, its quoted label. */
    readonly cut: (call: string) => E2EError;
  };
  /** Classifies and redacts the errors the session's operations throw; see `StepRecorderOptions.redactThrown`. */
  readonly redactThrown?: boolean;
  /** A state an earlier session captured, restored at launch. */
  readonly state?: RestoredState | undefined;
  /** The video this session records; absent records none. Kept always: a session's close records it as passed. */
  readonly video?: SessionPlan['video'] | undefined;
  /**
   * What the session's fixtures are built from over the attempt's own inputs,
   * given those: a context `launch()` makes is given its test's
   * agent, cache, and screenshots here, so its one fixture graph has them.
   */
  readonly environment?: ((own: SessionEnvironment) => Partial<ClientEnvironment>) | undefined;
}

/** A record a session files into as one context of its attempt, given what only the session knows. */
export interface SessionReport {
  steps(own: Required<Pick<StepRecorderOptions, 'redact' | 'signal'>>): StepRecorder;
  artifacts(own: Pick<ContextArtifacts, 'currentStepId' | 'ledger'>): AttemptArtifacts;
}

/** The inputs an attempt's own fixtures are built from, but for its budget and agent context. */
export type SessionEnvironment = Omit<ClientEnvironment, 'budget' | 'agentContext'>;

export interface AutomationSession {
  readonly runId: string;
  readonly attemptId: string;
  readonly client: Client;
  readonly environment: SessionEnvironment;
  readonly agentRuntime: AgentContext;
  readonly session: TargetSession;
  readonly steps: StepRecorder;
  readonly budget: AttemptBudget;
  readonly artifacts: AttemptArtifacts;
  readonly artifactsDir: string;
  /** The host's, the caller's, and the attempt's own cancellation together. */
  readonly signal: AbortSignal;
  readonly redact: (text: string) => string;
  /** Cuts the calls running on the session and refuses new ones, as `close()` does first; nothing else of the close. */
  cancel(): void;
  /** Surface failures from asynchronous engine work before continuing. */
  settle(): Promise<void>;
  close(): Promise<readonly SerializedError[]>;
}

/** Where an attempt's results go, and the test id its records carry. */
export interface AttemptIdentity {
  readonly testId: string;
  /** Directory segments under the results root. */
  readonly segments: readonly string[];
}

export type SessionIdentity = (id: string) => AttemptIdentity;

export interface SessionHost extends Pick<SessionPlan, 'onEvent' | 'holdSecrets'> {
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly runId: string;
  readonly engine: EngineHost;
  readonly services: Readonly<Record<string, unknown>>;
  readonly resultsDir: string;
  readonly debug: DebugTrace;
  /** An opened session can leave a video even if client setup fails. */
  onSessionOpen?(): void;
  /** Aborts when the host closes or its caller cancels it. */
  readonly signal: AbortSignal;
}

/** Validates session opening options before reserving the host's slot. */
function checkStandaloneOptions(host: Pick<SessionHost, 'signal'>, options: StandaloneSessionOptions): void {
  if (host.signal.aborted || options.signal.aborted) {
    throw new InfrastructureError('CANCELLED', 'opening the session was cancelled');
  }
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new ConfigurationError('INVALID_CONFIG', 'session timeout must be a positive, finite number of milliseconds');
  }
}

/** A failed open cleans up its own handle. The host retires a runtime when that cleanup fails. */
export async function launchSession(
  host: SessionHost,
  identify: SessionIdentity,
  options: StandaloneSessionOptions,
  onLaunchCleanup: (error: SerializedError) => void,
): Promise<AutomationSession> {
  checkStandaloneOptions(host, options);
  const { config, target, engine, runId } = host;
  const attemptId = uuidv7();
  const end = new AbortController();
  const attemptSignal = AbortSignal.any([host.signal, options.signal, end.signal]);
  let session: TargetSession | undefined;
  const redact = (text: string): string => redactForSession(session, config.allSecrets, text);
  const identity = identify(attemptId);
  const steps = options.report?.steps({ redact, signal: attemptSignal }) ?? new StepRecorder(attemptId, {
    maxEventsPerStep: config.limits.maxEventsPerStep, projectRoot: config.projectRoot, redact, signal: attemptSignal,
    ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
    ...(options.redactThrown === true ? { redactThrown: true } : {}),
  });
  steps.owner = 'the session';
  const ledger = () => session === undefined ? undefined : sessionLedger(session, config.allSecrets);
  const currentStepId = () => steps.currentStepId;
  const artifacts = options.report?.artifacts({ currentStepId, ledger }) ?? createAttemptArtifacts({
    artifactsRoot: host.resultsDir, segments: identity.segments, attemptId, currentStepId, ledger,
    ...(config.artifactStore === undefined ? {} : { store: config.artifactStore }),
    identity: { runId, testId: identity.testId, attemptId },
  });
  const attemptErrors: SerializedError[] = [];
  const recordFailure = (cause: unknown, phase: 'body' | 'cleanup'): void => {
    attemptErrors.push(serializeError(classifyError(cause), { phase, projectRoot: config.projectRoot, redact }));
  };
  const video = options.video;
  const failed = (cause: unknown): never => {
    for (const error of attemptErrors) onLaunchCleanup(error);
    throw cause;
  };
  try {
    session = await engine.launchSession(
      { attemptId, overrides: options.overrides, session: options.state, traced: false, video, onEvent: host.onEvent, holdSecrets: host.holdSecrets }, artifacts.dir, attemptSignal,
      (cause) => recordFailure(cause, 'cleanup'),
    );
  } catch (cause) { return failed(cause); }
  host.onSessionOpen?.();
  const opened = session;
  const closeOpened = () => engine.closeSession(opened, {
    video: video && { policy: video, keep: true },
    holdSecrets: host.holdSecrets,
  }, artifacts.sink, (cause) => recordFailure(cause, 'cleanup'));
  if (attemptSignal.aborted) {
    await closeOpened();
    return failed(new InfrastructureError('CANCELLED', 'opening the session was cancelled'));
  }
  opened.appLog.route((event, at) => steps.recordAppEvent(event, at));
  routeDownloads(opened, artifacts.sink, () => steps.captureAttachment(), () => sessionLedger(opened, config.allSecrets));
  // A bounded session's deadline starts after the engine opens the handle.
  const timeoutMs = options.timeoutMs ?? Number.POSITIVE_INFINITY;
  const deadline = new Deadline(timeoutMs);
  const budget = new AttemptBudget(attemptSignal, deadline, options.parentBudget);
  const attempt: ExecutorAttempt = { testId: identity.testId, attemptId, titlePath: [], index: 0, signal: end.signal, memory: new Map<string, unknown>() };
  const environment = {
    config, target, session: opened, steps, runId, attemptId, attempt, artifacts: artifacts.sink,
    priorSteps: () => steps.completed(), agent: options.agent,
    models: new ModelAdapters((error) => recordFailure(error, 'body')), debug: host.debug, services: host.services,
  } satisfies SessionEnvironment;
  let acquired: Client;
  try {
    acquired = createClient({ ...environment, budget, agentContext: undefined, ...options.environment?.(environment) });
  } catch (cause) {
    end.abort();
    await closeOpened();
    return failed(cause);
  }
  let timedOut = false;
  /** Fails a bounded session as timed out, once, and cuts whatever is still in flight. */
  const expire = (): void => {
    if (timedOut) return;
    timedOut = true;
    const timeout = new TestTimeoutError(`session timed out after ${timeoutMs} ms`);
    recordFailure(timeout, 'body');
    end.abort(timeout);
  };
  // An engine that ignores its operation's timeout, or a model call, must not
  // outlive a bounded session's deadline. One tick after it, so an operation
  // that honors the deadline reports its own failure first. A session with no
  // deadline sets no timer.
  const remaining = deadline.remaining() + 1;
  const expiry = remaining <= MAX_TIMER_MS ? setTimeout(expire, remaining) : undefined;
  expiry?.unref();
  let cancelled = false;
  const cancel = (): void => {
    if (cancelled) return;
    cancelled = true;
    clearTimeout(expiry);
    // The deadline decides the outcome, not whether the timer ran before close.
    if (deadline.expired()) expire();
    let reason: E2EError | undefined;
    let abandonedStep: E2EError | undefined;
    if (options.cancelsOnClose === undefined) {
      abandonedStep = steps.abandonRunning();
    } else {
      reason = options.cancelsOnClose.closed();
      steps.nameRunning(reason, options.cancelsOnClose.cut);
    }
    end.abort(reason);
    if (abandonedStep !== undefined) recordFailure(abandonedStep, 'body');
  };
  const settle = (): Promise<void> => engine.settleAttempt(opened);
  let ending: Promise<readonly SerializedError[]> | undefined;
  const close = (): Promise<readonly SerializedError[]> => {
    ending ??= (async () => {
      cancel();
      try {
        await withTimeout(steps.settleAbandoned(), config.cleanupTimeout, () => new InfrastructureError('CLEANUP_TIMEOUT', 'abandoned session steps did not settle'));
      } catch (cause) { recordFailure(cause, 'cleanup'); }
      try {
        // Settling runs under the host's signal; an interrupted host still ends its attempt below.
        if (!host.signal.aborted) await settle();
      } catch (cause) { recordFailure(cause, 'body'); }
      try {
        await closeOpened();
      } catch (cause) { recordFailure(cause, 'cleanup'); }
      // What the engine reports from here belongs to no attempt: a download routed past the settle registers into a closed record.
      opened.appLog.route(undefined);
      opened.downloads.route(undefined);
      steps.appLogs.close();
      // Only the report owner can drain the shared queue of artifact uploads.
      if (!options.report) {
        try { await artifacts.settle(); } catch (cause) { recordFailure(cause, 'cleanup'); }
      }
      return attemptErrors;
    })();
    return ending;
  };
  return {
    runId, attemptId, client: acquired, environment, agentRuntime: acquired.agentRuntime,
    session: opened, steps, budget, artifacts, artifactsDir: artifacts.dir, signal: attemptSignal, redact, cancel, settle, close,
  };
}
