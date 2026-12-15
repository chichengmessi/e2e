import { describe, expect, it } from 'vitest';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import type { Target } from '../../src/types/project.ts';
import { stubEngine } from '../helpers/fake-engine.ts';

const ROOT = '/tmp/e2e-target-project';
const SERVE = { executable: 'pnpm', args: ['dev'] } as const;

/** Resolves one `web` target declared with `fields`. */
function resolveTarget(fields: Record<string, unknown>) {
  const target = { name: 'web', engine: stubEngine('web'), ...fields } as Target;
  return resolveConfig({ targets: [target] }, { projectRoot: ROOT, env: {} });
}

/** The error resolving one `web` target with `fields` throws. */
function refusal(fields: Record<string, unknown>): unknown {
  try {
    resolveTarget(fields);
  } catch (cause) {
    return cause;
  }
  throw new Error('the target resolved');
}

describe('target app fields', () => {
  it('refuses the removed app key and points at the engine factory', () => {
    expect(refusal({ app: { url: 'http://localhost:3000' } })).toMatchObject({
      code: 'INVALID_CONFIG',
      message: expect.stringMatching(/^target "web" sets app, which targets no longer accept\. The engine factory takes the app under test: web\(\{ app: \{ url \} \}\).*Move app\.command, app\.readyUrl, app\.identity, and app\.environment onto the target itself$/),
    });
  });

  it('names every key a target takes when one is unknown', () => {
    expect(refusal({ readyURL: 'http://localhost:3000' })).toMatchObject({
      code: 'INVALID_CONFIG',
      message: expect.stringContaining('a target is { name?, engine, identity?, environment?, command?, readyUrl?, trace?, video?, fullyParallel? }; did you mean "readyUrl"'),
    });
  });

  it('takes a non-empty identity, and leaves it unset by default', () => {
    expect(resolveTarget({ identity: 'shop' }).targets[0]!.identity).toBe('shop');
    expect(resolveTarget({}).targets[0]).not.toHaveProperty('identity');
    for (const identity of ['', '  ', 42]) {
      expect(refusal({ identity })).toMatchObject({ code: 'INVALID_CONFIG', message: 'target "web" identity must be a non-empty string' });
    }
  });

  it('defaults environment to test and refuses one outside the three', () => {
    expect(resolveTarget({}).targets[0]!.environment).toBe('test');
    expect(resolveTarget({ environment: 'staging' }).targets[0]!.environment).toBe('staging');
    expect(resolveTarget({ environment: 'production' }).targets[0]!.environment).toBe('production');
    expect(refusal({ environment: 'prod' })).toMatchObject({
      code: 'INVALID_CONFIG',
      message: 'target "web" environment must be one of test, staging, production, got "prod"',
    });
  });

  it('requires readyUrl beside command', () => {
    expect(refusal({ command: SERVE })).toMatchObject({
      code: 'APP_URL_REQUIRED',
      message: 'target "web" declares command without a URL to poll: declare readyUrl beside it, the http(s) URL the command serves once it is ready',
    });
    const target = resolveTarget({ command: SERVE, readyUrl: 'http://localhost:3000/health' }).targets[0]!;
    expect(target.command).toEqual(SERVE);
    expect(target.readyUrl).toBe('http://localhost:3000/health');
  });

  it('refuses readyUrl without command, since nothing is polled', () => {
    expect(refusal({ readyUrl: 'http://localhost:3000' })).toMatchObject({
      code: 'INVALID_CONFIG',
      message: 'target "web" declares readyUrl without command: readyUrl is where the runner polls the command it starts',
    });
  });

  it.each([['ftp://localhost:3000'], ['localhost:3000'], [3000]])('refuses readyUrl %j that is not an http(s) URL', (readyUrl) => {
    expect(refusal({ command: SERVE, readyUrl })).toMatchObject({ code: 'INVALID_CONFIG', message: 'target "web" readyUrl must be an http(s) URL' });
  });

  it('checks the command shape where the target declares it', () => {
    expect(refusal({ command: { executable: '' }, readyUrl: 'http://localhost:3000' })).toMatchObject({
      code: 'INVALID_CONFIG',
      message: 'target "web" command.executable is required',
    });
  });

  it('hints how to reach an unreachable app by what starts it', () => {
    expect(resolveTarget({}).targets[0]!.unreachableHint).toBe(
      "start the app there, point the engine's app at where it runs, or give the target a command so the runner starts it",
    );
    expect(resolveTarget({ command: SERVE, readyUrl: 'http://localhost:3000' }).targets[0]!.unreachableHint).toBe(
      "check the target's command output and readyUrl. Set command.log if output is not captured",
    );
    expect(resolveTarget({ command: { ...SERVE, reuseExisting: true }, readyUrl: 'http://localhost:3000' }).targets[0]!.unreachableHint).toBe(
      "check that the process serving the target's readyUrl still runs. With reuseExisting the runner may use a process it did not start, and command.log captures only a command the runner started",
    );
  });
});

describe('target app fields in the config digest', () => {
  const digest = (fields: Record<string, unknown>) => resolveTarget(fields).configDigest;
  const served = { command: { ...SERVE, env: { PORT: '3000' } }, readyUrl: 'http://localhost:3000' };

  it('changes with identity, environment, the command, and its readiness URL', () => {
    const base = digest(served);
    expect(digest({ ...served, identity: 'shop' })).not.toBe(base);
    expect(digest({ ...served, environment: 'staging' })).not.toBe(base);
    expect(digest({ ...served, command: { ...served.command, args: ['start'] } })).not.toBe(base);
    expect(digest({ ...served, command: { ...served.command, env: { PORT: '3000', HOST: '0' } } })).not.toBe(base);
    expect(digest({ ...served, readyUrl: 'http://localhost:3000/health' })).not.toBe(base);
  });

  it('takes the command env by variable name, never by value', () => {
    expect(digest({ ...served, command: { ...served.command, env: { PORT: '4000' } } })).toBe(digest(served));
  });

  it('reads an explicit test environment as the default one', () => {
    expect(digest({ environment: 'test' })).toBe(digest({}));
  });
});
