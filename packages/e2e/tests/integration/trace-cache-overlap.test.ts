/** Overlapping steps share a timeline, even across clients. */
import { expect, it } from 'vitest';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { nodeIdFor } from '../helpers/fake-loop-model.ts';
import { counterTarget, createProject, resultByTitle, runExisting } from '../helpers/run-project.ts';
import { readEntries } from '../helpers/trace-cache.ts';

/** A counter per client and a shared count of live executor calls. */
function counter() {
  const calls = { count: 0 };
  const executor: StepExecutor = {
    name: 'increment',
    version: 'test',
    async runStep(context) {
      calls.count += 1;
      const observation = await context.observe();
      await context.actions.tap({ id: nodeIdFor(observation.text, /button "Increment"/) });
      return { status: 'passed', summary: 'incremented' };
    },
  };
  return { config: { targets: [counterTarget('fake')], agents: { default: { executor } }, cache: 'read-write' as const }, calls };
}

it.each(['same client', 'other client', 'nested hook'])('only saves completed acts when steps overlap (%s)', async (where) => {
  const project = createProject({ 'tests/overlap.e2e.ts': `import { test, expect } from 'e2e';
    test('overlap', async ({ app, agent, screen, launch }) => {
      await app.open();
      const reviewer = await launch({ name: 'reviewer' });
      await reviewer.screen.navigate('/');
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const nested = ${where === 'nested hook'};
      const check = () => expect(${where === 'other client' ? 'screen' : 'reviewer.screen'}.getByRole('status', 'Counter'))
        .toHaveText('${where === 'other client' ? '1' : '0'}');
      const pending = reviewer.agent.act('increment', {
        onBeforeAction: async () => {
          entered.resolve();
          await release.promise;
          if (nested) await check();
        },
      });
      await entered.promise;
      await agent.act('increment');
      if (!nested) await check();
      release.resolve();
      await pending;
    });` });
  const { config, calls } = counter();
  try {
    for (const replay of [false, true]) {
      const attempt = resultByTitle(await runExisting(project, { config }), 'overlap').attempts[0]!;
      expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
      const acts = attempt.steps.filter((step) => step.api === 'agent.act');
      expect(acts.map((step) => [step.actor, step.cache?.mode, step.cache?.write])).toEqual([
        ['reviewer', 'missed', 'unconfirmed'],
        [undefined, replay ? 'self-finalized' : 'missed', replay ? 'kept' : 'saved'],
      ]);
      expect(readEntries(project)).toHaveLength(1);
    }
    expect(calls.count).toBe(3);
  } finally { project.cleanup(); }
});

it('evicts a replay when the only check runs inside the acting client\'s hook', async () => {
  const project = createProject({ 'tests/hook.e2e.ts': `import { test, expect } from 'e2e';
    test('hook', async ({ app, screen, launch }) => {
      await app.open();
      const reviewer = await launch({ name: 'reviewer' });
      await reviewer.screen.navigate('/');
      let replayed;
      await reviewer.agent.act('increment', {
        onBeforeAction: async ({ source }) => {
          replayed = source === 'replay';
          await expect(screen.getByRole('status', 'Counter')).toHaveText('0');
        },
      });
      if (!replayed) await expect(reviewer.screen.getByRole('status', 'Counter')).toHaveText('1');
    });` });
  const { config, calls } = counter();
  try {
    for (const replay of [false, true]) {
      const attempt = resultByTitle(await runExisting(project, { config }), 'hook').attempts[0]!;
      expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
      expect(attempt.steps.find((step) => step.api === 'agent.act')?.cache?.write).toBe(replay ? 'evicted' : 'saved');
      expect(readEntries(project)).toHaveLength(replay ? 0 : 1);
    }
    expect(calls.count).toBe(1);
  } finally { project.cleanup(); }
});
