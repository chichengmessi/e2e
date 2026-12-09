/**
 * `app.logs` and `app.errors`, and a window screen's: the app's console
 * entries and the errors it did not catch, as the engine reported them
 * during one attempt. Redacted when they arrive and again each time they
 * are read or delivered: the first catches a secret of a session beside
 * this one, which that session takes back when it closes, and the second a
 * secret the attempt learns after an entry arrived. A field is cut past
 * 65,536 characters once it is redacted on arrival, so an app that logs
 * megabytes in a loop holds no more than the cap times the entries kept.
 */

import { FIRST_SCREEN } from '../engine/contract.ts';
import type { AppLogEntry, TargetSession } from '../engine/surface.ts';
import { cutField, redactErrorParts } from '../engine/session-routes.ts';
import { ConfigurationError, TestError, truncateUtf8 } from '../internal/errors.ts';
import { rejectUnknownOptions } from '../internal/options.ts';
import type { AppError, LogEntry, LogStream } from '../types.ts';
import { registerProviderKeys } from './secrecy.ts';
import type { StepRecorder } from './steps.ts';

/**
 * Entries each buffer keeps, its oldest dropped first: errors, console
 * errors and warnings, and the other console entries apart, so chatter
 * never pushes an error out.
 */
const LOG_STREAM_LIMIT = 500;

/** Every view `streams` made, so a caller can tell a log read from a call that looks like one. */
const logStreams = new WeakSet<object>();

/** Errors the `failOnAppError` failure quotes, the first to arrive; its count tells the rest. */
const QUOTED_APP_ERRORS = 3;

/** UTF-8 bytes of one quoted error, its first line only. */
const QUOTED_APP_ERROR_BYTES = 240;

/** One entry as the store keeps it, with its place in the one sequence both kinds share and the screen it came from, as the engine said. */
interface Kept<T> {
  readonly index: number;
  readonly value: T;
  readonly screenId: string | undefined;
  readonly firstScreen: boolean;
}

/** One kind the store keeps: its buffers, each capped on its own, and the subscriptions that take each new entry. */
interface Kind<T> {
  readonly name: 'logs' | 'errors';
  readonly buffers: readonly Kept<T>[][];
  readonly listeners: Set<(kept: Kept<T>) => void>;
  /** Redacts an entry with what the attempt knows by now. */
  readonly redact: (value: T) => T;
}

/** What the views of one owner read: `app`'s, or one window screen's. */
export interface LogViewParts {
  /** Names the views in errors and steps: `app.logs`, `screen.errors`. */
  readonly owner: 'app' | 'screen';
  /** The screen whose entries the views hold: an engine id, or `FIRST_SCREEN`; undefined for every screen. */
  readonly screen?: string | undefined;
  /** Records `snapshot` as a step. */
  readonly steps: Pick<StepRecorder, 'run'>;
  readonly session: Pick<TargetSession, 'reportsLogs' | 'reportsErrors'>;
}

/**
 * What one attempt keeps of the app's console and errors: a test's, a
 * retry's, a serial group member's, a context's. Each entry takes the next
 * index of one sequence shared by both kinds, from 1.
 */
export class AppLogStore {
  private readonly errorsAndWarnings: Kept<LogEntry>[] = [];
  private readonly infoAndDebug: Kept<LogEntry>[] = [];
  private readonly uncaught: Kept<AppError>[] = [];
  private readonly logs: Kind<LogEntry> = {
    name: 'logs',
    buffers: [this.errorsAndWarnings, this.infoAndDebug],
    listeners: new Set(),
    redact: (entry) => redactLogEntry(entry, this.redact),
  };
  private readonly errors: Kind<AppError> = {
    name: 'errors',
    buffers: [this.uncaught],
    listeners: new Set(),
    redact: (error) => redactErrorParts(error, this.redact),
  };
  /** Aborts once the attempt's entries end, which ends every subscription. */
  private readonly ended = new AbortController();
  private last = 0;
  /** Calls to listeners not made yet, in the order the entries came, and whether they are being made now. */
  private readonly deliveries: (() => void)[] = [];
  private delivering = false;
  /** How many errors nothing caught arrived, the ones the cap dropped among them. */
  private uncaughtCount = 0;
  /** The first errors that arrived, kept whatever the cap drops: the ones a `failOnAppError` failure quotes. */
  private readonly firstUncaught: AppError[] = [];

