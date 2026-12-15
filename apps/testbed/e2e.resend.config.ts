import { defineConfig } from 'e2e';
import { registerProviderKey } from 'e2e/agent';
import { web } from '@e2e-dev/web';

registerProviderKey('resend', process.env.RESEND_API_KEY);

export default defineConfig({
  projectId: 'e2e.resend.live',
  targets: [
    {
      name: 'web',
      engine: web({ app: { url: 'http://127.0.0.1:4277' } }),
      command: {
        executable: 'node',
        args: ['app/resend-signup.mjs'],
        inheritEnv: ['RESEND_API_KEY'],
        env: { PORT: '4277', EMAIL_FROM: process.env.RESEND_FROM ?? 'Acme <onboarding@resend.dev>' },
      },
      readyUrl: 'http://127.0.0.1:4277',
    },
  ],
  tests: ['tests-resend/signup.e2e.ts'],
  workers: 2,
  retries: 0,
  timeout: 120_000,
});
