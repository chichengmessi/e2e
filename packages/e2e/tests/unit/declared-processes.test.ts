import { describe, expect, it } from 'vitest';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import { stubEngine } from '../helpers/fake-engine.ts';
import { declaredCommands } from '../../src/run/declared-processes.ts';
import type { Target } from '../../src/types/project.ts';

const ROOT = '/tmp/e2e-declared-processes';

type Process = Pick<Target, 'command' | 'readyUrl'>;

/** Resolves one target per process declaration, named t0, t1, ..., the way two browsers on one app would be configured. */
function configOf(...processes: Process[]) {
  return resolveConfig(
    {
      targets: processes.map((process, index) => ({
        name: `t${index}`,
        engine: stubEngine('web', 'fake'),
        ...process,
      })),
    },
    { projectRoot: ROOT, env: {} as NodeJS.ProcessEnv },
  );
}

const dev = { executable: 'pnpm', args: ['dev'] };

describe('declaredCommands', () => {
  it('starts identical commands once, in target order, probing the first readyUrl', () => {
    const commands = declaredCommands(
      configOf(
        { command: dev, readyUrl: 'http://localhost:3000' },
        { command: dev, readyUrl: 'http://localhost:3000/admin' },
        { command: { executable: 'pnpm', args: ['api'] }, readyUrl: 'http://localhost:4000' },
      ).targets,
      new Map(),
    );
    expect(commands).toEqual([
      { label: 'target "t0" command', command: dev, readyUrl: 'http://localhost:3000', key: expect.any(String), targetNames: ['t0', 't1'] },
      { label: 'target "t2" command', command: { executable: 'pnpm', args: ['api'] }, readyUrl: 'http://localhost:4000', key: expect.any(String), targetNames: ['t2'] },
    ]);
    expect(declaredCommands(configOf({}, {}).targets, new Map()).length).toBe(0);
  });

  it('keeps commands apart once their env functions returned different variables', () => {
    const shared: Process = { command: { executable: 'pnpm', args: ['dev'], env: () => ({ PORT: '0' }) }, readyUrl: 'http://127.0.0.1:4321' };
    const targets = configOf(shared, shared).targets;
    const same = declaredCommands(targets, new Map([['t0', { PORT: '4321' }], ['t1', { PORT: '4321' }]]));
    expect(same.map((command) => command.targetNames)).toEqual([['t0', 't1']]);
    expect(same[0]!.command.env).toEqual({ PORT: '4321' });
    const apart = declaredCommands(targets, new Map([['t0', { PORT: '4321' }], ['t1', { PORT: '4322' }]]));
    expect(apart.map((command) => command.targetNames)).toEqual([['t0'], ['t1']]);
    expect(apart[0]!.key).not.toBe(apart[1]!.key);
  });
});