  /** `redact` replaces the secrets the attempt knows: when an entry arrives, and again each time it is read or delivered. */
  constructor(private readonly redact: (text: string) => string) {}

  /**
   * Keeps a `console` entry as a log and an `error` entry as an error. A
   * `traceOnly` entry, any other source, and anything after `close` are
   * the trace's alone.
   */
  push(entry: AppLogEntry, at: string): void {
    if (this.ended.signal.aborted || entry.traceOnly === true || (entry.source !== 'console' && entry.source !== 'error')) {
      return;
    }

    registerProviderKeys(process.env);
    this.last += 1;
    const origin = { screenId: entry.screenId, firstScreen: entry.firstScreen === true };
    if (entry.source === 'console') {
      const { level, location } = entry;
      const buffer = level === 'error' || level === 'warning' ? this.errorsAndWarnings : this.infoAndDebug;
      const redacted = this.logs.redact({ at, level, text: entry.text, ...(location === undefined ? {} : { location }) });
      this.keep(this.logs, buffer, { index: this.last, ...origin, value: { ...redacted, text: cutField(redacted.text), ...(redacted.location === undefined ? {} : { location: { ...redacted.location, url: cutField(redacted.location.url) } }) } });
      return;
    }

    const { name, message, stack } = entry.error ?? { name: '', message: entry.text, stack: '' };
    const redacted = this.errors.redact({ at, name, message, stack });
    const error = { ...redacted, name: cutField(redacted.name), message: cutField(redacted.message), stack: cutField(redacted.stack) };
    this.uncaughtCount += 1;
    if (this.firstUncaught.length < QUOTED_APP_ERRORS) {
      this.firstUncaught.push(error);
    }

    this.keep(this.errors, this.uncaught, { index: this.last, ...origin, value: error });
  }

  /** How many errors nothing caught arrived before `close`, and the first few, redacted with what the attempt knows now. */
  uncaughtErrors(): { readonly count: number; readonly first: readonly AppError[] } {
    // A test may set a provider key after the error arrived, as before a step.
    registerProviderKeys(process.env);
    return { count: this.uncaughtCount, first: this.firstUncaught.map((error) => this.errors.redact(error)) };
  }

  /** Ends the attempt's entries: nothing more is kept, and every subscription ends. What is kept stays readable. */
  close(): void {
    this.ended.abort();
  }

