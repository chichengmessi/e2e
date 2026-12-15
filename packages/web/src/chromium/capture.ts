/**
 * Pixels: screenshots of the viewport or the whole page with every secure
 * field painted over, in the main document and in every frame's, the caret
 * hidden and animations stopped by the same placement. Each frame is masked
 * twice: in the page's own world, which knows its closed shadow roots, and
 * in an isolated world, whose DOM queries the page cannot replace. A capture
 * whose masks did not hold (a navigation under it, a field that appeared or
 * moved, a document with no record of its closed shadow roots) is withheld.
 */

import { CallBudget, ConfigurationError, TestError, withTimeout, type EngineCall, type EngineScreenshotOptions, type ObservationPixels } from '@e2e-dev/core/engine';
import { CLOSED_SHADOW_ROOTS_KEY, placeMasks, removeMasks, SECURE_FIELD_SELECTOR, type MaskState } from '@e2e-dev/dom';
import { translateCdpError } from './errors.ts';
import type { CdpFrame, CdpPage } from './page.ts';

/** Budget for one masked capture of an observation, still capped by its call: a heavy page costs the observation a moment, not the step. */
const PIXEL_CAPTURE_TIMEOUT_MS = 10_000;

/** The most one frame may hold a capture while its masks are placed or taken away. */
const FRAME_MASK_TIMEOUT_MS = 2_000;

/** The most pixels on a side one `Page.captureScreenshot` paints; past it Chromium repeats the start of the page. */
const MAX_CAPTURE_PIXELS = 16_384;

/** The viewport at mask placement, in CSS pixels. */
interface Viewport {
  readonly width: number;
  readonly height: number;
  readonly x: number;
  readonly y: number;
  readonly ratio: number;
}

/** Mask placement or removal in one world of a frame: in the page's own, whether closed shadow roots were tracked; in the isolated one, the viewport at placement and at removal whether it moved under the capture. */
interface FrameMasks extends MaskState {
  readonly tracked?: boolean;
  readonly viewport?: Viewport;
  readonly disturbed?: boolean;
}

/** One frame's masks in both worlds: the page's own (the caller's selector, closed shadow roots too) and the isolated one's (the secure fields, where the page cannot hide one from the query); undefined where a world could not answer. */
interface FrameLayers {
  readonly own: FrameMasks | undefined;
  readonly guard: FrameMasks | undefined;
}

/** Where a frame's isolated world keeps the watch on its viewport between placement and removal. */
const VIEWPORT_WATCH_KEY = 'e2e.captureViewportWatch';

/**
 * Starts the watch on the viewport in a frame's isolated world, where the
 * page cannot take it apart: a capture past the viewport can resize and
 * scroll the page under the masks and put it back before they are read
 * again. A resize is read off a hidden viewport-sized probe, not the
 * `resize` event, which Chromium fires on every such capture even when
 * nothing was laid out anew, and is measured the same way each time, since a
 * zoomed root lays out `contentRect` in other units; a scroll by where its
 * event finds the page. Its cleanup is kept before anything is added, so a
 * watch that failed half way takes back what it added.
 */
const WATCH = `function () {
  const key = Symbol.for(${JSON.stringify(VIEWPORT_WATCH_KEY)});
  globalThis[key]?.off();
  delete globalThis[key];
  const where = () => [innerWidth, innerHeight, scrollX, scrollY, visualViewport?.pageLeft, visualViewport?.pageTop].join();
  const state = { fired: false, at: where(), where };
  // A scroll made before placement can still dispatch its event under the capture: only one that finds the page elsewhere counts.
  const note = () => { if (where() !== state.at) state.fired = true; };
  const targets = [window, window.visualViewport].filter((target) => target != null);
  const probe = document.createElement('div');
  let observer;
  state.off = () => {
    for (const target of targets) target.removeEventListener('scroll', note);
    observer?.disconnect();
    probe.remove();
  };
  globalThis[key] = state;
  for (const target of targets) target.addEventListener('scroll', note);
  probe.style.cssText = 'all: initial !important; position: fixed !important; inset: 0 !important; visibility: hidden !important; pointer-events: none !important;';
  document.documentElement.append(probe);
  const placed = probe.getBoundingClientRect();
  observer = new ResizeObserver(() => {
    const now = probe.getBoundingClientRect();
    if (now.width !== placed.width || now.height !== placed.height) state.fired = true;
  });
  observer.observe(probe);
  return true;
}`;

