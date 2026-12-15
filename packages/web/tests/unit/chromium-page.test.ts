import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EngineCall, LocatorExpression, SemanticNode } from '@e2e-dev/core/engine';
import { dispatchTypeText as typeText, performAtPoint, performOnNode } from '../../src/chromium/actions.ts';
import { captureScreenshot } from '../../src/chromium/capture.ts';
import { HeldInput } from '../../src/chromium/cdp/input.ts';
import { classifyCdpActionError } from '../../src/chromium/errors.ts';
import { launchChromium, type LaunchedChromium } from '../../src/chromium/launch.ts';
import { locate } from '../../src/chromium/locate.ts';
import { CdpPage } from '../../src/chromium/page.ts';
import { CdpRefRegistry, measureCdpViewportIntersection as measureViewportIntersection, observePage, type ReadSettings } from '../../src/chromium/read.ts';
import { frameNode, selectorNode } from '../../src/locators.ts';

const MAIN = `<!doctype html><html><head><title>Chromium page</title></head><body>
<h1>Orders</h1>
<button id="inc" onclick="this.dataset.count = String(Number(this.dataset.count || 0) + 1)">Increment</button>
<label>Name <input id="name"></label>
<label>Password <input id="secret" type="password" value="hunter2"></label>
<label><input id="agree" type="checkbox"> Agree</label>
<select id="size"><option>Small</option><option>Large</option></select>
<input id="upload" type="file">
<input id="hidden-upload" type="file" style="display:none"><button id="pick" onclick="document.querySelector('#hidden-upload').click()">Pick file</button>
<div id="src" draggable="true" ondragstart="event.dataTransfer.setData('text/plain','x')" style="width:60px;height:30px;background:#ccc">Drag me</div>
<div id="dst" ondragover="event.preventDefault()" ondrop="this.dataset.dropped='yes'" style="width:60px;height:30px;background:#eee">Drop here</div>
<div id="list" style="height:60px;overflow:auto"><div style="height:600px">Long list</div></div>
<div style="height:2000px">Tall</div>
<iframe id="local" srcdoc="<button onclick=&quot;this.textContent='Clicked'&quot;>Inner</button>" style="width:200px;height:60px"></iframe>
<iframe id="remote" src="REMOTE" style="width:300px;height:80px"></iframe>
</body></html>`;

const REMOTE = `<!doctype html><html><body><label>Remote <input id="r"></label><button onclick="this.textContent='Remote done'">Remote go</button></body></html>`;

/** Pages of the regression tests, by path, each loaded in a tab of its own. */
const PAGES: Readonly<Record<string, string>> = {
  // A field whose browser refuses the inserted text, so a fill falls back to typing.
  '/refuses-insert': `<!doctype html><body><input id="f"><script>
    document.execCommand = () => false;
    globalThis.keys = 0;
    addEventListener('keydown', () => { globalThis.keys += 1; }, true);
  </script></body>`,
  '/number': '<!doctype html><body><input id="n" type="number"></body>',
  // The frame's own mask placement throws, and takes the frame away as it does.
  '/mask-fails': `<!doctype html><body><input type="password" value="hunter2"><iframe srcdoc="<input type=password value=hunter2><script>globalThis.e2eRemoveMasks = () => { frameElement.remove(); throw new Error('no masks here'); };</script>"></iframe></body>`,
  // The page scrolls as soon as the masks' layer goes in.
  '/scrolls': `<!doctype html><body><div style="height:3000px">Tall</div><script>
    new MutationObserver(() => scrollBy(0, 40)).observe(document.documentElement, { childList: true });
  </script></body>`,
  '/plain': '<!doctype html><body><p>Plain</p></body>',
  '/typing': '<!doctype html><body><input id="t" autofocus></body>',
  // The page hides its password field from its own DOM queries.
  '/hostile-query': `<!doctype html><body style="margin:0"><input type="password" value="secret" style="position:absolute;left:0;top:0;width:200px;height:100px;border:0;padding:0;background:rgb(255,0,0);color:rgb(255,0,0)"><script>
    document.querySelectorAll = () => [];
    Element.prototype.querySelectorAll = () => [];
    DocumentFragment.prototype.querySelectorAll = () => [];
  </script></body>`,
  '/zoomed': '<!doctype html><html style="zoom: 1.25"><body><div style="height:2000px">Zoomed</div></body></html>',
  // The first frame names its field as active whatever holds focus: Chromium clears a frame's focused element when
  // focus moves on in every way a test can drive, so this stands in for a document that kept one.
  '/two-frames': `<!doctype html><body><iframe id="a" srcdoc="<input id=f value=alpha><script>Object.defineProperty(document, 'activeElement', { get: () => document.querySelector('#f') });</script>"></iframe><iframe id="b" srcdoc="<input id=f value=beta>"></iframe></body>`,
  // A body with no height of its own: everything in it is positioned or a script.
  '/script-text': '<!doctype html><body><div style="position:fixed;top:0;left:0">Shown text</div><script>window.x = "HYDRATION_TOKEN"</script></body>',
};

