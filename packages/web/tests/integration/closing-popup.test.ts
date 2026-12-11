/** A `check()` or `uncheck()` whose change closes its own popup tab, through the public `launch(web())` API. */
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch, type Context } from '@e2e-dev/core';
import { web } from '../../src/index.ts';

const ROUTES: Readonly<Record<string, string>> = {
  '/opener': `<!doctype html><button onclick="window.open('/popup', '_blank')">Open</button>`,
  '/popup': `<!doctype html><label><input type="checkbox" onchange="window.close()">Done</label><label><input type="checkbox" checked onchange="window.close()">Keep open</label><label><input type="checkbox" onclick="event.preventDefault(); setTimeout(() => window.close(), 300)">Refuse</label>`,
};

describe('a popup tab a checkbox closes', () => {
  const server = createServer((request, response) => {
    const html = ROUTES[request.url ?? '/'];
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html' });
    response.end(html ?? 'not found');
  });

  let host: Context<ReturnType<typeof web>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    host = await launch(web(), { app: { url: `http://127.0.0.1:${address.port}` } });
  });

  afterAll(async () => {
    try {
      await host?.close();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('treats a check or an uncheck whose change closes its own popup tab as done', async () => {
    await using session = await host.create();
    await session.screen.navigate('/opener');
    for (const change of [(popup: typeof session.screen) => popup.getByRole('checkbox', 'Done').check(), (popup: typeof session.screen) => popup.getByRole('checkbox', 'Keep open').uncheck()]) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await expect(change(popup)).resolves.toBeUndefined();
    }
  });

  it('fails a check its box refuses, though its popup tab closes after a read found the box unchanged', async () => {
    await using session = await host.create();
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await expect(popup.getByRole('checkbox', 'Refuse').check()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });
});