/** `placeMasks` run in a frame's own world, where the closed shadow roots are recorded, with whether they are. */
const PLACE = `function (selector) {
  const tracked = Symbol.for(${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)}) in globalThis;
  return { ...(${placeMasks.toString()})(selector), tracked };
}`;

/** `placeMasks` run in a frame's isolated world over the secure fields in the document and its open shadow roots, with the viewport after every placement. */
const GUARD = `function (selector) {
  const masks = (${placeMasks.toString()})(selector);
  const viewport = { width: innerWidth, height: innerHeight, x: scrollX, y: scrollY, ratio: devicePixelRatio };
  return { ...masks, viewport };
}`;

/** `removeMasks` run in a frame's own world. */
const REMOVE = `function (selector) {
  return (${removeMasks.toString()})(selector);
}`;

/** `removeMasks` run in a frame's isolated world, with `watch` whether the viewport resized or scrolled since `WATCH`, by its events or where it is now; a watch that is gone counts as one. */
const UNGUARD = `function (selector, watch) {
  const key = Symbol.for(${JSON.stringify(VIEWPORT_WATCH_KEY)});
  const state = globalThis[key];
  delete globalThis[key];
  let disturbed = false;
  if (watch) {
    disturbed = typeof state?.off !== 'function' || typeof state.where !== 'function' || state.fired !== false || state.where() !== state.at;
    try { state?.off(); } catch {}
  }
  return { ...(${removeMasks.toString()})(selector), disturbed };
}`;

/** What a capture keeps: the viewport, or the whole page cut to a clip. */
interface Region {
  readonly fullPage: boolean;
  readonly clip?: EngineScreenshotOptions['clip'];
}

/** A capture's pixels, how many CSS pixels wide they span, and how far a whole-page capture is scrolled. */
interface Shot {
  readonly image: Uint8Array<ArrayBuffer>;
  readonly logicalWidth: number;
  readonly scroll?: { readonly x: number; readonly y: number };
}

/** A capture with its masks painted over, or why it is withheld; `masked` counts the regions the masks covered either way. */
type MaskedCapture = { readonly masked: number } & (Shot | { readonly withheld: string });

/** One capture of a page at a time: the masks are the page's, and a second capture would take the first one's away. */
const turns = new WeakMap<CdpPage, Promise<unknown>>();

/** Runs `work` once the page's capture before it finished. */
function inTurn<T>(page: CdpPage, work: () => Promise<T>): Promise<T> {
  const turn = (turns.get(page) ?? Promise.resolve()).then(work);
  turns.set(page, turn.catch(() => undefined));
  return turn;
}

/** Runs a mask function in one world of a frame, bounded; undefined when the frame could not answer. */
function inFrame<T>(page: CdpPage, frameId: string, world: 'main' | 'isolated', source: string, args: readonly unknown[]): Promise<T | undefined> {
  // With no arguments a source is evaluated as an expression: the function is called in it.
  const run = args.length === 0 ? `(${source})()` : source;
  const work = world === 'main' ? page.evaluateMainWorld<T>(frameId, run, args) : page.evaluateIsolated<T>(frameId, run, args);
  return withTimeout(work, FRAME_MASK_TIMEOUT_MS, () => new Error('the frame did not answer in time')).catch(() => undefined);
}

