/** Overlap the first worker's Node startup and imports with CLI startup and collection. */

import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { totalmem } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { debuglog } from 'node:util';
import { onBun } from '../../internal/runtime.ts';

/**
 * Resolves the worker entry for both src (vitest, .ts) and dist (.js)
 * layouts. From source, e2e's own loader is registered before the entry
 * loads (`config/register.ts`): Node.js strips types but does not compile
 * the rest of TypeScript.
 */
function resolveWorkerEntry(): { path: string; execArgv: string[] } | undefined {
  const js = fileURLToPath(new URL('./entry.js', import.meta.url));
  if (existsSync(js)) return { path: js, execArgv: [] };
  const ts = fileURLToPath(new URL('./entry.ts', import.meta.url));
  if (existsSync(ts)) {
    return { path: ts, execArgv: ['--import', new URL('../../config/register.ts', import.meta.url).href] };
  }
  return undefined;
}

/**
 * Browser protocol traffic creates short-lived objects. On large hosts V8
 * can grow each worker's two semi-spaces to 64 MiB apiece. At 1 GiB or
 * less, Node 22 can already default to less than 8 MiB per semi-space.
 */
function workerExecArgv(env: NodeJS.ProcessEnv, loader: string[]): string[] {
  if (onBun || /--max[-_](?:semi[-_]space|heap)[-_]size/.test(env.NODE_OPTIONS ?? '')) return loader;
  // An unlimited Linux cgroup can report a limit larger than physical RAM.
  const memory = Math.min(totalmem(), process.constrainedMemory() || Infinity);
  return memory <= 1024 ** 3 ? loader : ['--max-semi-space-size=8', ...loader];
}

function forkWorker(cwd: string, env: NodeJS.ProcessEnv): ChildProcess | undefined {
  const entry = resolveWorkerEntry();
  if (entry === undefined) return undefined;
  return fork(entry.path, [], {
    cwd,
    env,
    execArgv: workerExecArgv(env, entry.execArgv),
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
}

let standby: { child: ChildProcess; cwd: string; env: NodeJS.ProcessEnv } | undefined;

/**
 * True when `NODE_OPTIONS` passes a preload, loader, inspector, or env-file
 * flag (including quoted or backslash-escaped forms Node itself accepts).
 */
function hasCwdSensitiveNodeOption(raw: string | undefined): boolean {
  if (raw === undefined || raw === '') return false;
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && /\s/.test(raw[i]!)) i += 1;
    if (i >= raw.length) break;
    let token = '';
    let quoted = false;
    while (i < raw.length && (quoted || !/\s/.test(raw[i]!))) {
      const ch = raw[i]!;
      if (ch === '"') {
        quoted = !quoted;
      } else if (quoted && ch === '\\' && i + 1 < raw.length) {
        i += 1;
        token += raw[i]!;
      } else {
        token += ch;
      }
      i += 1;
    }
    if (quoted) return true;
    if (/^(?:-r(?:$|=)|--(?:require|import|(?:experimental-)?loader|env-file(?:-if-exists)?)(?:$|=)|--inspect)/.test(token)) {
      return true;
    }
  }
  return false;
}

/** True when `NODE_EXTRA_CA_CERTS` names a relative path, which Node resolves against the worker's startup cwd. */
function hasRelativeExtraCaCerts(value: string | undefined): boolean {
  return value !== undefined && value !== '' && !path.isAbsolute(value);
}

/** Start one unreferenced child. A failed speculative fork leaves the normal spawn path available. */
export function prewarmWorker(): void {
  if (standby !== undefined || onBun) return;
  // Node can print the environment before redaction starts. User preloads and relative CA paths also depend on the project's cwd.
  if (
    debuglog('child_process').enabled ||
    process.env.NODE_DEBUG ||
    hasCwdSensitiveNodeOption(process.env.NODE_OPTIONS) ||
    hasRelativeExtraCaCerts(process.env.NODE_EXTRA_CA_CERTS)
  ) return;
  const cwd = path.resolve(process.cwd());
  const env = { ...process.env };
  let child: ChildProcess | undefined;
  try {
    child = forkWorker(cwd, env);
  } catch {
    return;
  }
  if (child === undefined) return;
  child.unref();
  child.channel?.unref();
  standby = { child, cwd, env };
  const forget = (): void => {
    if (standby?.child === child) standby = undefined;
  };
  child.once('close', forget);
  child.on('error', forget);
}

/** A config or CLI flag may have changed the project root or environment since the standby worker started. */
export function acquireWorker(cwd: string, env: NodeJS.ProcessEnv): ChildProcess | undefined {
  const warm = standby;
  if (warm !== undefined) {
    const keys = Object.keys(env);
    if (
      warm.child.connected &&
      warm.cwd === path.resolve(cwd) &&
      keys.length === Object.keys(warm.env).length &&
      keys.every((key) => warm.env[key] === env[key])
    ) {
      standby = undefined;
      warm.child.ref();
      warm.child.channel?.ref();
      return warm.child;
    }
    discardWarmWorker();
  }
  return forkWorker(cwd, env);
}

/** Stop an unused worker on early CLI exit or before spawning its replacement. */
export function discardWarmWorker(): void {
  standby?.child.kill('SIGKILL');
  standby = undefined;
}
