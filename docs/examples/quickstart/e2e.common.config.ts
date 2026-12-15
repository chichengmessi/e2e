import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { gateway } from 'ai';

const app = { url: 'http://localhost:3000' };
const devServer = {
  command: { executable: 'npm', args: ['run', 'dev'], reuseExisting: true },
  readyUrl: app.url,
};

export default {
  agents: { default: { model: gateway('openai/gpt-6-luna-fast') } },
  targets: [
    { name: 'chromium', engine: web({ app, viewport: { width: 1440, height: 900 } }), ...devServer },
    { name: 'firefox', engine: web({ app, browser: 'firefox' }), ...devServer },
  ],
  timeout: 180_000,
  workers: 4,
  reporters: ['list', 'junit'],
  video: 'retain-on-failure',
} satisfies E2EConfig;