/**
 * Masks a frame in both worlds, after starting the watch on its viewport
 * when `watch` asks: the page's own masks first, so the caller's selectors
 * never match the isolated world's layer, then the isolated world's over the
 * secure fields, which a page that replaced its own DOM queries cannot hide.
 */
async function placeInFrame(page: CdpPage, frameId: string, selector: string, watch: boolean): Promise<FrameLayers> {
  const watching = watch ? await inFrame<boolean>(page, frameId, 'isolated', WATCH, []) : true;
  const own = await inFrame<FrameMasks>(page, frameId, 'main', PLACE, [selector]);
  const guard = await inFrame<FrameMasks>(page, frameId, 'isolated', GUARD, [SECURE_FIELD_SELECTOR]);
  return { own, guard: watching === true ? guard : undefined };
}

/** Takes a frame's masks away in the reverse order, the isolated world's (and its watch) first. */
async function removeFromFrame(page: CdpPage, frameId: string, selector: string, watch: boolean): Promise<FrameLayers> {
  const guard = await inFrame<FrameMasks>(page, frameId, 'isolated', UNGUARD, [SECURE_FIELD_SELECTOR, watch]);
  const own = await inFrame<FrameMasks>(page, frameId, 'main', REMOVE, [selector]);
  return { own, guard };
}

/** Whether a frame with no world yet has a document that would paint: one that committed anything but an empty `about:blank`. */
function paintsWithoutWorld(frame: CdpFrame): boolean {
  return frame.mainWorldId === undefined && frame.url !== '' && frame.url !== 'about:blank';
}

/** The selector every mask covers: the secure fields, and any the caller adds. */
function maskSelector(extra: readonly string[]): string {
  return [SECURE_FIELD_SELECTOR, ...extra].join(', ');
}

/** Why masks placed in every frame cannot be trusted with a capture; undefined when they can. */
function placementFailure(placed: readonly FrameLayers[], main: FrameLayers | undefined): string | undefined {
  if (main?.guard?.viewport === undefined || main.own === undefined) return 'the main document could not be masked, so the screenshot is withheld';
  if (placed.some(({ own, guard }) => own === undefined || guard === undefined)) return 'a frame on the page could not be masked, so the screenshot is withheld';
  if (placed.some(({ own }) => own?.tracked !== true)) return 'a document on the page keeps no record of its closed shadow roots, so no mask is known to reach a secure field inside one, and the screenshot is withheld';
  if (placed.some(({ own, guard }) => own?.placed !== true || guard?.placed !== true)) return 'a mask did not cover the secure field it was placed over, so the screenshot is withheld';
  return undefined;
}

/** Why one world's masks, placed as `before`, did not hold through a capture as `now` finds them; undefined when they did. */
function heldFailure(before: FrameMasks, now: FrameMasks | undefined): string | undefined {
  if (now === undefined) return 'a masked document could not be read after the screenshot, so it is withheld';
  if (now.disturbed === true) return 'the viewport resized or scrolled while the screenshot was taken, which can move a field out from under its mask, so the screenshot is withheld';
  // Lost masks mean another document was loaded under the capture, whether or not the first one had a secure field.
  if (!now.placed) return 'the masks did not last through the screenshot (the page loaded another document, or removed them), so the screenshot is withheld';
  if (now.count > before.count) return 'a secure field appeared while the screenshot was taken, after its masks were placed, so the screenshot is withheld';
  if (now.boxes !== before.boxes) return 'a secure field moved while the screenshot was taken, out from under its mask, so the screenshot is withheld';
  return undefined;
}

/**
 * Places masks in every frame, takes the pixels, takes the masks away, and
 * judges whether the image could show anything the masks were meant to
 * cover. No pixels are taken unless every frame's masks were placed, and the
 * capture is withheld when any frame attached, went away, or loaded another
 * document under it. The masks never outlive the capture, whatever became
 * of it.
 */
