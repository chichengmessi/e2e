/**
 * The runner's standalone worker for `e2e mcp`: a one-shot live session with
 * artifacts under `results/mcp/`, which may run one collected test
 * (`open_session {test}`).
 */

import { ContextRecordings } from '../run/context-recordings.ts';
import { AttemptGuestSessions } from '../run/guests.ts';
import { createLaunch } from '../run/test-launch.ts';
import { storedRecordingsFor } from '@e2e-dev/core/lib/cache/rekeyed';
import { classifyError, serializeError, type SerializedError } from '@e2e-dev/core/lib/internal/errors';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { appErrorsUnsupported } from '@e2e-dev/core/lib/run/log-stream';
import { WrittenScreenshots } from '@e2e-dev/core/lib/run/screenshots';
import { replayIdentity } from '@e2e-dev/core/lib/run/sessions';
import { startHost, type StandaloneHost, type StandaloneHostOptions } from '@e2e-dev/core/lib/run/standalone';
import type { ResolvedConfig, ResolvedTarget } from '../config/project.ts';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { startDeclaredProcesses } from '../run/app-processes.ts';
import type { AppProcesses } from '../run/managed-process.ts';
import type { ProcessPool } from '../run/process-pool.ts';
import { createFixtures, testScreenshots } from '../run/fixtures.ts';
import type { AutomationSession, StandaloneSessionOptions } from '@e2e-dev/core/lib/run/automation-session';
import { holdSecretRegistry } from '@e2e-dev/core/lib/secrets';
import { createStandaloneTestRun, type StandaloneTest, type StandaloneTestRun } from '../run/standalone-test.ts';

export interface StandaloneAttemptOptions extends StandaloneHostOptions, StandaloneSessionOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly processes?: ProcessPool | undefined;
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  /**
   * The collected test the attempt runs (`open_session {test}`): the attempt
   * takes its identity, agent context, and replay cache, and exposes the run
   * as `test`.
   */
  readonly test?: StandaloneTest | undefined;
}

/** MCP's attempt, with the test it runs when its options named one. */
export interface OneShotAttempt extends AutomationSession {
  readonly test: StandaloneTestRun | undefined;
}

/**
 * MCP's one attempt on a worker of its own, closed together. The teardown of a
 * test the attempt ran drives the app, so it runs before the worker's close
 * cancels the attempt's operations.
 */
export async function openStandaloneAttempt(options: StandaloneAttemptOptions): Promise<OneShotAttempt> {
  const { config, target, test } = options;
  const releaseRegistry = holdSecretRegistry(config);
  let processes: AppProcesses | undefined;
  let host: StandaloneHost | undefined;
  let attempt: AutomationSession | undefined;
  let guests: AttemptGuestSessions | undefined;
  const errors: SerializedError[] = [];
  const finish = async (): Promise<SerializedError[]> => {
    const failure = (cause: unknown) => errors.push(serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: config.projectRoot, redact: processSecrets.redact }));
    try {
      if (guests) for (const cause of await guests.settle('passed')) failure(cause);
    } catch (cause) { failure(cause); }
    try { if (attempt) errors.push(...await attempt.close()); } catch (cause) { failure(cause); }
    try { if (host) errors.push(...await host.close()); } catch (cause) { failure(cause); }
    try { await processes?.stop(failure); } catch (cause) { failure(cause); }
    guests?.[Symbol.dispose]();
    releaseRegistry();
    return errors;
  };
  try {
    host = await startHost({
      ...options,
      beforeStart: async (signal, debug) => {
        processes = await startDeclaredProcesses([target], config.projectRoot, {
          ci: config.ci, env: options.env,
          notice: (message) => options.notice?.('app', processSecrets.redact(message)),
          commandExited: (_targets, cause) => options.notice?.('app', processSecrets.redact(cause.message), 'warning'),
        }, signal, debug, { services: options.services, pool: options.processes });
      },
    }, (id) => ({ testId: test?.pair.test.id ?? `session:${target.name}`, segments: ['mcp', `${target.name}-${id}`] }));
    attempt = await host.openSession(options);
    let testRun: StandaloneTestRun | undefined;
    if (test !== undefined) {
      // As in a run: whether the session reports errors is known once its handle opens, so a test that fails on them is refused before it runs.
      if ((test.pair.options.failOnAppError ?? target.failOnAppError) === true && !attempt.session.reportsErrors) {
        throw appErrorsUnsupported(target, test.pair.test, test.pair.options.failOnAppError === true);
      }

      // The test's fixtures have a budget of their own, so a body its timeout
      // cut short cannot drive the session the agent uses afterwards. Its
      // agent steps replay and record as on a run's first attempt, and its
      // screenshots count as written by a run of their own: a baseline one
      // session wrote is compared against in the next, as the next run would.
      // Its agent steps read the test's title, as they do in a run.
      const testBudget = new AttemptBudget(attempt.signal, new Deadline(test.pair.options.timeout));
      const recordings = config.cache.mode === 'off' ? undefined : new ContextRecordings({
        cache: config.cache, projectRoot: config.projectRoot, projectId: config.projectId, testId: test.pair.test.id,
        target: replayIdentity(target), recordings: storedRecordingsFor(config.cache),
      });
      const cache = recordings?.cache();
      guests = new AttemptGuestSessions(attempt.steps, attempt.artifacts, { keep: undefined, videoPrefix: '', cleanupTimeout: config.cleanupTimeout });
      const environment = {
        ...attempt.environment,
        attempt: { ...attempt.environment.attempt, titlePath: test.pair.test.titlePath },
        budget: testBudget,
        agentContext: test.pair.options.agentContext,
        ...(cache === undefined ? {} : { cache }),
        screenshots: testScreenshots(config, test.pair, new WrittenScreenshots(attempt.artifactsDir), attempt.artifacts.sink),
      };
      const { fixtures } = createFixtures({
        ...environment,
        launch: createLaunch(environment, {
          config, headed: options.headed, guests, recordings, engine: host.engine,
          reserveHost: options.reserveHost,
          onLaunchCleanup: (error) => errors.push(error),
          notice: (message) => options.notice?.(target.name, message),
        }),
      });
      testRun = createStandaloneTestRun({
        config, target, settle: attempt.settle, services: attempt.client.services, runId: attempt.runId, attemptId: attempt.attemptId,
        session: attempt.session, steps: attempt.steps, budget: testBudget, fixtures,
        artifacts: attempt.artifacts.sink, guests, recordings, signal: attempt.signal, redact: attempt.redact,
      }, test);
    }
    let closing: Promise<readonly SerializedError[]> | undefined;
    const close = (): Promise<readonly SerializedError[]> => {
      closing ??= (async () => {
        const torn = await testRun?.teardown().catch((cause: unknown) => [
          serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: config.projectRoot, redact: processSecrets.redact }),
        ]) ?? [];
        return [...torn, ...await finish()];
      })();
      return closing;
    };
    return { ...attempt, test: testRun, close };
  } catch (cause) {
    for (const error of await finish()) options.notice?.(target.name, error.message, 'warning');
    throw cause;
  }
}