  /** `logs` and `errors` of `app`, or of one window screen. */
  streams({ owner, screen, steps, session }: LogViewParts): { readonly logs: LogStream<LogEntry>; readonly errors: LogStream<AppError> } {
    const matches = (kept: Kept<unknown>): boolean => screen === undefined || (screen === FIRST_SCREEN ? kept.firstScreen : kept.screenId === screen);
    /** The view of `kind`'s entries after index `after`. */
    const stream = <T>(kind: Kind<T>, after: number): LogStream<T> => {
      const api = `${owner}.${kind.name}`;
      const inView = (kept: Kept<T>): boolean => kept.index > after && matches(kept);
      const held = (): Kept<T>[] => kind.buffers.flat().filter(inView).toSorted((a, b) => a.index - b.index);
      const require = (): void => {
        if (kind.name === 'logs' ? session.reportsLogs : session.reportsErrors) {
          return;
        }

        throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${api} needs an engine that declares ${kind.name}, and the engine of this target does not`);
      };
      const view: LogStream<T> = {
        snapshot: (...args: readonly unknown[]): Promise<readonly T[]> => {
          if (args.length > 0) {
            return Promise.reject(new TestError('INVALID_ARGUMENT', `${api}.snapshot() takes no arguments`));
          }

          return steps.run('resource', `${api}.snapshot`, '', async () => {
            require();
            // A test may set a provider key after the entry arrived, as before a step.
            registerProviderKeys(process.env);
            return held().map((kept) => kind.redact(kept.value));
          });
        },
        watch: (...args: readonly unknown[]): LogStream<T> => {
          if (args.length > 0) {
            throw new TestError('INVALID_ARGUMENT', `${api}.watch() takes no arguments`);
          }

          require();
          return stream(kind, this.last);
        },
        subscribe: (listener: (entry: T) => void, options?: { readonly signal?: AbortSignal }): (() => void) => {
          require();
          if (typeof listener !== 'function') {
            throw new TestError('INVALID_ARGUMENT', `${api}.subscribe() takes the function to call with each entry`);
          }

          rejectUnknownOptions(`${api}.subscribe`, options, ['signal']);
          const signal: unknown = options?.signal;
          if (signal !== undefined && !isAbortSignal(signal)) {
            throw new TestError('INVALID_ARGUMENT', `${api}.subscribe() options.signal must be an AbortSignal`);
          }

          let active = true;
          // Whether the replay has begun: an entry that arrives before it is in the replay, so not delivered live first.
          let replaying = false;
          // The last entry this listener had: a replay call and a live call may both carry one.
          let had = after;
          // What the view held when `subscribe` was called, and what came before the replay: a full buffer drops its
          // oldest as an entry arrives, so a replay that read the buffer later could miss one. Emptied once the replay
          // has them, as `call` keeps both alive for as long as the subscription lasts.
          const initial = held();
          const early: Kept<T>[] = [];
          const unsubscribe = (): void => {
            active = false;
            initial.length = 0;
            early.length = 0;
            kind.listeners.delete(call);
            signal?.removeEventListener('abort', unsubscribe);
            this.ended.signal.removeEventListener('abort', unsubscribe);
          };
          const call = (kept: Kept<T>): void => {
            if (!replaying) {
              early.push(kept);
              return;
            }

            if (!active || signal?.aborted === true || kept.index <= had || !inView(kept)) {
              return;
            }

            had = kept.index;
            // A test may set a provider key after the entry arrived, as before a step.
            registerProviderKeys(process.env);
            try {
              const result: unknown = listener(kind.redact(kept.value));
              if (typeof result === 'object' && result !== null && 'then' in result) {
                // Not awaited: a listener's promise that rejects must not reach the process as unhandled.
                Promise.resolve(result).catch(() => undefined);
              }
            } catch {
              // A listener runs inside the engine's notification: what it throws must not stop the entries after it, or the attempt.
            }
          };

          // Not through `AbortSignal.any`, which takes only signals of this realm.
          if (signal?.aborted !== true && !this.ended.signal.aborted) {
            signal?.addEventListener('abort', unsubscribe, { once: true });
            this.ended.signal.addEventListener('abort', unsubscribe, { once: true });
            kind.listeners.add(call);
          }

          // Replayed once `subscribe` has returned, so a listener may call what it returned from the start:
          // `const stop = app.logs.subscribe(() => stop())` would otherwise reach `stop` before it is set.
          queueMicrotask(() => {
            replaying = true;
            const replay = [...initial, ...early];
            initial.length = 0;
            early.length = 0;
            this.deliver(replay.map((kept) => () => call(kept)));
          });
          return unsubscribe;
        },
      };
      logStreams.add(view);
      return view;
    };
    return { logs: stream(this.logs, 0), errors: stream(this.errors, 0) };
  }

  /** Keeps `kept` in `buffer`, dropping its oldest past the limit, and hands it to each subscription of `kind`. */
  private keep<T>(kind: Kind<T>, buffer: Kept<T>[], kept: Kept<T>): void {
    buffer.push(kept);
    if (buffer.length > LOG_STREAM_LIMIT) {
      buffer.shift();
    }

    // A copy: a listener that subscribes again has had this entry from its replay already.
    this.deliver(Array.from(kind.listeners, (call) => () => call(kept)));
  }

  /**
   * Makes `calls` after the ones already waiting, one at a time. A listener
   * may log, or subscribe, while it runs: what that leads to waits its turn,
   * so every listener gets the entries in the order the store holds them.
   */
  private deliver(calls: readonly (() => void)[]): void {
    this.deliveries.push(...calls);
    if (this.delivering) {
      return;
    }

    this.delivering = true;
    try {
      for (let next = this.deliveries.shift(); next !== undefined; next = this.deliveries.shift()) {
        next();
      }
    } finally {
      this.delivering = false;
    }
  }
}

/** Whether `value` is one of the views `app.logs`, `app.errors`, a screen's, or a watch of them. */
export function isLogStream(value: unknown): boolean {
  return typeof value === 'object' && value !== null && logStreams.has(value);
}

/** Whether `value` works as an `AbortSignal`, whichever realm made it: `instanceof` holds only for this one's. */
function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    typeof value === 'object' &&
    value !== null &&
    'aborted' in value &&
    typeof value.aborted === 'boolean' &&
    'addEventListener' in value &&
    typeof value.addEventListener === 'function' &&
    'removeEventListener' in value &&
    typeof value.removeEventListener === 'function'
  );
}

/**
 * The failure of a test `failOnAppError` fails: how many errors nothing
 * caught arrived in `stores` (the test's, and those of the contexts it
 * made), with the first few quoted, one line each. Undefined when none did.
 */
export function uncaughtAppErrorFailure(stores: readonly AppLogStore[]): TestError | undefined {
  const kept = stores.map((store) => store.uncaughtErrors());
  const count = kept.reduce((sum, each) => sum + each.count, 0);
  if (count === 0) {
    return undefined;
  }

  const quoted = kept
    .flatMap((each) => each.first)
    .toSorted((a, b) => a.at.localeCompare(b.at))
    .slice(0, QUOTED_APP_ERRORS)
    .map(quoteAppError);
  const more = count - quoted.length;
  return new TestError(
    'APP_ERROR',
    `the app threw ${count === 1 ? 'an error' : `${count} errors`} nothing caught, and failOnAppError is on: ${quoted.join('; ')}${more > 0 ? `; and ${more} more` : ''}. Read them with app.errors, or set failOnAppError: false on a test that expects them`,
  );
}

/**
 * The refusal of a test `failOnAppError` turns on for a session whose handle
 * reports no uncaught errors: such a test would pass whatever the app threw.
 * The config's own `failOnAppError` is refused too, since it says what a pass
 * means. Only the test's or its group's option turns off what it turned on.
 */
export function appErrorsUnsupported(
  target: { readonly name: string; readonly engine: { readonly name: string } },
  test: { readonly titlePath: readonly string[]; readonly file: string },
  setByTest: boolean,
): ConfigurationError {
  const where = `target "${target.name}" (engine ${target.engine.name}) reports no uncaught app errors: the handle it opened declares no errors`;
  return new ConfigurationError(
    'UNSUPPORTED_CAPABILITY',
    setByTest
      ? `${where}, and test "${test.titlePath.join(' > ')}" in ${test.file} turns failOnAppError on in its own or its group's options; turn it off there, or keep the test off this target with its targets or platforms option`
      : `${where}, and failOnAppError is on for it in the config; set failOnAppError on the targets whose engine reports errors instead, or failOnAppError: false on this one`,
  );
}

/** The first line of `error` as it prints, `name: message`, bounded and quoted. */
function quoteAppError(error: AppError): string {
  const header = error.name === '' || error.message === '' ? error.name + error.message : `${error.name}: ${error.message}`;
  const line = header.split('\n', 1)[0] ?? '';
  const bounded = truncateUtf8(line, QUOTED_APP_ERROR_BYTES);
  return JSON.stringify(bounded === line ? line : `${bounded}...`);
}

/** `entry` with its text and its location's URL redacted. */
function redactLogEntry(entry: LogEntry, redact: (text: string) => string): LogEntry {
  const { location } = entry;
  return {
    ...entry,
    text: redact(entry.text),
    ...(location === undefined ? {} : { location: { ...location, url: redact(location.url) } }),
  };
}