async function captureUnderMasks(page: CdpPage, region: Region, scale: 'css' | 'device', selector: string): Promise<MaskedCapture> {
  const changes = page.frameChanges;
  const all = page.frames();
  if (all.some((frame) => page.setupFailed(frame.frameId) || paintsWithoutWorld(frame))) {
    return { masked: 0, withheld: 'a frame on the page could not be masked, so the screenshot is withheld' };
  }
  const frames = all.filter((frame) => frame.mainWorldId !== undefined).map((frame) => frame.frameId);
  // Only a capture past the viewport moves it: a viewport capture paints what is shown, and a scroll the app made just before would withhold it for nothing.
  const watch = region.fullPage;
  const placed = await Promise.all(frames.map((frameId) => placeInFrame(page, frameId, selector, watch)));
  // Both worlds cover the secure fields outside closed shadow roots: a frame counts the regions of the world that found more.
  const masked = placed.reduce((sum, { own, guard }) => sum + Math.max(own?.count ?? 0, guard?.count ?? 0), 0);
  const main = placed[frames.indexOf(page.mainFrame)];
  const refused = placementFailure(placed, main);
  let shot: Shot | undefined;
  let after: FrameLayers[];
  try {
    if (refused === undefined) shot = await takeShot(page, region, scale, main!.guard!.viewport!);
  } finally {
    after = await Promise.all(frames.map((frameId) => removeFromFrame(page, frameId, selector, watch)));
  }
  if (refused !== undefined || shot === undefined) return { masked, withheld: refused ?? 'the screenshot could not be taken' };
  if (page.frameChanges !== changes) return { masked, withheld: 'a frame attached, went away, or loaded another document while the screenshot was taken, so it is withheld' };
  for (let index = 0; index < frames.length; index += 1) {
    const before = placed[index]!;
    const now = after[index]!;
    const failed = heldFailure(before.guard!, now.guard) ?? heldFailure(before.own!, now.own);
    if (failed !== undefined) return { masked, withheld: failed };
  }
  return { masked, ...shot };
}

/** The part of `box` inside `bounds`; undefined when none of it is. */
function overlap(
  box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
): { x: number; y: number; width: number; height: number } | undefined {
  const x = Math.max(box.x, bounds.x);
  const y = Math.max(box.y, bounds.y);
  const width = Math.min(box.x + box.width, bounds.x + bounds.width) - x;
  const height = Math.min(box.y + box.height, bounds.y + bounds.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}

/**
 * The pixels of the viewport, or of the whole page cut to the region's clip,
 * one image pixel per CSS pixel (`css`) or per device pixel (`device`).
 * Chromium paints past the viewport without scrolling or resizing the page.
 */
async function takeShot(page: CdpPage, region: Region, scale: 'css' | 'device', viewport: Viewport): Promise<Shot> {
  const { session } = page;
  const ratio = viewport.ratio > 0 ? viewport.ratio : 1;
  if (!region.fullPage) {
    // A clip is in the document's coordinates, so the viewport's is where the document is scrolled to; its whole inner size, scrollbars included.
    const clip = scale === 'css' && ratio !== 1 ? { x: viewport.x, y: viewport.y, width: viewport.width, height: viewport.height, scale: 1 / ratio } : undefined;
    const { data } = await session.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, ...(clip === undefined ? {} : { clip }) });
    return { image: Buffer.from(data, 'base64'), logicalWidth: viewport.width };
  }
  const metrics = await session.send('Page.getLayoutMetrics');
  const zoom = metrics.cssVisualViewport.zoom ?? 1;
  const scrolled = { x: metrics.cssVisualViewport.pageX, y: metrics.cssVisualViewport.pageY };
  const content = metrics.cssContentSize;
  const whole = { x: 0, y: 0, width: Math.ceil(content.width), height: Math.ceil(content.height) };
  let kept = whole;
  if (region.clip !== undefined) {
    const inside = overlap(region.clip, whole);
    const { x, y, width, height } = region.clip;
    if (inside === undefined) throw new TestError('INVALID_ARGUMENT', `screenshot clip { x: ${x}, y: ${y}, width: ${width}, height: ${height} } is outside the page`);
    kept = inside;
  }
  const factor = scale === 'css' ? 1 : ratio;
  if (Math.max(kept.width * factor, kept.height * factor) > MAX_CAPTURE_PIXELS) {
    throw new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      `a ${Math.ceil(kept.width * factor)}x${Math.ceil(kept.height * factor)} capture is past the ${MAX_CAPTURE_PIXELS} pixels on a side Chromium paints in one screenshot; capture a clip of the page`,
    );
  }
  // The clip is read in the page's zoomed pixels, and `devicePixelRatio` counts the zoom too.
  const clip = { x: kept.x * zoom, y: kept.y * zoom, width: kept.width * zoom, height: kept.height * zoom, scale: scale === 'css' ? 1 / ratio : 1 };
  const { data } = await session.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, clip, captureBeyondViewport: true });
  return { image: Buffer.from(data, 'base64'), logicalWidth: kept.width, scroll: scrolled };
}

