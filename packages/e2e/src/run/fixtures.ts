/** The test-only operations around a single automation client. */
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { createClient, type ArtifactSink, type ClientEnvironment } from '@e2e-dev/core/lib/run/client';
import { createScreenshotContext, type ScreenshotContext, type WrittenScreenshots } from '@e2e-dev/core/lib/run/screenshots';
import type { TestTargetPair } from '../collect/select.ts';
import type { ResolvedConfig } from '../config/project.ts';
import { lazily } from '@e2e-dev/core/lib/run/screen-lifecycle';
import type { SetupSession, TestFixtures } from '../types/fixtures.ts';
import { testAgent, testContext } from './test-context.ts';
import { createRequest } from './request.ts';

export type AttemptFixtures = TestFixtures & { readonly session: SetupSession };

type TestEnvironment = ClientEnvironment & {
  readonly launch?: TestFixtures['launch'];
  readonly saveSession?: ((name: string) => Promise<void>) | undefined;
};

/** Select the baseline and comparison settings for one test on one target. */
export function testScreenshots(config: ResolvedConfig, pair: TestTargetPair, written: WrittenScreenshots, artifacts: ArtifactSink): ScreenshotContext {
  return createScreenshotContext({
    projectRoot: config.projectRoot,
    ci: config.ci,
    update: config.updateSnapshots,
    targetName: pair.target.name,
    pathTemplate: config.snapshotPathTemplate,
    file: pair.test.file,
    titlePath: pair.test.titlePath,
    written,
    ignore: config.ignoreSnapshots,
    artifacts,
    tolerance: config.toHaveScreenshot,
  });
}

/** Preserve lazy acquisition and share the exact app and screen objects with context. */
export function createFixtures(environment: TestEnvironment) {
  const client = createClient(environment);
  const agent = testAgent(client);
  const context = lazily(() => testContext(client, environment.target.name, undefined, agent));
  const request = lazily(() => createRequest({ environment, actionTimeout: client.actionTimeout }));
  const fixtures: AttemptFixtures = {
    get agent() { return agent(); },
    get app() { return client.app; },
    get screen() { return client.screen; },
    launch: environment.launch ?? (async () => { throw new ConfigurationError('UNSUPPORTED_CAPABILITY', 'launch() needs a running test'); }),
    get context() { return context(); },
    get request() { return request(); },
    platform: environment.target.platform,
    services: client.services,
    session: {
      async save(name) {
        const { saveSession } = environment;
        if (!saveSession) throw new ConfigurationError('INVALID_CONFIG', 'session.save() is only available inside setup tests');
        await environment.steps.run('session', 'session.save', name, () => saveSession(name));
      },
    },
  };
  return { fixtures, agentRuntime: client.agentRuntime };
}
