/**
 * The app log files a run keeps, end to end: each attempt writes what
 * `app.logs` and `app.errors` kept as `logs/<context>.jsonl`, one per
 * context, redacted with what the attempt knows when it ends, and the
 * report and the trace page name them. The file's format, cut, and naming
 * are in `tests/unit/app-logs.test.ts`.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EngineEvent } from '@e2e-dev/core/lib/engine/index';
import { resultSegment } from '../../src/run/result-paths.ts';
import type { RunOutcome } from '../../src/run/runner.ts';
import { createFakeEngine, FAKE_APP, type FakeEngineHandle } from '../helpers/fake-engine.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { contentsUnder, createProject, resultByTitle, runExisting, runProject, type FixtureProject } from '../helpers/run-project.ts';

const SIBLING = 'sibling-value-9154';

const SUITE = `import { secrets, test } from 'e2e';

test.describe('members', { serial: true }, () => {
  test('first member', async ({ screen }) => {
    await screen.navigate('/one');
  });

  test('member with no step', async () => {
    globalThis.emitAppLog({ type: 'console', level: 'warning', text: 'from a member with no step' });
  });
});

test('keeps each context apart', async ({ screen, launch }) => {
  await screen.navigate('/own');
  const made = await launch({ name: 'made' });
  await made.screen.navigate('/sibling');
  await made.screen.getByLabel('Field').fill(secrets.get('sibling'));
  await made.dispose();
  await screen.navigate('/echo');
});

test('logs a value before a context learns it', async ({ screen, launch }) => {
  await screen.navigate('/echo');
  const made = await launch({ name: 'learner' });
  await made.screen.navigate('/sibling');
  await made.screen.getByLabel('Field').fill(secrets.get('sibling'));
});
`;

const BLOCKED = `import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'e2e';

/** Puts a file where the running attempt's \`logs\` directory goes, so no app log file can be written there. */
async function block(screen) {
  let dir = path.dirname(await screen.screenshot('here'));
  while (!/^attempt-\\d+$/.test(path.basename(dir))) dir = path.dirname(dir);
  writeFileSync(path.join(dir, 'logs'), 'a file where the directory goes');
}
`;

interface Globals {
  emitAppLog?: (event: EngineEvent) => void;
}

type ReportArtifacts = RunOutcome['report']['run']['results'][number]['attempts'][number]['artifacts'];

/** An engine that logs on each open as the path says; the test resolves the secrets the entries hold after them. */
function loggingEngine(): FakeEngineHandle['engine'] {
  const fake: FakeEngineHandle = createFakeEngine({
    logs: true,
    errors: true,
    artifacts: true,
    scene: () => [{ id: 'field', role: 'textbox', name: 'Field', value: '' }],
    onNavigate: (url, index) => {
      const emit = (event: EngineEvent): void => fake.opens[index]?.onEvent?.(event);
      const { pathname } = new URL(url);
      if (pathname === '/sibling') {
        emit({ type: 'console', level: 'info', text: `context has ${SIBLING}` });
        return;
      }

      if (pathname === '/echo') {
        emit({ type: 'console', level: 'warning', text: `echo ${SIBLING}` });
        return;
      }

      // The serial group's session, for its member with no step to log on without one.
      if (pathname === '/one') {
        (globalThis as Globals).emitAppLog = emit;
      }

      emit({ type: 'console', level: 'warning', text: `opened ${pathname}` });
    },
  });
  return fake.engine;
}

/** The lines of the JSON Lines file at `reportPath`, parsed. */
function readLines(project: FixtureProject, reportPath: string | undefined): unknown[] {
  return readFileSync(path.join(project.dir, '.e2e/results', reportPath ?? ''), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line): unknown => JSON.parse(line));
}

/** Each app log file of `artifacts` as its context and its path under the attempt. */
function placed(artifacts: ReportArtifacts): (string | undefined)[][] {
  return artifacts.filter((artifact) => artifact.kind === 'log').map((artifact) => [artifact.actor, artifact.path?.split('/').slice(-2).join('/')]);
}

describe('app log files', { timeout: 120_000 }, () => {
  let project: FixtureProject;
  let outcome: RunOutcome;

  /** The trace page of the test titled `title`. */
  const tracePage = (title: string): string => {
    const result = outcome.report.run.results.find((candidate) => candidate.titlePath.at(-1) === title);
    return readFileSync(path.join(project.dir, '.e2e/results', result === undefined ? '' : resultSegment(result), 'trace.md'), 'utf8');
  };

  beforeAll(async () => {
    project = createProject({ 'tests/logs.e2e.ts': SUITE });
    outcome = await runExisting(project, {
      config: {
        targets: [{ name: 'logging', engine: loggingEngine(), app: FAKE_APP }],
        cache: 'off',
        trace: 'on',
        secrets: { sibling: () => SIBLING },
      },
    });
  }, 120_000);

  afterAll(() => {
    project?.cleanup();
    delete (globalThis as Globals).emitAppLog;
  });

  it('writes a file per context, names each in the report and on the trace page, and redacts a closed context\'s secret in both', () => {
    const result = resultByTitle(outcome, 'keeps each context apart');
    expect(result.status).toBe('passed');
    const files = result.attempts[0]!.artifacts.filter((artifact) => artifact.kind === 'log');
    expect(placed(files)).toEqual([
      ['made', 'logs/made.jsonl'],
      [undefined, 'logs/default.jsonl'],
    ]);
    for (const file of files) {
      expect(file).toMatchObject({ mediaType: 'application/x-ndjson', redaction: 'complete', producer: { kind: 'attempt' }, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    }
    expect(readLines(project, files[0]?.path)).toEqual([{ kind: 'log', at: expect.any(String), level: 'info', text: 'context has <secret:sibling>' }]);
    expect(readLines(project, files[1]?.path)).toEqual([
      { kind: 'log', at: expect.any(String), level: 'warning', text: 'opened /own' },
      { kind: 'log', at: expect.any(String), level: 'warning', text: 'echo <secret:sibling>' },
    ]);
    const page = tracePage(result.test.title);
    expect(page).toContain('[made app log](attempt-1/logs/made.jsonl)');
    expect(page).toContain('[app log](attempt-1/logs/default.jsonl)');
    assertValidReport(outcome.report);
  });

  it('writes each serial group member a file of its own, one with no step included, and links each member\'s page to its own alone', () => {
    const attempt = outcome.report.run.serialGroups[0]!.attempts[0]!;
    expect(attempt.members.map((member) => member.steps.length)).toEqual([1, 0]);
    const files = attempt.artifacts.filter((artifact) => artifact.kind === 'log');
    // Each member's artifact ids are minted from its id in the report, which is what tells whose file is whose.
    expect(files.map((artifact) => attempt.members.findIndex((member) => artifact.id.startsWith(`${member.id}:artifact:`)))).toEqual([0, 1]);
    expect(files.map((artifact) => readLines(project, artifact.path))).toEqual([
      [{ kind: 'log', at: expect.any(String), level: 'warning', text: 'opened /one' }],
      [{ kind: 'log', at: expect.any(String), level: 'warning', text: 'from a member with no step' }],
    ]);
    const names = files.map((artifact) => path.basename(artifact.path ?? ''));
    for (const [index, title] of ['first member', 'member with no step'].entries()) {
      const page = tracePage(title);
      expect(page).toContain(`logs/${names[index]}`);
      expect(page).not.toContain(`logs/${names[1 - index]}`);
    }
  });

  it('redacts a value the test logged before a context learned it, in the file, the trace page, and the report', () => {
    const result = resultByTitle(outcome, 'logs a value before a context learns it');
    expect(result.status).toBe('passed');
    const attempt = result.attempts[0]!;
    const own = attempt.artifacts.find((artifact) => artifact.kind === 'log' && artifact.actor === undefined);
    expect(readLines(project, own?.path)).toEqual([{ kind: 'log', at: expect.any(String), level: 'warning', text: 'echo <secret:sibling>' }]);
    expect(attempt.appLog?.map((record) => record.text)).toEqual(['echo <secret:sibling>']);
    expect(tracePage(result.test.title)).toContain('echo <secret:sibling>');
  });

  it('leaves no secret value in any file the run wrote, nor in the report', () => {
    for (const [file, text] of contentsUnder(path.join(project.dir, '.e2e'))) expect(text, file).not.toContain(SIBLING);
    expect(JSON.stringify(outcome.report)).not.toContain(SIBLING);
  });
});

describe('app log files that cannot be written', { timeout: 120_000 }, () => {
  const config = { targets: [{ name: 'logging', engine: loggingEngine(), app: FAKE_APP }], cache: 'off' as const };

  it('fails the attempt\'s cleanup and the run, though the test passed', async () => {
    const { outcome, project } = await runProject({ 'tests/blocked.e2e.ts': `${BLOCKED}\ntest('blocked', async ({ screen }) => {\n  await block(screen);\n  await screen.navigate('/block');\n});\n` }, { config });
    try {
      const attempt = resultByTitle(outcome, 'blocked').attempts[0]!;
      expect(attempt.status).toBe('passed');
      expect(attempt.cleanup).toBe('failed');
      expect(attempt.secondaryErrors).toEqual([expect.objectContaining({ phase: 'cleanup' })]);
      expect(attempt.artifacts.filter((artifact) => artifact.kind === 'log')).toEqual([]);
      expect(outcome.exitCode).not.toBe(0);
      assertValidReport(outcome.report);
    } finally {
      project.cleanup();
    }
  });

  it('fails a serial group\'s cleanup and the run when a member\'s file cannot be written', async () => {
    const { outcome, project } = await runProject(
      {
        'tests/blocked.e2e.ts': `${BLOCKED}
test.describe('members', { serial: true }, () => {
  test('first member', async ({ screen }) => {
    await block(screen);
    await screen.navigate('/block');
  });

  test('second member', async ({ screen }) => {
    await screen.navigate('/two');
  });
});
`,
      },
      { config },
    );
    try {
      const attempt = outcome.report.run.serialGroups[0]!.attempts[0]!;
      expect(attempt.status).toBe('passed');
      expect(attempt.cleanup).toBe('failed');
      expect(attempt.secondaryErrors.filter((error) => error.phase === 'cleanup')).toHaveLength(2);
      expect(attempt.members.flatMap((member) => member.secondaryErrors)).toEqual([]);
      expect(outcome.exitCode).not.toBe(0);
      assertValidReport(outcome.report);
    } finally {
      project.cleanup();
    }
  });
});
