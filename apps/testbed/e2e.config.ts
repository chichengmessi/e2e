import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { decisionFilter } from '@e2e-dev/decision';
import { gateway } from 'ai';

/** The playground the local suite runs against; configs over other browsers drive the same app. */
export const TESTBED_APP = { url: 'http://127.0.0.1:4271' };

export default {
  projectId: 'dev.e2e.testbed',
  targets: [
    {
      name: 'web',
      engine: web({ app: TESTBED_APP }),
      command: { executable: 'node', args: ['app/server.mjs'], env: { PORT: '4271' } },
      readyUrl: TESTBED_APP.url,
    },
  ],
  filters: [decisionFilter({ model: gateway.decisionModel('typesafe-ai/jev') })],
  credentials: {
    admin: {
      username: 'admin',
      password: 'admin-pass',
    },
  },
} satisfies E2EConfig;