let server: Server;
let browser: LaunchedChromium;
let page: CdpPage;
let origin: string;
const registry = new CdpRefRegistry();

function call(timeoutMs = 10_000): EngineCall {
  return { signal: AbortSignal.timeout(timeoutMs), timeoutMs, origin: 'test' };
}

const role = (value: string, name?: string): LocatorExpression => ({
  kind: 'query',
  query: { kind: 'role', value: { kind: 'string', value, exact: true }, ...(name === undefined ? {} : { name: { kind: 'string', value: name, exact: true } }) },
});

async function find(expression: LocatorExpression): Promise<readonly SemanticNode[]> {
  const settings: ReadSettings = { testIdAttribute: 'data-testid', site: origin, base64Transfer: true };
  return (await locate(page, expression, { registry, settings, deadline: Date.now() + 10_000, signal: AbortSignal.timeout(10_000) })).nodes;
}

async function one(expression: LocatorExpression): Promise<SemanticNode> {
  const nodes = await find(expression);
  expect(nodes).toHaveLength(1);
  return nodes[0]!;
}

function evaluate<T>(expression: string): Promise<T> {
  return page.evaluateMainWorld<T>(page.mainFrame, expression);
}

beforeAll(async () => {
  server = createServer((request, response) => {
    const { port } = server.address() as AddressInfo;
    response.setHeader('content-type', 'text/html');
    const own = PAGES[request.url ?? ''];
    response.end(own ?? (request.url === '/remote' ? REMOTE : MAIN.replace('REMOTE', `http://localhost:${port}/remote`)));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Forced, as Playwright's own out-of-process frame tests force it: Chromium keeps loopback frames in one process otherwise.
  browser = await launchChromium({ headed: false, chromiumSandbox: false, timeoutMs: 20_000, launch: { args: ['--site-per-process'] } });
  const { targetId } = await browser.connection.root.send('Target.createTarget', { url: 'about:blank' });
  page = await CdpPage.attach({ connection: browser.connection, targetId, viewport: { width: 800, height: 600 } });
  await page.navigate(`${origin}/`, { timeoutMs: 15_000, waitUntil: 'load' });
});

afterAll(async () => {
  await browser?.close();
  server?.close();
});

describe('CdpPage on real Chromium', () => {
  it('tracks the main frame, a same-process frame, and an out-of-process frame', async () => {
    expect(page.url()).toBe(`${origin}/`);
    expect(await page.title()).toBe('Chromium page');
    await expect.poll(() => page.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(3);
    const remote = page.frames().find((frame) => frame.url.includes('/remote'));
    expect(remote?.session).not.toBe(page.session);
  });

  it('observes the page with on-site frames entered, boxes in the viewport, and the root aliased', async () => {
    const settings: ReadSettings = { testIdAttribute: 'data-testid', site: origin, base64Transfer: true };
    const snapshot = await observePage(page, registry, settings, { pixels: true }, call());
    expect(snapshot.root.ref.id).toBe('root');
    expect(snapshot.location).toBe(`${origin}/`);
    expect(snapshot.viewport).toEqual({ width: 800, height: 600 });
    const all: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      all.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk(snapshot.root);
    expect(all.some((node) => node.role === 'heading' && node.name === 'Orders')).toBe(true);
    expect(all.some((node) => node.role === 'button' && node.name === 'Inner')).toBe(true);
    // The out-of-process frame is off the app's site: it stays a boundary node.
    expect(all.some((node) => node.name === 'Remote go')).toBe(false);
    expect(snapshot.pixels?.mediaType).toBe('image/png');
    expect(snapshot.maskedRegionCount).toBeGreaterThanOrEqual(1);
  });

  it('locates and taps, fills, checks, and selects', async () => {
    await performOnNode(page, registry, (await one(role('button', 'Increment'))).ref, { kind: 'tap' }, call());
    expect(await evaluate<string>('document.querySelector("#inc").dataset.count')).toBe('1');
    const name = await one({ kind: 'query', query: { kind: 'label', value: { kind: 'string', value: 'Name', exact: true } } });
    await performOnNode(page, registry, name.ref, { kind: 'fill', value: 'Ada', sensitive: false }, call());
    expect(await evaluate<string>('document.querySelector("#name").value')).toBe('Ada');
    await performOnNode(page, registry, (await one(selectorNode('#agree'))).ref, { kind: 'check' }, call());
    expect(await evaluate<boolean>('document.querySelector("#agree").checked')).toBe(true);
    await performOnNode(page, registry, (await one(selectorNode('#size'))).ref, { kind: 'selectOption', value: 'Large' }, call());
    expect(await evaluate<string>('document.querySelector("#size").value')).toBe('Large');
  });

  it('types into the focused field and refuses when nothing takes keys', async () => {
    await performOnNode(page, registry, (await one(selectorNode('#name'))).ref, { kind: 'focus' }, call());
    await typeText(page, { text: 'Lovelace', replace: true }, call());
    expect(await evaluate<string>('document.querySelector("#name").value')).toBe('Lovelace');
    await evaluate('document.activeElement.blur()');
    await expect(typeText(page, { text: 'x' }, call())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
  });

  it('acts inside a same-process frame and an out-of-process frame', async () => {
    const inner = await one(frameNode('#local', role('button', 'Inner')));
    expect(inner.rect?.x).toBeGreaterThan(0);
    await performOnNode(page, registry, inner.ref, { kind: 'tap' }, call());
    await expect.poll(async () => (await find(frameNode('#local', role('button', 'Clicked')))).length).toBe(1);
    const field = await one(frameNode('#remote', { kind: 'query', query: { kind: 'label', value: { kind: 'string', value: 'Remote', exact: true } } }));
    await performOnNode(page, registry, field.ref, { kind: 'fill', value: 'far away', sensitive: false }, call());
    const go = await one(frameNode('#remote', role('button', 'Remote go')));
    await performOnNode(page, registry, go.ref, { kind: 'tap' }, call());
    await expect.poll(async () => (await find(frameNode('#remote', role('button', 'Remote done')))).length).toBe(1);
    const remote = page.frames().find((frame) => frame.url.includes('/remote'))!;
    expect(await page.evaluateMainWorld<string>(remote.frameId, 'document.querySelector("#r").value')).toBe('far away');
  });

  it('uploads payloads, drags with HTML drag events, scrolls to an edge, and measures the viewport', async () => {
    const upload = await one(selectorNode('#upload'));
    await performOnNode(page, registry, upload.ref, { kind: 'setInputFilePayloads', files: [{ name: 'a.txt', mimeType: 'text/plain', buffer: new TextEncoder().encode('hi') }] }, call());
    expect(await evaluate<string>('document.querySelector("#upload").files[0].name')).toBe('a.txt');
    const target = await one(selectorNode('#dst'));
    await performOnNode(page, registry, (await one(selectorNode('#src'))).ref, { kind: 'dragTo', target: target.ref }, call());
    expect(await evaluate<string>('document.querySelector("#dst").dataset.dropped')).toBe('yes');
    await performOnNode(page, registry, (await one(selectorNode('#list'))).ref, { kind: 'scrollTo', edge: 'bottom' }, call());
    expect(await evaluate<number>('document.querySelector("#list").scrollTop')).toBeGreaterThan(400);
    const heading = await one(role('heading', 'Orders'));
    const measured = await measureViewportIntersection(page, heading.ref, registry, call());
    expect(measured.intersects).toBe(true);
  });

  it('uploads through a file chooser a button opens, and from paths', async () => {
    const pick = await one(role('button', 'Pick file'));
    await performOnNode(page, registry, pick.ref, { kind: 'setInputFilePayloads', files: [{ name: 'b.txt', mimeType: 'text/plain', buffer: new TextEncoder().encode('b') }] }, call());
    expect(await evaluate<string>('document.querySelector("#hidden-upload").files[0].name')).toBe('b.txt');
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'e2e-upload-')), 'c.txt');
    writeFileSync(file, 'c');
    await performOnNode(page, registry, (await one(selectorNode('#upload'))).ref, { kind: 'setInputFiles', paths: [file] }, call());
    expect(await evaluate<string>('document.querySelector("#upload").files[0].name')).toBe('c.txt');
    await expect(performOnNode(page, registry, (await one(selectorNode('#upload'))).ref, { kind: 'setInputFiles', paths: ['/no/such/file'] }, call())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('swipes the page, and reports a frame that is not there', async () => {
    await evaluate('window.scrollTo(0, 0)');
    await performOnNode(page, registry, { id: 'root', revision: '' }, { kind: 'swipe', direction: 'down' }, call());
    await expect.poll(() => evaluate<number>('window.scrollY')).toBeGreaterThan(0);
    await evaluate('window.scrollTo(0, 0)');
    await expect(find(frameNode('#missing', role('button')))).rejects.toMatchObject({ code: 'FRAME_NOT_FOUND' });
  });

  it('taps at a point', async () => {
    const button = await one(role('button', 'Increment'));
    const rect = button.rect!;
    await performAtPoint(page, { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }, { kind: 'tap' }, call());
    expect(await evaluate<string>('document.querySelector("#inc").dataset.count')).toBe('2');
  });

  it('captures a masked PNG, and refuses a clip outside the page', async () => {
    const blob = await captureScreenshot(page, {}, call());
    expect(blob.type).toBe('image/png');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect(Array.from(bytes.subarray(1, 4))).toEqual([0x50, 0x4e, 0x47]);
    const full = await captureScreenshot(page, { fullPage: true }, call());
    expect(full.size).toBeGreaterThan(0);
    await expect(captureScreenshot(page, { clip: { x: 99_999, y: 99_999, width: 10, height: 10 } }, call())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    // The masks are gone once the capture is.
    expect(await evaluate<number>('document.querySelectorAll("*").length')).toBeGreaterThan(0);
    expect(await evaluate<unknown>('typeof globalThis.e2eRemoveMasks')).toBe('undefined');
  });

  it('navigates back and forward', async () => {
    await page.navigate(`${origin}/second`, { timeoutMs: 10_000, waitUntil: 'load' });
    expect(page.url()).toBe(`${origin}/second`);
    await page.back({ timeoutMs: 10_000 });
    expect(page.url()).toBe(`${origin}/`);
    await page.forward({ timeoutMs: 10_000 });
    expect(page.url()).toBe(`${origin}/second`);
  });
});

describe('CdpPage regressions on real Chromium', () => {
  /** A tab of its own, on `pathname`, so the shared page's history stays as the tests above left it. */
  async function tab(pathname: string): Promise<CdpPage> {
    const { targetId } = await browser.connection.root.send('Target.createTarget', { url: 'about:blank' });
    const opened = await CdpPage.attach({ connection: browser.connection, targetId, viewport: { width: 800, height: 600 } });
    await opened.navigate(`${origin}${pathname}`, { timeoutMs: 10_000, waitUntil: 'load' });
    return opened;
  }

  async function onlyNode(on: CdpPage, selector: string): Promise<SemanticNode> {
    const settings: ReadSettings = { testIdAttribute: 'data-testid', site: origin, base64Transfer: true };
    const { nodes } = await locate(on, selectorNode(selector), { registry, settings, deadline: Date.now() + 10_000, signal: AbortSignal.timeout(10_000) });
    expect(nodes).toHaveLength(1);
    return nodes[0]!;
  }

  async function nodesOn(on: CdpPage, expression: LocatorExpression): Promise<readonly SemanticNode[]> {
    const settings: ReadSettings = { testIdAttribute: 'data-testid', site: origin, base64Transfer: true };
    return (await locate(on, expression, { registry, settings, deadline: Date.now() + 10_000, signal: AbortSignal.timeout(10_000) })).nodes;
  }

  /** Every message along an error's cause chain. */
  function messages(error: unknown): string[] {
    const out: string[] = [];
    for (let at = error; at instanceof Error; at = at.cause) out.push(at.message);
    return out;
  }

  it('never types a sensitive value the field refused to take inserted', async () => {
    const own = await tab('/refuses-insert');
    try {
      const methods: string[] = [];
      const send = own.session.send.bind(own.session) as (method: string, params?: unknown) => Promise<unknown>;
      own.session.send = ((method: string, params?: unknown) => {
        methods.push(method);
        return send(method, params);
      }) as typeof own.session.send;
      const field = await onlyNode(own, '#f');
      const refused = await performOnNode(own, registry, field.ref, { kind: 'fill', value: 's3cret', sensitive: true }, call()).catch((caught: unknown) => caught);
      expect(refused).toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(messages(refused).join('\n')).not.toContain('s3cret');
      expect(methods).not.toContain('Input.dispatchKeyEvent');
      expect(methods).not.toContain('Input.insertText');
      expect(await own.evaluateMainWorld<number>(own.mainFrame, 'globalThis.keys')).toBe(0);
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'document.querySelector("#f").value')).toBe('');
      // The same field takes a value that is not sensitive key by key, so the refusal above is the sensitive one's alone.
      await performOnNode(own, registry, field.ref, { kind: 'fill', value: 'plain', sensitive: false }, call());
      expect(methods).toContain('Input.dispatchKeyEvent');
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'document.querySelector("#f").value')).toBe('plain');
    } finally {
      await own.close();
    }
  });

  it('keeps a sensitive value with quotes and backslashes out of a refused fill and its causes', async () => {
    const own = await tab('/number');
    const secret = 'p"a\\ss\nword';
    try {
      const field = await onlyNode(own, '#n');
      const refused = await performOnNode(own, registry, field.ref, { kind: 'fill', value: secret, sensitive: true }, call()).catch((caught: unknown) => caught);
      expect(refused).toMatchObject({ code: 'NOT_ACTIONABLE' });
      const text = messages(refused).join('\n');
      expect(text).toContain('Cannot type text into input[type=number]');
      for (const form of [secret, JSON.stringify(secret), JSON.stringify(secret).slice(1, -1)]) expect(text).not.toContain(form);
    } finally {
      await own.close();
    }
    // Whatever a failure says, a sensitive fill's error leaves with no cause and neither form of the value.
    const quoted = new Error(`the input does not take ${JSON.stringify(secret)} (raw: ${secret})`, { cause: new Error(secret) });
    const scrubbed = classifyCdpActionError(quoted, { kind: 'fill', value: secret, sensitive: true }, false);
    expect(scrubbed.cause).toBeUndefined();
    expect(scrubbed.message).not.toContain(secret);
    expect(scrubbed.message).not.toContain(JSON.stringify(secret).slice(1, -1));
    expect(scrubbed.message).toContain('[redacted]');
  });

  it('withholds a capture when a frame could not be masked, even once that frame went away', async () => {
    const own = await tab('/mask-fails');
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(2);
      await expect(captureScreenshot(own, {}, call())).rejects.toMatchObject({ code: 'POLICY_DENIED' });
      expect(own.frames()).toHaveLength(1);
    } finally {
      await own.close();
    }
  });

  it('withholds a capture past the viewport during which the viewport scrolled', async () => {
    const own = await tab('/scrolls');
    try {
      await expect(captureScreenshot(own, { fullPage: true }, call())).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining('resized or scrolled') });
    } finally {
      await own.close();
    }
  });

  it('waits out the whole quiet window for networkidle after leaving an idle document', async () => {
    const own = await tab('/plain');
    try {
      // Long idle before the navigation: the quiet before it must not count toward the new document's.
      await new Promise((resolve) => setTimeout(resolve, 700));
      const started = performance.now();
      await own.navigate(`${origin}/plain?again`, { timeoutMs: 10_000, waitUntil: 'networkidle' });
      expect(performance.now() - started).toBeGreaterThanOrEqual(490);
    } finally {
      await own.close();
    }
  });

  it('types with one delay per character, on and off the key layout', async () => {
    const own = await tab('/typing');
    try {
      const timed = async (text: string): Promise<number> => {
        await own.evaluateMainWorld(own.mainFrame, 'document.querySelector("#t").value = ""; document.querySelector("#t").focus()');
        const started = performance.now();
        await own.keyboard.type(text, { delay: 100 });
        return performance.now() - started;
      };
      const ascii = await timed('abcd');
      const other = await timed('éüßø');
      expect(await own.evaluateMainWorld<string>(own.mainFrame, 'document.querySelector("#t").value')).toBe('éüßø');
      for (const elapsed of [ascii, other]) {
        expect(elapsed).toBeGreaterThanOrEqual(390);
        expect(elapsed).toBeLessThan(700);
      }
    } finally {
      await own.close();
    }
  });

  it('masks a password field the page hides from its own DOM queries', async () => {
    const own = await tab('/hostile-query');
    try {
      const blob = await captureScreenshot(own, {}, call());
      const base64 = Buffer.from(await blob.arrayBuffer()).toString('base64');
      // Decoded by the browser: the field's centre, scaled to the image.
      const pixel = await own.evaluateIsolated<number[]>(own.mainFrame, `async (base64) => {
        const bitmap = await createImageBitmap(await (await fetch('data:image/png;base64,' + base64)).blob());
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext('2d');
        context.drawImage(bitmap, 0, 0);
        const scale = bitmap.width / innerWidth;
        return [...context.getImageData(Math.round(100 * scale), Math.round(50 * scale), 1, 1).data];
      }`, [base64]);
      expect(pixel).toEqual([0, 0, 0, 255]);
    } finally {
      await own.close();
    }
  });

  it('captures the whole of a page with a zoomed root', async () => {
    const own = await tab('/zoomed');
    try {
      const full = await captureScreenshot(own, { fullPage: true }, call());
      expect(full.size).toBeGreaterThan(0);
    } finally {
      await own.close();
    }
  });

  it('keeps a button held in one tab out of another tab\'s pointer, and releases it in its own', async () => {
    const held = new HeldInput();
    const open = async (): Promise<{ readonly tab: CdpPage; readonly sent: { type: string; buttons?: number }[] }> => {
      const { targetId } = await browser.connection.root.send('Target.createTarget', { url: 'about:blank' });
      const opened = await CdpPage.attach({ connection: browser.connection, targetId, viewport: { width: 800, height: 600 }, held });
      const sent: { type: string; buttons?: number }[] = [];
      const send = opened.session.send.bind(opened.session) as (method: string, params?: unknown) => Promise<unknown>;
      opened.session.send = ((method: string, params?: { type: string; buttons?: number }) => {
        if (method === 'Input.dispatchMouseEvent' && params !== undefined) sent.push(params);
        return send(method, params);
      }) as typeof opened.session.send;
      return { tab: opened, sent };
    };
    const a = await open();
    const b = await open();
    try {
      await a.tab.mouse.down();
      await b.tab.mouse.up();
      await b.tab.mouse.move(10, 10);
      expect(b.sent.find((event) => event.type === 'mouseMoved')?.buttons).toBe(0);
      expect(a.tab.mouse.holds('left')).toBe(true);
      await held.release();
      expect(a.sent.at(-1)).toMatchObject({ type: 'mouseReleased', buttons: 0 });
      expect(a.tab.mouse.holds('left')).toBe(false);
    } finally {
      await a.tab.close();
      await b.tab.close();
    }
  });

  it('types into the frame that holds focus, not a sibling that still names an active element', async () => {
    const own = await tab('/two-frames');
    const value = (frame: string): Promise<string> => own.evaluateMainWorld<string>(own.mainFrame, `document.querySelector('#${frame}').contentDocument.querySelector('#f').value`);
    try {
      await expect.poll(() => own.frames().filter((frame) => frame.mainWorldId !== undefined).length).toBe(3);
      const [field] = await nodesOn(own, frameNode('#b', selectorNode('#f')));
      await performOnNode(own, registry, field!.ref, { kind: 'tap' }, call());
      expect(await own.evaluateMainWorld<boolean>(own.mainFrame, `document.querySelector('#a').contentDocument.hasFocus()`)).toBe(false);
      await typeText(own, { text: 'new', replace: true }, call());
      expect(await value('b')).toBe('new');
      expect(await value('a')).toBe('alpha');
    } finally {
      await own.close();
    }
  });

  it('never reads an inline script as the text of a body with no height', async () => {
    const own = await tab('/script-text');
    const text = (value: string): LocatorExpression => ({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value, exact: false } } });
    try {
      expect(await nodesOn(own, text('Shown text'))).not.toHaveLength(0);
      expect(await nodesOn(own, text('HYDRATION_TOKEN'))).toHaveLength(0);
    } finally {
      await own.close();
    }
  });
});
