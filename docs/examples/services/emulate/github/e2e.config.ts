import { defineConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { github } from './services/github.ts';

export default defineConfig({
  projectId: 'dev.example.bugs',
  services: { github },
  targets: [
    {
      name: 'web',
      engine: web({ app: { url: 'http://127.0.0.1:3000' } }),
      command: {
        executable: 'node',
        args: ['app/server.mjs'],
        env: ({ services }) => ({
          PORT: '3000',
          GITHUB_TOKEN: services.github.token,
          GITHUB_API_URL: services.github.url,
        }),
      },
      readyUrl: 'http://127.0.0.1:3000',
    },
  ],
});
