/** The one way an error leaves a host or a session to its caller: classified, redacted, and stripped of its cause. */

import { AgentError, isAgentError } from '../agent/error.ts';
import { classifyError, ConfigurationError, E2EError, serializeError } from '../internal/errors.ts';
import { redactError } from './secrecy.ts';

/** Opening errors go straight to the caller (another test runner, an `@e2e-dev/core` program), never through a report writer. */
export async function redactOpening<T>(open: () => Promise<T>): Promise<T> {
  try {
    return await open();
  } catch (cause) {
    throw redactOpeningError(cause);
  }
}

/** Apply the same boundary to synchronous option resolution and asynchronous startup. */
export function redactOpeningError(cause: unknown): E2EError {
  // Reads the environment again: a config that loads its own keys and then fails has set them since the opening began.
  return redactedCopy(cause, redactError);
}

/**
 * A new error built only from the classified error's sanitized record: its
 * kind, code, message, details, retryability, name, and stack, redacted.
 * Arbitrary causes, an `AggregateError`'s errors, and an engine's own
 * properties can carry non-text secret data, and a frozen error cannot be
 * redacted in place, so none of them crosses out.
 */
export function redactedCopy(cause: unknown, redact: (text: string) => string): E2EError {
  const classified = classifyError(cause);
  const safe = serializeError(classified, { redact });
  const details = safe.details === undefined ? {} : { details: safe.details };
  let error: E2EError;
  // Another installed copy's agent error is classified as a plain one; its brand still names it.
  const agent = isAgentError(cause) ? cause : undefined;
  if (agent !== undefined) {
    error = new AgentError(agent.code, safe.message, {
      blocked: agent.blocked,
      ...(agent.screenshot === undefined ? {} : { screenshot: agent.screenshot }),
    });
  } else if (safe.category === 'configuration') {
    error = new ConfigurationError(safe.code, safe.message, details);
  } else {
    error = new E2EError(safe.category, safe.code, safe.message, { retryable: safe.retryable, ...details });
  }
  error.name = redact((agent ?? classified).name);
  if (safe.stack !== undefined) error.stack = safe.stack;
  return error;
}