/** An observation's masked pixels, how many regions the masks covered, and whether every mask was proven to hold. */
export interface PixelCapture {
  readonly pixels: ObservationPixels;
  readonly maskedRegionCount: number;
  /** Every frame's masks were placed and held through the capture, independently of the semantic read. */
  readonly maskingProven: boolean;
}

/**
 * Masked pixels for an observation: the viewport, or with `fullPage` the
 * whole page with `scroll` set to how far it is scrolled, at one image pixel
 * per CSS pixel so a point in the image is a point in the tree. A capture
 * whose masks did not hold is refused (`POLICY_DENIED`): no pixels leave.
 */
export function capturePixels(page: CdpPage, call: EngineCall, { fullPage = false }: { readonly fullPage?: boolean } = {}): Promise<PixelCapture> {
  const budget = new CallBudget({ ...call, timeoutMs: Math.max(1, Math.min(call.timeoutMs, PIXEL_CAPTURE_TIMEOUT_MS)) }, 'observation screenshot', translateCdpError);
  return budget.run(async () => {
    const capture = await inTurn(page, () => captureUnderMasks(page, { fullPage }, 'css', SECURE_FIELD_SELECTOR));
    if ('withheld' in capture) throw new ConfigurationError('POLICY_DENIED', capture.withheld);
    return {
      pixels: {
        data: capture.image,
        mediaType: 'image/png',
        ...(fullPage ? { scale: 1, scroll: capture.scroll ?? { x: 0, y: 0 } } : { logicalWidth: capture.logicalWidth }),
      },
      maskedRegionCount: capture.masked,
      maskingProven: true,
    };
  });
}

/** An artifact screenshot's region, and selectors to mask beside the secure fields. */
export interface ScreenshotOptions extends EngineScreenshotOptions {
  readonly masks?: readonly string[];
}

/**
 * `artifacts.screenshot`: the viewport, or the whole page the options ask
 * for (cut to their clip), at device scale with every secure field and every
 * `masks` match painted over, as a PNG. Refused with `POLICY_DENIED` when
 * the masks did not hold, and with `INVALID_ARGUMENT` for a clip outside the
 * page.
 */
export function captureScreenshot(page: CdpPage, options: ScreenshotOptions, call: EngineCall): Promise<Blob> {
  const budget = new CallBudget(call, 'screenshot', translateCdpError);
  return budget.run(async () => {
    const region: Region = { fullPage: options.fullPage === true || options.clip !== undefined, ...(options.clip === undefined ? {} : { clip: options.clip }) };
    const capture = await inTurn(page, () => captureUnderMasks(page, region, 'device', maskSelector(options.masks ?? [])));
    if ('withheld' in capture) throw new ConfigurationError('POLICY_DENIED', capture.withheld);
    return new Blob([capture.image], { type: 'image/png' });
  });
}
