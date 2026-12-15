import { defineConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { google } from './services/google.ts';

export default defineConfig({
  projectId: 'dev.example.accounts',
  services: { google },
  targets: [
    {
      name: 'web',
      engine: web({ app: { url: 'http://127.0.0.1:3000' } }),
      command: {
        executable: 'node',
        args: ['app/server.mjs'],
        env: ({ services }) => ({
          PORT: '3000',
          GOOGLE_CLIENT_ID: 'test-client-id',
          GOOGLE_CLIENT_SECRET: 'test-client-secret',
          GOOGLE_ISSUER: services.google.url,
        }),
      },
      readyUrl: 'http://127.0.0.1:3000',
    },
  ],
});
