/**
 * One Chromium page target: its DevTools sessions (the page's own and one
 * per out-of-process iframe), the frames they hold, the execution contexts
 * the engine's page-side code runs in, the document scripts every new
 * document runs, navigation, dialogs, file choosers, emulation, and the
 * keyboard and mouse.
 */

import type { Protocol } from 'devtools-protocol';
import { callAborted, EngineError, raceAbort, TestError, withTimeout } from '@e2e-dev/core/engine';
import { READER_INIT_SCRIPTS, REGISTRY_KEY, unreachableReason } from '@e2e-dev/dom';
import type { ClockCall } from '../clock.ts';
import type { WebMedia } from '../media.ts';
import { invalidState } from '../support.ts';
import type { Connection, Session } from './cdp/connection.ts';
import { HeldInput, Keyboard, Mouse } from './cdp/input.ts';
import { isNavigationRaceError, PageScriptError, stale } from './errors.ts';
import { CLOCK_INIT_SCRIPT, clockControl } from './in-page/clock.ts';
import { nodeOp, type NodeOps } from './in-page/node-ops.ts';

/** The isolated world the engine's own reads run in, apart from the app's globals. */
const WORLD_NAME = '__e2e_web__';

/** The lifecycle point a navigation waits for, as `screen.navigate({ waitUntil })` names it. */
export type WaitUntil = 'commit' | 'domcontentloaded' | 'load' | 'networkidle';

/** How long the network must stay quiet for `networkidle`, as Playwright waits. */
const NETWORK_IDLE_MS = 500;

/** How long a page waits for a frame's execution context to appear after a navigation committed. */
const CONTEXT_WAIT_MS = 10_000;

/** How long `title()` waits on a page that does not answer before it reports no title. */
const TITLE_TIMEOUT_MS = 1_000;

/**
 * Async scripts can attach their event handlers after DOMContentLoaded.
 * Give their queued work a turn after paint, bounded in case a resource stalls.
 */
function settleScripts(): Promise<void> | undefined {
  if (document.hidden || !document.querySelector('script[async][src]')) return;
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      window.removeEventListener('load', loaded);
      resolve();
    };
    const loaded = (): void => {
      requestAnimationFrame(() => requestIdleCallback(finish));
    };
    const timer = setTimeout(finish, 150);
    if (document.readyState === 'complete') loaded();
    else window.addEventListener('load', loaded, { once: true });
  });
}

/** The function a cached page function is called through: the function itself is the receiver. */
const CALL_SELF = 'function (...args) { return this(...args); }';

const NODE_OP_SOURCE = nodeOp.toString();
const CALL_REGISTRY_OP = `function (id, op, args) {
  const element = globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})]?.get(id)?.deref();
  if (!element?.isConnected) throw new Error('Node is detached: it is no longer in the document');
  return this(element, op, args);
}`;

/**
 * Page-side: where a point of an iframe's viewport is in its document's
 * viewport, through the iframe's own transform, and with `hitTest` whether a
 * click there reaches the iframe (it is shown and nothing covers it). The
 * transform maps the iframe's untransformed box about its origin; the box's
 * untransformed place is what its transformed bounds leave once the mapped
 * corners are taken away. A transform on an element around the iframe is not
 * followed.
 */
const FRAME_BOX = `function (x, y, hitTest) {
  const style = getComputedStyle(this);
  const width = this.offsetWidth;
  const height = this.offsetHeight;
  const origin = style.transformOrigin.split(' ').map((part) => parseFloat(part) || 0);
  const matrix = style.transform !== 'none' && typeof DOMMatrix === 'function' ? new DOMMatrix(style.transform) : undefined;
  const map = (px, py) => {
    if (matrix === undefined) return { x: px, y: py };
    const at = matrix.transformPoint({ x: px - origin[0], y: py - origin[1], z: 0, w: 1 });
    const w = at.w === 0 ? 1 : at.w;
    return { x: at.x / w + origin[0], y: at.y / w + origin[1] };
  };
  const corners = [map(0, 0), map(width, 0), map(0, height), map(width, height)];
  const bounds = this.getBoundingClientRect();
  const left = bounds.left - Math.min(...corners.map((corner) => corner.x));
  const top = bounds.top - Math.min(...corners.map((corner) => corner.y));
  const inner = map(this.clientLeft + (parseFloat(style.paddingLeft) || 0) + x, this.clientTop + (parseFloat(style.paddingTop) || 0) + y);
  const point = { x: left + inner.x, y: top + inner.y };
  if (!hitTest) return { ...point, hit: true };
  if (!this.checkVisibility({ visibilityProperty: true })) return { ...point, hit: false };
  const closed = globalThis[Symbol.for('e2e.closedShadowRoots')];
  let at = document.elementFromPoint(point.x, point.y);
  for (let depth = 0; at !== null && depth < 32; depth += 1) {
    const shadow = at.shadowRoot ?? closed?.get(at);
    const found = shadow?.elementFromPoint(point.x, point.y) ?? null;
    if (found === null || found === at) break;
    at = found;
  }
  return { ...point, hit: at === this };
}`;

/** One frame of the page, in its own document or an out-of-process one. */
export interface CdpFrame {
  readonly frameId: string;
  /** The frame it sits in; undefined for the main frame. */
  readonly parentId: string | undefined;
  /** The session its document answers on: the page's, or the out-of-process iframe's. */
  readonly session: Session;
  readonly url: string;
  readonly name: string;
  readonly loaderId: string;
  /** The page's own world, where the reader's document scripts ran; undefined while the document has none. */
  readonly mainWorldId: number | undefined;
  /** The engine's isolated world, once made for the current document. */
  readonly isolatedWorldId: number | undefined;
}

interface FrameState {
  frameId: string;
  parentId: string | undefined;
  session: Session;
  url: string;
  name: string;
  loaderId: string;
  /** The URL the current document failed to load, when the browser shows its error page instead. */
  unreachableUrl: string | undefined;
  /** Why the frame's last document request failed, `net::ERR_...`. */
  loadError: string | undefined;
  /** Lifecycle events of the current document. */
  lifecycle: Set<string>;
  mainWorldId: number | undefined;
  isolatedWorldId: number | undefined;
  isolated: Promise<number> | undefined;
  /** Constant engine functions kept as handles in one context. */
  functions: Map<string, { readonly contextId: number; readonly handle: Promise<string> }>;
}

/** A request `networkidle` waits for. */
interface InflightRequest {
  readonly sessionId: string;
  readonly frameId: string;
  readonly loaderId: string;
}

/** A native dialog the page opened, as `DialogRouter.dispatch` reads one. */
export interface CdpDialog {
  type(): 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message(): string;
  defaultValue(): string;
  accept(promptText?: string): Promise<void>;
  dismiss(): Promise<void>;
}

/** A file chooser the page opened, held back from the screen. */
export interface FileChooser {
  readonly session: Session;
  readonly frameId: string;
  /** The input the chooser belongs to, in its frame's session; undefined when the browser names none. */
  readonly backendNodeId: number | undefined;
  readonly mode: 'selectSingle' | 'selectMultiple';
}

/** What a hook on a page's sessions learns of each one. */
export interface ChildSessionInfo {
  readonly targetId: string;
  /** `page` for the page's own session, `iframe` for an out-of-process iframe, else a worker type. */
  readonly type: string;
  readonly url: string;
}

/** A hook on every session of the page: run before an attached target starts. */
export type ChildSessionHook = (session: Session, info: ChildSessionInfo) => void | Promise<void>;

/** The emulation a page applies, and every out-of-process iframe it attaches. */
export interface PageEmulation {
  readonly viewport?: { readonly width: number; readonly height: number } | null;
  readonly deviceScaleFactor?: number;
  readonly media?: WebMedia;
  readonly userAgent?: string;
  readonly locale?: string;
  readonly timezoneId?: string;
}

export interface CdpPageOptions extends PageEmulation {
  readonly connection: Connection;
  readonly targetId: string;
  readonly browserContextId?: string;
  /** The page's session when the caller attached it already. */
  readonly sessionId?: string;
  /** Keys and buttons shared across the attempt's tabs. */
  readonly held?: HeldInput;
  /** Scripts every new document runs before its own, after the reader's, in order. */
  readonly initScripts?: readonly string[];
  /** Run the init scripts in the page's current document too: a tab just created for the attempt, still on its blank document. */
  readonly runInitScriptsNow?: boolean;
  /** Each native dialog the page opens; without it a dialog is dismissed. */
  readonly onDialog?: (dialog: CdpDialog) => void;
  /** A hook on every session of the page, the page's own included, run before its target starts (`onChildSession`). */
  readonly onSession?: ChildSessionHook;
}

export interface NavigateOptions {
  readonly waitUntil?: WaitUntil;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  /** The URL of the document request a test route aborted during this navigation, if one did. */
  readonly checkRouteAbort?: () => string | undefined;
  /** Report a server that nothing answers at as `APP_UNREACHABLE`, as opening the app does. */
  readonly appUnreachable?: boolean;
  readonly settleScripts?: boolean;
  readonly referrer?: string;
}

/** A navigation the browser refused: its network error text, `net::ERR_...`. */
class NavigationError extends Error {
  constructor(readonly errorText: string, readonly url: string) {
    super(`${errorText} at ${url}`);
    this.name = 'NavigationError';
  }
}

/** What a page function threw, as the protocol reports it. */
function thrown(details: Protocol.Runtime.ExceptionDetails): string {
  return details.exception?.description ?? details.text;
}

/** One argument of a protocol call: JSON data, or an unserializable number. */
function argument(value: unknown): Protocol.Runtime.CallArgument {
  if (value === undefined) return {};
  if (typeof value === 'number' && !Number.isFinite(value)) return { unserializableValue: String(value) };
  if (typeof value === 'bigint') return { unserializableValue: `${value}n` };
  return { value };
}

type FontFamilies = Protocol.Page.SetFontFamiliesRequest;

/**
 * The font families a desktop browser of each platform renders generic
 * families with. A headless build sets none of its own (on macOS it falls
 * back to Times New Roman, which lays text out a pixel shorter than Times),
 * so a headless page sets them as Playwright does, to lay out as a headed
 * one and as the other web engines do.
 */
const PLATFORM_FONTS: Readonly<Record<'linux' | 'mac' | 'win', FontFamilies>> = {
  linux: { fontFamilies: { standard: 'Times New Roman', fixed: 'Monospace', serif: 'Times New Roman', sansSerif: 'Arial', cursive: 'Comic Sans MS', fantasy: 'Impact' } },
  mac: {
    fontFamilies: { standard: 'Times', fixed: 'Courier', serif: 'Times', sansSerif: 'Helvetica', cursive: 'Apple Chancery', fantasy: 'Papyrus' },
    forScripts: [
      { script: 'jpan', fontFamilies: { standard: 'Hiragino Kaku Gothic ProN', fixed: 'Osaka-Mono', serif: 'Hiragino Mincho ProN', sansSerif: 'Hiragino Kaku Gothic ProN' } },
      { script: 'hang', fontFamilies: { standard: 'Apple SD Gothic Neo', serif: 'AppleMyungjo', sansSerif: 'Apple SD Gothic Neo' } },
      { script: 'hans', fontFamilies: { standard: ',PingFang SC,STHeiti', serif: 'Songti SC', sansSerif: ',PingFang SC,STHeiti', cursive: 'Kaiti SC' } },
      { script: 'hant', fontFamilies: { standard: ',PingFang TC,Heiti TC', serif: 'Songti TC', sansSerif: ',PingFang TC,Heiti TC', cursive: 'Kaiti TC' } },
    ],
  },
  win: {
    fontFamilies: { standard: 'Times New Roman', fixed: 'Consolas', serif: 'Times New Roman', sansSerif: 'Arial', cursive: 'Comic Sans MS', fantasy: 'Impact' },
    forScripts: [
      { script: 'cyrl', fontFamilies: { standard: 'Times New Roman', fixed: 'Courier New', serif: 'Times New Roman', sansSerif: 'Arial' } },
      { script: 'arab', fontFamilies: { fixed: 'Courier New', sansSerif: 'Segoe UI' } },
      { script: 'grek', fontFamilies: { standard: 'Times New Roman', fixed: 'Courier New', serif: 'Times New Roman', sansSerif: 'Arial' } },
      { script: 'jpan', fontFamilies: { standard: ',Meiryo,Yu Gothic', fixed: 'MS Gothic', serif: ',Yu Mincho,MS PMincho', sansSerif: ',Meiryo,Yu Gothic' } },
      { script: 'hang', fontFamilies: { standard: 'Malgun Gothic', fixed: 'Gulimche', serif: 'Batang', sansSerif: 'Malgun Gothic', cursive: 'Gungsuh' } },
      { script: 'hans', fontFamilies: { standard: 'Microsoft YaHei', fixed: 'NSimsun', serif: 'Simsun', sansSerif: 'Microsoft YaHei', cursive: 'KaiTi' } },
      { script: 'hant', fontFamilies: { standard: 'Microsoft JhengHei', fixed: 'MingLiU', serif: 'PMingLiU', sansSerif: 'Microsoft JhengHei', cursive: 'DFKai-SB' } },
    ],
  },
};

const headlessFonts = new WeakMap<Connection, Promise<FontFamilies | undefined>>();

/** The fonts a page of a headless browser sets, by the platform its user agent names; undefined for a headed browser, which has its own. */
function fontsFor(connection: Connection): Promise<FontFamilies | undefined> {
  let fonts = headlessFonts.get(connection);
  if (fonts === undefined) {
    fonts = connection.root.send('Browser.getVersion').then(({ userAgent }) => {
      if (!userAgent.includes('HeadlessChrome')) return undefined;
      return PLATFORM_FONTS[userAgent.includes('Windows') ? 'win' : userAgent.includes('Macintosh') ? 'mac' : 'linux'];
    }, () => undefined);
    headlessFonts.set(connection, fonts);
  }
  return fonts;
}

let objectGroups = 0;

/** A DevTools object group of one call's own: releasing it frees that call's handles and never another's. */
export function newObjectGroup(): string {
  objectGroups += 1;
  return `${WORLD_NAME}${objectGroups}`;
}

/** The clock's install, skipped in a document an earlier clock script already installed it in. */
const CLOCK_INSTALL = `if (!('__pwClock' in globalThis)) ${CLOCK_INIT_SCRIPT}`;

/** The source of a clock script a new document runs: the clock, installed once per document, then each call, each in its own try. */
export function clockScript(calls: readonly ClockCall[]): string {
  const replay = calls.map((call) => {
    const invoke = call.method === 'resume' ? 'resume()' : `${call.method}(${JSON.stringify(call.ms)})`;
    return `try { globalThis.__pwClock.controller.${invoke}; } catch {}`;
  });
  return [CLOCK_INSTALL, ...replay].join('\n');
}

export class CdpPage {
  readonly connection: Connection;
  readonly targetId: string;
  readonly browserContextId: string | undefined;
  readonly session: Session;
  readonly keyboard: Keyboard;
  readonly mouse: Mouse;
  readonly held: HeldInput;
  private mainFrameId: string;
  private readonly frameStates = new Map<string, FrameState>();
  private readonly sessions = new Map<string, { readonly session: Session; readonly info: ChildSessionInfo; readonly offs: (() => void)[] }>();
  private readonly hooks = new Set<ChildSessionHook>();
  private readonly listeners = new Set<() => void>();
  private readonly closeHandlers = new Set<() => void>();
  private readonly crashHandlers = new Set<() => void>();
  private readonly chooserHandlers = new Set<(chooser: FileChooser) => void>();
  private readonly initScripts: string[];
  private readonly runInitScriptsNow: boolean;
  private emulation: PageEmulation;
  private readonly onDialog: ((dialog: CdpDialog) => void) | undefined;
  /** Dialogs open now, by the session that opened them, oldest first. */
  private readonly openDialogs: { readonly session: Session; open: boolean }[] = [];
  private closed = false;
  private crashedFlag = false;
  private documents = 0;
  private withinDocument = 0;
  /**
   * Requests in flight, by request id alone (an out-of-process iframe's
   * document request starts on its parent's session and ends on its own),
   * with the session that reported it and the frame and document loader it
   * belongs to, for `networkidle`.
   */
  private readonly inflight = new Map<string, InflightRequest>();
  /** Document requests in flight, by session and request id, with the frame each loads. */
  private readonly documentRequests = new Map<string, string>();
  private networkQuietSince = Date.now();
  private scriptLoader: string | undefined;
  private readonly rootOffs: (() => void)[] = [];
  /** Out-of-process iframe sessions whose setup or hooks failed: what they show was not set up as the page's own is. */
  private readonly failedSessions = new WeakSet<Session>();
  private frameChangeCount = 0;

  private constructor(options: CdpPageOptions, session: Session) {
    this.connection = options.connection;
    this.targetId = options.targetId;
    this.browserContextId = options.browserContextId;
    this.session = session;
    this.held = options.held ?? new HeldInput();
    this.keyboard = new Keyboard(session, this.held);
    this.mouse = new Mouse(session, this.keyboard, this.held);
    this.mainFrameId = options.targetId;
    this.initScripts = [...(options.initScripts ?? [])];
    this.runInitScriptsNow = options.runInitScriptsNow === true;
    this.emulation = {
      ...(options.viewport === undefined ? {} : { viewport: options.viewport }),
      ...(options.deviceScaleFactor === undefined ? {} : { deviceScaleFactor: options.deviceScaleFactor }),
      ...(options.media === undefined ? {} : { media: options.media }),
      ...(options.userAgent === undefined ? {} : { userAgent: options.userAgent }),
      ...(options.locale === undefined ? {} : { locale: options.locale }),
      ...(options.timezoneId === undefined ? {} : { timezoneId: options.timezoneId }),
    };
    this.onDialog = options.onDialog;
    if (options.onSession !== undefined) this.hooks.add(options.onSession);
  }

  /**
   * Attaches to a page target (unless `sessionId` says it is attached) and
   * sets up its session: the reader's and the caller's document scripts,
   * emulation, frame and context tracking, and auto-attach to
   * out-of-process iframes, each held until it is set up the same way.
   */
  static async attach(options: CdpPageOptions): Promise<CdpPage> {
    const { connection } = options;
    const sessionId = options.sessionId ?? (await connection.root.send('Target.attachToTarget', { targetId: options.targetId, flatten: true })).sessionId;
    const page = new CdpPage(options, connection.session(sessionId));
    page.watchRoot();
    try {
      await page.setUpSession(page.session, { targetId: options.targetId, type: 'page', url: '' }, true);
    } catch (cause) {
      page.markClosed();
      throw cause;
    }
    return page;
  }

  // --- state ---

  /** Whether the tab closed, its session detached, or the browser went away. */
  isClosed(): boolean {
    return this.closed;
  }

  /** Whether the renderer crashed since the last document committed. */
  isCrashed(): boolean {
    return this.crashedFlag;
  }

  /** Runs `handler` once the tab closes; returns the unsubscribe. */
  onClose(handler: () => void): () => void {
    if (this.closed) handler();
    else this.closeHandlers.add(handler);
    return () => void this.closeHandlers.delete(handler);
  }

  /** Runs `handler` each time the page's renderer crashes; returns the unsubscribe. */
  onCrash(handler: () => void): () => void {
    this.crashHandlers.add(handler);
    return () => void this.crashHandlers.delete(handler);
  }

  /**
   * Runs `hook` on every session of the page: now, on the page's own and
   * every out-of-process iframe's already attached, and on each one that
   * attaches from here on, before its target runs. Returns the unsubscribe.
   */
  onChildSession(hook: ChildSessionHook): () => void {
    this.hooks.add(hook);
    for (const { session, info } of this.sessions.values()) void Promise.resolve().then(() => hook(session, info)).catch(() => undefined);
    return () => void this.hooks.delete(hook);
  }

  /** Every session of the page, the page's own first. */
  allSessions(): Session[] {
    return [...this.sessions.values()].filter(({ info }) => info.type === 'page' || info.type === 'iframe').map(({ session }) => session);
  }

  /** How many documents the main frame committed: a read of one document is stale once it moves on. */
  get generation(): number {
    return this.documents;
  }

  /** How many times a frame attached, went away, moved to another session, failed its setup, or loaded another document: a capture that saw this change is withheld. */
  get frameChanges(): number {
    return this.frameChangeCount;
  }

  /** How many times the main frame moved within its document (a fragment, `pushState`). */
  get sameDocumentNavigations(): number {
    return this.withinDocument;
  }

  /** Whether a JavaScript dialog is open and blocks the page. */
  hasOpenDialog(): boolean {
    return this.openDialogs.some((dialog) => dialog.open);
  }

  /** The main frame's id. */
  get mainFrame(): string {
    return this.mainFrameId;
  }

  /** A frame by id; undefined once it is gone. */
  frame(frameId: string): CdpFrame | undefined {
    return this.frameStates.get(frameId);
  }

  /** Every frame of the page, the main frame first and each parent before its children. */
  frames(): CdpFrame[] {
    const out: CdpFrame[] = [];
    const visit = (frameId: string): void => {
      const frame = this.frameStates.get(frameId);
      if (frame === undefined) return;
      out.push(frame);
      for (const child of this.frameStates.values()) if (child.parentId === frameId) visit(child.frameId);
    };
    visit(this.mainFrameId);
    return out;
  }

  /**
   * Whether the session a frame answers on failed its setup (its document
   * scripts, emulation, or a session hook such as the network's): nothing
   * the engine promises about the page holds in that frame.
   */
  setupFailed(frameId: string): boolean {
    const frame = this.frameStates.get(frameId);
    return frame !== undefined && this.failedSessions.has(frame.session);
  }

  /** The frames directly inside `frameId`. */
  childFrames(frameId: string): CdpFrame[] {
    return [...this.frameStates.values()].filter((frame) => frame.parentId === frameId);
  }

  /** The main frame's URL, as the browser last reported it. */
  url(): string {
    return this.frameStates.get(this.mainFrameId)?.url ?? '';
  }

  /** The document's title, or empty while the page answers none: a navigation race is read again, a page that hangs reads as untitled after a second. */
  async title(): Promise<string> {
    for (let tries = 0; tries < 3; tries += 1) {
      try {
        const read = this.evaluateIsolated<string>(this.mainFrameId, 'document.title');
        const timer = new Promise<string>((resolve) => setTimeout(() => resolve(''), TITLE_TIMEOUT_MS).unref());
        const title = await Promise.race([read, timer]);
        read.catch(() => undefined);
        return typeof title === 'string' ? title : '';
      } catch (cause) {
        if (this.closed || !isNavigationRaceError(cause)) throw cause;
      }
    }
    return '';
  }

  // --- worlds and calls ---

  /** The frame `frameId` names, or a stale failure once it is gone. */
  private live(frameId: string): FrameState {
    if (this.closed) throw invalidState('the tab closed');
    const frame = this.frameStates.get(frameId);
    if (frame === undefined) throw stale(`frame ${frameId} is no longer in the page`);
    return frame;
  }

  /** Resolves once `ready` answers a value, re-checked on every change the page sees; rejects at `timeoutMs` or once the tab closes. */
  private waitFor<T>(ready: () => T | undefined, timeoutMs: number, what: string, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (): void => {
        this.listeners.delete(check);
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
      };
      const check = (): void => {
        try {
          if (this.closed) throw invalidState(`the tab closed while it waited for ${what}`);
          const value = ready();
          if (value === undefined) return;
          done();
          resolve(value);
        } catch (cause) {
          done();
          reject(cause);
        }
      };
      const aborted = (): void => {
        done();
        reject(callAborted(signal!, what));
      };
      if (signal?.aborted) {
        reject(callAborted(signal, what));
        return;
      }
      signal?.addEventListener('abort', aborted, { once: true });
      timer = setTimeout(() => {
        done();
        reject(new EngineError('OPERATION_TIMEOUT', `${what} timed out after ${timeoutMs}ms`, { retryable: false }));
      }, Math.max(1, Math.min(timeoutMs, 2 ** 31 - 1)));
      this.listeners.add(check);
      check();
    });
  }

  /** Re-checks every wait on the page. */
  private changed(): void {
    for (const listener of Array.from(this.listeners)) listener();
  }

  /** The page's own world in a frame, waiting a moment for one a navigation is about to make. */
  async mainWorld(frameId: string): Promise<number> {
    const frame = this.live(frameId);
    if (frame.mainWorldId !== undefined) return frame.mainWorldId;
    return this.waitFor(() => {
      const now = this.frameStates.get(frameId);
      if (now === undefined) throw stale(`frame ${frameId} is no longer in the page`);
      return now.mainWorldId;
    }, CONTEXT_WAIT_MS, `frame ${frameId}'s document`);
  }

  /** The engine's isolated world in a frame, made once per document. */
  ensureIsolatedWorld(frameId: string): Promise<number> {
    const frame = this.live(frameId);
    if (frame.isolatedWorldId !== undefined) return Promise.resolve(frame.isolatedWorldId);
    if (frame.isolated === undefined) {
      const made = frame.session
        .send('Page.createIsolatedWorld', { frameId, worldName: WORLD_NAME, grantUniveralAccess: true })
        .then(({ executionContextId }) => {
          const now = this.frameStates.get(frameId);
          if (now !== undefined && now.isolated === made) now.isolatedWorldId = executionContextId;
          return executionContextId;
        });
      frame.isolated = made;
      made.catch(() => {
        if (frame.isolated === made) frame.isolated = undefined;
      });
    }
    return frame.isolated;
  }

  /**
   * Runs `fn` (a function, its source, or an expression when it takes no
   * arguments) in a context, answering its JSON result. `userGesture` runs it
   * as a person's input would, so the page may open a popup from it.
   */
  private async evaluateIn<T>(frame: FrameState, contextId: number, fn: string | ((...args: never[]) => unknown), args: readonly unknown[], userGesture = false): Promise<T> {
    const source = typeof fn === 'string' ? fn : fn.toString();
    const gesture = userGesture ? { userGesture } : {};
    const answer = typeof fn === 'string' && args.length === 0
      ? await frame.session.send('Runtime.evaluate', { expression: source, contextId, returnByValue: true, awaitPromise: true, ...gesture })
      : await frame.session.send('Runtime.callFunctionOn', { functionDeclaration: source, executionContextId: contextId, arguments: args.map(argument), returnByValue: true, awaitPromise: true, ...gesture });
    if (answer.exceptionDetails !== undefined) throw new PageScriptError(thrown(answer.exceptionDetails));
    return answer.result.value as T;
  }

  /**
   * Runs `fn` in the page's own world of a frame, where the app's globals and
   * the reader's records are. `userGesture` runs it as a person's input would
   * (as Playwright evaluates a test's function), so a `window.open` in it
   * opens; the engine's own calls never pass it, since activation changes
   * what the page may do next.
   */
  async evaluateMainWorld<T>(frameId: string, fn: string | ((...args: never[]) => unknown), args: readonly unknown[] = [], userGesture = false): Promise<T> {
    const frame = this.live(frameId);
    return this.evaluateIn<T>(frame, await this.mainWorld(frameId), fn, args, userGesture);
  }

  /** Runs `fn` in the engine's isolated world of a frame, apart from the app's globals. */
  async evaluateIsolated<T>(frameId: string, fn: string | ((...args: never[]) => unknown), args: readonly unknown[] = []): Promise<T> {
    const frame = this.live(frameId);
    return this.evaluateIn<T>(frame, await this.ensureIsolatedWorld(frameId), fn, args);
  }

  /**
   * Keeps a constant engine function as a handle in a context until the
   * context goes. Only engine sources belong here, never call data. A
   * failed install leaves the next call free to try again.
   */
  private installed(frame: FrameState, contextId: number, source: string): Promise<string> {
    const cached = frame.functions.get(source);
    if (cached !== undefined && cached.contextId === contextId) return cached.handle;
    const handle = frame.session.send('Runtime.evaluate', { expression: `(${source})`, contextId }).then(({ result, exceptionDetails }) => {
      if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
      if (result.objectId === undefined) throw new PageScriptError('the page could not install the engine function');
      return result.objectId;
    });
    frame.functions.set(source, { contextId, handle });
    handle.catch(() => {
      if (frame.functions.get(source)?.handle === handle) frame.functions.delete(source);
    });
    return handle;
  }

  /**
   * Runs one of `NodeOps` on the node `objectId` names, in the page's own
   * world of its frame, where the reader's records of closed shadow roots
   * and modal dialogs are.
   */
  async callNodeOp<K extends keyof NodeOps>(frameId: string, objectId: string, op: K, args: Parameters<NodeOps[K]>): Promise<Awaited<ReturnType<NodeOps[K]>>> {
    return this.runNodeOp(frameId, { objectId }, op, args);
  }

  /** Dereferences a reader id in the same call as the operation, without a remote object handle. */
  callRegistryOp<K extends keyof NodeOps>(frameId: string, registryId: string, op: K, args: Parameters<NodeOps[K]>): Promise<Awaited<ReturnType<NodeOps[K]>>> {
    return this.runNodeOp(frameId, { value: registryId }, op, args);
  }

  /** Chromium requires activation to move focus into a sandboxed child document. */
  private async runNodeOp<K extends keyof NodeOps>(frameId: string, node: Protocol.Runtime.CallArgument, op: K, args: Parameters<NodeOps[K]>): Promise<Awaited<ReturnType<NodeOps[K]>>> {
    const frame = this.live(frameId);
    const contextId = await this.mainWorld(frameId);
    const { result, exceptionDetails } = await frame.session.send('Runtime.callFunctionOn', {
      objectId: await this.installed(frame, contextId, NODE_OP_SOURCE),
      functionDeclaration: node.objectId === undefined ? CALL_REGISTRY_OP : CALL_SELF,
      arguments: [node, { value: op }, { value: args }],
      userGesture: frameId !== this.mainFrameId && (op === 'fillValue' || op === 'focus' || op === 'selectOption'),
      returnByValue: true,
      awaitPromise: true,
    });
    if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
    return result.value as Awaited<ReturnType<NodeOps[K]>>;
  }

  /** Runs one of `NodeOps` that answers an element, and keeps that element as a handle in `objectGroup`; null when it answered none. */
  async callNodeOpForObject(frameId: string, objectId: string, op: 'followLabel' | 'activeUnder', objectGroup: string): Promise<string | null> {
    const frame = this.live(frameId);
    const contextId = await this.mainWorld(frameId);
    const { result, exceptionDetails } = await frame.session.send('Runtime.callFunctionOn', {
      objectId: await this.installed(frame, contextId, NODE_OP_SOURCE),
      functionDeclaration: CALL_SELF,
      arguments: [{ objectId }, { value: op }, { value: [] }],
      objectGroup,
    });
    if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
    return result.objectId ?? null;
  }

  /**
   * Calls a constant engine function (`source`, kept as a handle in the
   * context) in the page's own world of a frame, or its isolated world, with
   * protocol arguments, and answers the raw remote object: by value, or as a
   * handle in `objectGroup`.
   */
  async callFunction(
    frameId: string,
    source: string,
    args: readonly Protocol.Runtime.CallArgument[],
    options: { readonly world?: 'main' | 'isolated'; readonly returnByValue?: boolean; readonly objectGroup?: string } = {},
  ): Promise<Protocol.Runtime.RemoteObject> {
    const frame = this.live(frameId);
    const contextId = options.world === 'isolated' ? await this.ensureIsolatedWorld(frameId) : await this.mainWorld(frameId);
    const { result, exceptionDetails } = await frame.session.send('Runtime.callFunctionOn', {
      objectId: await this.installed(frame, contextId, source),
      functionDeclaration: CALL_SELF,
      arguments: [...args],
      returnByValue: options.returnByValue ?? true,
      awaitPromise: true,
      ...(options.objectGroup === undefined ? {} : { objectGroup: options.objectGroup }),
    });
    if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
    return result;
  }

  /** Calls a page function with `objectId` as its `this`, answering its JSON result. */
  async callOn<T>(frameId: string, objectId: string, functionDeclaration: string, args: readonly unknown[] = []): Promise<T> {
    const frame = this.live(frameId);
    const { result, exceptionDetails } = await frame.session.send('Runtime.callFunctionOn', { objectId, functionDeclaration, arguments: args.map(argument), returnByValue: true, awaitPromise: true });
    if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
    return result.value as T;
  }

  /** The node `backendNodeId` names, as a handle in the page's own world of its frame. */
  async resolveBackendNode(frameId: string, backendNodeId: number, objectGroup?: string): Promise<string> {
    const frame = this.live(frameId);
    const executionContextId = await this.mainWorld(frameId);
    const { object } = await frame.session.send('DOM.resolveNode', { backendNodeId, executionContextId, ...(objectGroup === undefined ? {} : { objectGroup }) });
    if (object.objectId === undefined) throw stale(`node ${backendNodeId} is no longer in the page`);
    return object.objectId;
  }

  /** The element a read listed under `registryId`, as a handle in the page's own world of its frame; stale once the document dropped it. */
  async resolveRegistryId(frameId: string, registryId: string, objectGroup?: string): Promise<string> {
    const frame = this.live(frameId);
    const contextId = await this.mainWorld(frameId);
    const { result, exceptionDetails } = await frame.session.send('Runtime.evaluate', {
      expression: `(() => { const el = globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})]?.get(${JSON.stringify(registryId)})?.deref(); return el !== undefined && el.isConnected ? el : undefined; })()`,
      contextId,
      ...(objectGroup === undefined ? {} : { objectGroup }),
    });
    if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
    if (result.objectId === undefined) throw stale(`node ${registryId} is no longer in the page`);
    return result.objectId;
  }

  /** The backend id of the node a handle names. */
  async backendNodeOf(frameId: string, objectId: string): Promise<number> {
    const frame = this.live(frameId);
    return (await frame.session.send('DOM.describeNode', { objectId })).node.backendNodeId;
  }

  /** Releases one handle; never throws. */
  releaseObject(session: Session, objectId: string): void {
    void session.send('Runtime.releaseObject', { objectId }).catch(() => undefined);
  }

  /** Releases every handle of an object group in a frame's session; never throws. */
  releaseGroup(frameId: string, objectGroup: string): void {
    const session = this.frameStates.get(frameId)?.session;
    if (session !== undefined) void session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
  }

  /**
   * How far `point` of a frame's viewport (its origin by default) moves to
   * reach the page's: through the content box of each iframe between them,
   * and each one's own transform, measured now. With `point`, `hit` says
   * whether a click there reaches every iframe on the way: each shown and
   * uncovered. Undefined when a frame on the way is gone.
   */
  async frameOffset(frameId: string, point?: { readonly x: number; readonly y: number }): Promise<{ x: number; y: number; hit: boolean } | undefined> {
    const start = point ?? { x: 0, y: 0 };
    let at = start;
    let hit = true;
    for (let frame = this.frameStates.get(frameId); frame !== undefined && frame.parentId !== undefined; ) {
      const parent = this.frameStates.get(frame.parentId);
      if (parent === undefined) return undefined;
      const objectGroup = newObjectGroup();
      try {
        const { backendNodeId } = await parent.session.send('DOM.getFrameOwner', { frameId: frame.frameId });
        const owner = await this.resolveBackendNode(parent.frameId, backendNodeId, objectGroup);
        const box = await this.callOn<{ x: number; y: number; hit: boolean }>(parent.frameId, owner, FRAME_BOX, [at.x, at.y, point !== undefined]);
        hit &&= box.hit;
        at = { x: box.x, y: box.y };
      } catch (cause) {
        if (this.frameStates.get(frameId) === undefined || isNavigationRaceError(cause)) return undefined;
        throw cause;
      } finally {
        this.releaseGroup(parent.frameId, objectGroup);
      }
      frame = parent;
    }
    return { x: at.x - start.x, y: at.y - start.y, hit };
  }


  // --- navigation ---

  /** Waits for the main frame's current document to reach `waitUntil`, once a document other than `before` committed. */
  private async settle(before: string | undefined, waitUntil: WaitUntil, timeoutMs: number, signal: AbortSignal | undefined, what: string): Promise<void> {
    const event = waitUntil === 'domcontentloaded' ? 'DOMContentLoaded' : 'load';
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await this.waitFor(() => {
        if (this.crashedFlag) throw new EngineError('ENGINE_FAILURE', `${what}: the page crashed`, { retryable: false });
        const frame = this.frameStates.get(this.mainFrameId);
        if (frame === undefined) return undefined;
        if (before !== undefined && frame.loaderId === before) return undefined;
        if (waitUntil === 'commit') return true;
        if (!frame.lifecycle.has(event)) return undefined;
        if (waitUntil !== 'networkidle') return true;
        if (this.inflight.size > 0) return undefined;
        const quiet = Date.now() - this.networkQuietSince;
        if (quiet >= NETWORK_IDLE_MS) return true;
        if (idleTimer === undefined) {
          idleTimer = setTimeout(() => {
            idleTimer = undefined;
            this.changed();
          }, NETWORK_IDLE_MS - quiet + 1);
        }
        return undefined;
      }, timeoutMs, `${what} waiting for ${waitUntil}`, signal);
    } finally {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
    }
  }

  /** Waits for the main frame's current document to reach `waitUntil`, with no navigation of its own. */
  waitForLoadState(waitUntil: WaitUntil, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    return this.settle(undefined, waitUntil, timeoutMs, signal, 'load state');
  }

  /** The failure of a navigation the browser refused, classified for the caller. */
  private navigationFailure(errorText: string, url: string, options: NavigateOptions): Error {
    const aborted = options.checkRouteAbort?.();
    const failure = new NavigationError(errorText, url);
    if (aborted !== undefined) return new TestError('ACTION_FAILED', `navigation failed: a route aborted the request for ${aborted}: ${failure.message}`, { cause: failure });
    if (options.appUnreachable === true) {
      const reason = unreachableReason(failure);
      if (reason !== undefined) return new EngineError('APP_UNREACHABLE', reason, { retryable: false, cause: failure });
    }
    return failure;
  }

  /**
   * Navigates the main frame to `url` and waits for its new document to
   * reach `waitUntil` (default `load`). A move within the document (a
   * fragment) has no new document and resolves once it is made. A newer
   * navigation that replaces this one under the wait is waited for instead.
   */
  async navigate(url: string, options: NavigateOptions): Promise<void> {
    const deadline = Date.now() + options.timeoutMs;
    const frame = this.live(this.mainFrameId);
    const before = frame.loaderId;
    options.signal?.throwIfAborted();
    const sent = frame.session.send('Page.navigate', { url, frameId: this.mainFrameId, ...(options.referrer === undefined ? {} : { referrer: options.referrer }) });
    const answer = await this.raceWait(sent, Math.max(1, deadline - Date.now()), options.signal, 'navigation');
    // The browser hands a download to its download manager and aborts the navigation: the page stays where it was.
    if (answer.isDownload === true) throw new NavigationError('Download is starting', url);
    if (answer.errorText !== undefined && answer.errorText !== '') throw this.navigationFailure(answer.errorText, url, options);
    if (answer.loaderId === undefined) return;
    await this.settle(before, options.waitUntil ?? 'load', Math.max(1, deadline - Date.now()), options.signal, 'navigation');
    if (options.settleScripts && this.scriptLoader === answer.loaderId) {
      const allowance = Math.min(200, (deadline - Date.now()) / 2);
      if (allowance > 0) {
        await this.raceWait(this.evaluateIsolated(this.mainFrameId, settleScripts), allowance, options.signal, 'scripts').catch((cause: unknown) => {
          if (!isNavigationRaceError(cause) && !(cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT')) throw cause;
        });
      }
    }
  }

  /** Reloads the main frame's document and waits for the new one to reach `waitUntil`. */
  async reload(options: Omit<NavigateOptions, 'checkRouteAbort' | 'appUnreachable' | 'referrer'>): Promise<void> {
    const deadline = Date.now() + options.timeoutMs;
    const before = this.live(this.mainFrameId).loaderId;
    options.signal?.throwIfAborted();
    await this.raceWait(this.session.send('Page.reload', {}), Math.max(1, deadline - Date.now()), options.signal, 'reload');
    await this.settle(before, options.waitUntil ?? 'load', Math.max(1, deadline - Date.now()), options.signal, 'reload');
    this.throwIfErrorPage();
  }

  /** Fails a navigation that ended on the browser's own error page (`chrome-error://`), as one the browser refused up front does. */
  private throwIfErrorPage(): void {
    const frame = this.frameStates.get(this.mainFrameId);
    if (frame?.unreachableUrl === undefined) return;
    throw new NavigationError(frame.loadError ?? 'net::ERR_FAILED', frame.unreachableUrl);
  }

  /** Goes one entry back in the tab's history; `NOT_ACTIONABLE` when there is none. */
  back(options: Omit<NavigateOptions, 'checkRouteAbort' | 'appUnreachable' | 'referrer'>): Promise<void> {
    return this.traverse(-1, options);
  }

  /** Goes one entry forward in the tab's history; `NOT_ACTIONABLE` when there is none. */
  forward(options: Omit<NavigateOptions, 'checkRouteAbort' | 'appUnreachable' | 'referrer'>): Promise<void> {
    return this.traverse(1, options);
  }

  private async traverse(delta: -1 | 1, options: Omit<NavigateOptions, 'checkRouteAbort' | 'appUnreachable' | 'referrer'>): Promise<void> {
    const direction = delta < 0 ? 'back' : 'forward';
    const deadline = Date.now() + options.timeoutMs;
    const { currentIndex, entries } = await this.raceWait(this.session.send('Page.getNavigationHistory'), Math.max(1, deadline - Date.now()), options.signal, 'navigation');
    const entry = entries[currentIndex + delta];
    if (entry === undefined) throw new EngineError('NOT_ACTIONABLE', `the tab has no page to go ${direction} to`, { retryable: false });
    options.signal?.throwIfAborted();
    const before = this.live(this.mainFrameId).loaderId;
    const documents = this.documents;
    const within = this.withinDocument;
    await this.raceWait(this.session.send('Page.navigateToHistoryEntry', { entryId: entry.id }), Math.max(1, deadline - Date.now()), options.signal, 'navigation');
    // A move to an entry of the same document commits no document: the move itself is the navigation.
    await this.waitFor(() => (this.documents !== documents || this.withinDocument !== within ? true : undefined), Math.max(1, deadline - Date.now()), 'navigation', options.signal);
    if (this.documents === documents) return;
    await this.settle(before, options.waitUntil ?? 'load', Math.max(1, deadline - Date.now()), options.signal, 'navigation');
    this.throwIfErrorPage();
  }

  /** Bounds a protocol call by a timeout and a signal. */
  private raceWait<T>(work: Promise<T>, timeoutMs: number, signal: AbortSignal | undefined, what: string): Promise<T> {
    const aborting = signal === undefined ? work : raceAbort(work, signal, what);
    return withTimeout(aborting, timeoutMs, () => new EngineError('OPERATION_TIMEOUT', `${what} timed out after ${timeoutMs}ms`, { retryable: false }));
  }

  // --- document scripts and clock ---

  /** Adds one script every new document of the page runs before its own, in every session; a document already loaded does not run it. */
  async addInitScript(source: string): Promise<void> {
    this.initScripts.push(source);
    await Promise.all(this.allSessions().map((session) => session.send('Page.addScriptToEvaluateOnNewDocument', { source }).catch(() => undefined)));
  }

  /**
   * Runs one clock call in every frame of the page, installing the clock
   * first where it is not yet, and adds it to the document scripts, so the
   * documents that come next replay it in order with the other scripts. A
   * frame that navigates under the call has no clock to move; a page timer
   * the call runs that throws fails it.
   */
  async applyClock(call: ClockCall): Promise<void> {
    await this.addInitScript(clockScript([call]));
    const failures: unknown[] = [];
    await Promise.all(this.frames().map(async ({ frameId }) => {
      try {
        await this.evaluateMainWorld(frameId, clockControl, [call]);
      } catch (cause) {
        if (this.frameStates.get(frameId) === undefined || isNavigationRaceError(cause) || (cause instanceof EngineError && cause.code === 'NODE_STALE')) return;
        failures.push(cause);
      }
    }));
    if (failures.length > 0) throw failures[0];
  }

  /** The latest time a page clock reads across the frames, or undefined before any has one. */
  async clockNow(): Promise<number | undefined> {
    // oxlint-disable-next-line no-underscore-dangle -- Playwright's name for its page clock, which the clock keeps
    const read = 'globalThis.__pwClock?.controller.now()';
    const times = await Promise.all(this.frames().map(({ frameId }) => this.evaluateMainWorld<number | undefined>(frameId, read).catch(() => undefined)));
    const known = times.filter((time) => typeof time === 'number');
    return known.length === 0 ? undefined : Math.max(...known);
  }

  // --- emulation ---

  /** The emulation commands for one session; `main` includes the viewport, which belongs to the page alone. */
  private emulationCommands(session: Session, main: boolean, only?: keyof PageEmulation): Promise<unknown>[] {
    const { viewport, deviceScaleFactor, media, userAgent, locale, timezoneId } = this.emulation;
    const sends: Promise<unknown>[] = [];
    const wants = (key: keyof PageEmulation): boolean => only === undefined || only === key || (only === 'viewport' && key === 'deviceScaleFactor');
    if (main && wants('viewport') && viewport !== undefined) {
      sends.push(viewport === null
        ? session.send('Emulation.clearDeviceMetricsOverride')
        : session.send('Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: deviceScaleFactor ?? 1, mobile: false, screenWidth: viewport.width, screenHeight: viewport.height }));
    }
    if (wants('media') && media !== undefined) {
      const features: Protocol.Emulation.MediaFeature[] = [];
      if (media.colorScheme !== undefined) features.push({ name: 'prefers-color-scheme', value: media.colorScheme === 'no-preference' ? '' : media.colorScheme });
      if (media.reducedMotion !== undefined) features.push({ name: 'prefers-reduced-motion', value: media.reducedMotion === 'no-preference' ? '' : media.reducedMotion });
      sends.push(session.send('Emulation.setEmulatedMedia', { features }));
    }
    if ((wants('userAgent') || wants('locale')) && (userAgent !== undefined || locale !== undefined)) {
      // The override always names a user agent: a locale alone keeps the browser's own.
      const agent = userAgent === undefined ? this.connection.root.send('Browser.getVersion').then((version) => version.userAgent) : Promise.resolve(userAgent);
      sends.push(agent.then((value) => session.send('Emulation.setUserAgentOverride', { userAgent: value, ...(locale === undefined ? {} : { acceptLanguage: locale }) })));
    }
    if (wants('locale') && locale !== undefined) sends.push(session.send('Emulation.setLocaleOverride', { locale }));
    if (wants('timezoneId') && timezoneId !== undefined) sends.push(session.send('Emulation.setTimezoneOverride', { timezoneId }));
    return sends;
  }

  /** Applies one emulation setting on every session of the page and keeps it for the ones that attach later. */
  private async emulate(change: PageEmulation, key: keyof PageEmulation): Promise<void> {
    this.emulation = { ...this.emulation, ...change };
    await Promise.all(this.allSessions().flatMap((session) => this.emulationCommands(session, session === this.session, key)));
  }

  /** Sizes the viewport in CSS pixels, at `deviceScaleFactor` device pixels each (default 1); null clears the override. */
  setViewport(size: { readonly width: number; readonly height: number } | null, deviceScaleFactor?: number): Promise<void> {
    return this.emulate({ viewport: size, ...(deviceScaleFactor === undefined ? {} : { deviceScaleFactor }) }, 'viewport');
  }

  /** Emulates `prefers-color-scheme` and `prefers-reduced-motion`. */
  emulateMedia(media: WebMedia): Promise<void> {
    return this.emulate({ media: { ...this.emulation.media, ...media } }, 'media');
  }

  /** Reports `userAgent` in `navigator.userAgent` and the request header. */
  setUserAgent(userAgent: string): Promise<void> {
    return this.emulate({ userAgent }, 'userAgent');
  }

  /** Emulates a locale: `navigator.language`, `Intl`, and `Accept-Language`. */
  setLocale(locale: string): Promise<void> {
    return this.emulate({ locale }, 'locale');
  }

  /** Emulates a time zone by its IANA id. */
  setTimezone(timezoneId: string): Promise<void> {
    return this.emulate({ timezoneId }, 'timezoneId');
  }

  /** Shows the tab in its window. */
  async bringToFront(): Promise<void> {
    await this.session.send('Page.bringToFront');
  }

  /** The viewport's size in CSS pixels, read in the page. */
  async viewportSize(): Promise<{ width: number; height: number }> {
    return this.evaluateIsolated(this.mainFrameId, '({ width: innerWidth, height: innerHeight })');
  }

  // --- file choosers ---

  /**
   * Runs `trigger` and answers the file chooser it opened, held back from
   * the screen. Fails `NOT_ACTIONABLE` when none opens by `timeoutMs`.
   */
  async waitForFileChooser(trigger: () => Promise<void>, timeoutMs: number, signal?: AbortSignal): Promise<FileChooser> {
    let opened: ((chooser: FileChooser) => void) | undefined;
    const chooser = new Promise<FileChooser>((resolve) => {
      opened = resolve;
    });
    const handler = (found: FileChooser): void => opened?.(found);
    this.chooserHandlers.add(handler);
    try {
      await trigger();
      return await this.raceWait(chooser, Math.max(1, timeoutMs), signal, 'file chooser').catch((cause: unknown) => {
        if (cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT') {
          throw new EngineError('NOT_ACTIONABLE', 'upload clicked the control but it opened no file chooser', { retryable: false, cause });
        }
        throw cause;
      });
    } finally {
      this.chooserHandlers.delete(handler);
    }
  }

  // --- lifetime ---

  /** Closes the tab; resolves once the browser took the request. */
  async close(): Promise<void> {
    if (this.closed) return;
    await this.connection.root.send('Target.closeTarget', { targetId: this.targetId }).catch((cause: unknown) => {
      if (!this.closed && !this.connection.isClosed()) throw cause;
    });
  }

  /** Listens on the browser session for the page's session going away. */
  private watchRoot(): void {
    const root = this.connection.root;
    this.rootOffs.push(
      root.on('Target.detachedFromTarget', ({ sessionId }) => {
        if (sessionId === this.session.sessionId) this.markClosed();
      }),
      root.on('Target.targetDestroyed', ({ targetId }) => {
        if (targetId === this.targetId) this.markClosed();
      }),
      root.on('Target.targetCrashed', ({ targetId }) => {
        if (targetId === this.targetId) this.markCrashed();
      }),
      this.connection.onClose(() => this.markClosed()),
    );
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.keyboard.reset();
    this.mouse.reset();
    for (const off of this.rootOffs) off();
    for (const { offs } of this.sessions.values()) for (const off of offs) off();
    this.changed();
    for (const handler of Array.from(this.closeHandlers)) {
      try {
        handler();
      } catch {
        // A listener that throws must not keep the others from learning the tab closed.
      }
    }
    this.closeHandlers.clear();
  }

  private markCrashed(): void {
    if (this.crashedFlag) return;
    this.crashedFlag = true;
    this.keyboard.reset();
    this.mouse.reset();
    for (const frame of this.frameStates.values()) this.dropContexts(frame);
    this.changed();
    for (const handler of Array.from(this.crashHandlers)) {
      try {
        handler();
      } catch {
        // As for close: every listener hears of the crash.
      }
    }
  }

  // --- sessions and frames ---

  /**
   * Sets up one session: listeners first, then every command in one batch
   * (a session runs them in order), then lets a held target run. The hooks
   * of `onChildSession` run before it does.
   */
  private async setUpSession(session: Session, info: ChildSessionInfo, main: boolean): Promise<void> {
    const offs = this.listen(session);
    this.sessions.set(session.sessionId, { session, info, offs });
    const fonts = await fontsFor(this.connection);
    const readerScripts = READER_INIT_SCRIPTS.map((source) => session.send('Page.addScriptToEvaluateOnNewDocument', { source, runImmediately: true }));
    const runImmediately = main && this.runInitScriptsNow;
    const userScripts = this.initScripts.map((source) => session.send('Page.addScriptToEvaluateOnNewDocument', { source, ...(runImmediately ? { runImmediately } : {}) }));
    const tree = session.send('Page.getFrameTree');
    const commands: Promise<unknown>[] = [
      session.send('Page.enable'),
      tree,
      session.send('Page.setLifecycleEventsEnabled', { enabled: true }),
      session.send('Runtime.enable'),
      session.send('Network.enable'),
      session.send('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => undefined),
      session.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }),
      ...(main ? [session.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined)] : []),
      ...(fonts === undefined ? [] : [session.send('Page.setFontFamilies', fonts).catch(() => undefined)]),
      ...this.emulationCommands(session, main),
      ...readerScripts,
      ...userScripts,
    ];
    const hooked = this.runHooks(session, info);
    // Sent behind the setup, never after its answers: a session runs commands in order, and Chrome holds a new window's renderer commands until its target runs.
    const running = session.send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
    try {
      // The hooks settle with the commands, so a hook that fails first is never a rejection nobody heard.
      const settled = await Promise.allSettled([...commands, hooked]);
      const failed = settled.find((result) => result.status === 'rejected');
      if (failed !== undefined) throw failed.reason;
      this.claimTree((await tree).frameTree, session);
    } finally {
      await running;
    }
  }

  /** Starts every child-session hook at once, so each sends its setup before the target runs; rejects with the first that fails. */
  private async runHooks(session: Session, info: ChildSessionInfo): Promise<void> {
    await Promise.all([...this.hooks].map(async (hook) => hook(session, info)));
  }

  /** Takes the frames a session's tree holds as that session's. */
  private claimTree(tree: Protocol.Page.FrameTree, session: Session): void {
    const visit = (node: Protocol.Page.FrameTree): void => {
      const { frame } = node;
      const current = this.upsertFrame(frame.id, frame.parentId, session);
      // A popup may have committed while the remaining setup commands were in flight.
      if (current.url === '') this.committed(frame, session, false);
      for (const child of node.childFrames ?? []) visit(child);
    };
    if (session === this.session) this.mainFrameId = tree.frame.id;
    visit(tree);
    this.changed();
  }

  private upsertFrame(frameId: string, parentId: string | undefined, session: Session): FrameState {
    let frame = this.frameStates.get(frameId);
    if (frame === undefined) {
      frame = { frameId, parentId, session, url: '', name: '', loaderId: '', unreachableUrl: undefined, loadError: undefined, lifecycle: new Set(), mainWorldId: undefined, isolatedWorldId: undefined, isolated: undefined, functions: new Map() };
      this.frameStates.set(frameId, frame);
      this.frameChangeCount += 1;
    } else {
      if (frame.session !== session) {
        this.frameChangeCount += 1;
        this.dropContexts(frame);
        frame.session = session;
      }
      if (parentId !== undefined) frame.parentId = parentId;
    }
    return frame;
  }

  /** The frame's contexts are gone: its next call waits for new ones. */
  private dropContexts(frame: FrameState): void {
    frame.mainWorldId = undefined;
    frame.isolatedWorldId = undefined;
    frame.isolated = undefined;
    frame.functions.clear();
  }

  /** A frame committed a document (or a session reported the one it shows). */
  private committed(frame: Protocol.Page.Frame, session: Session, navigated: boolean): void {
    const state = this.upsertFrame(frame.id, frame.parentId, session);
    const newDocument = state.loaderId !== frame.loaderId;
    state.url = frame.url + (frame.urlFragment ?? '');
    state.name = frame.name ?? '';
    state.unreachableUrl = frame.unreachableUrl;
    if (newDocument) {
      this.frameChangeCount += 1;
      state.loaderId = frame.loaderId;
      if (navigated) {
        state.lifecycle = new Set();
        state.isolatedWorldId = undefined;
        state.isolated = undefined;
      }
    }
    if (navigated && frame.id === this.mainFrameId && frame.parentId === undefined) {
      this.documents += 1;
      this.crashedFlag = false;
    }
    if (navigated) {
      // The old document's requests end with it; the new one's own (its document request included) still count.
      this.dropInflight((request) => request.frameId === frame.id && request.loaderId !== frame.loaderId);
      this.networkQuietSince = Date.now();
    }
  }

  /** Stops counting the requests `gone` names toward `networkidle`; the quiet starts over if none is left. */
  private dropInflight(gone: (request: InflightRequest) => boolean): void {
    if (this.inflight.size === 0) return;
    for (const [requestId, request] of this.inflight) if (gone(request)) this.inflight.delete(requestId);
    if (this.inflight.size === 0) this.networkQuietSince = Date.now();
  }

  /** Forgets a frame and every frame inside it. */
  private removeFrame(frameId: string): void {
    for (const child of Array.from(this.frameStates.values())) if (child.parentId === frameId) this.removeFrame(child.frameId);
    if (this.frameStates.delete(frameId)) this.frameChangeCount += 1;
    this.dropInflight((request) => request.frameId === frameId);
  }

  /** The frame state a context belongs to, by its session and id. */
  private frameOfContext(session: Session, contextId: number): FrameState | undefined {
    for (const frame of this.frameStates.values()) if (frame.session === session && (frame.mainWorldId === contextId || frame.isolatedWorldId === contextId)) return frame;
    return undefined;
  }

  /**
   * Counts a request toward `networkidle`, unless it never goes over the
   * network or stays open by design (an event stream), and notes a
   * document request, whose failure an error page reports.
   */
  private requestStarted(session: Session, event: Protocol.Network.RequestWillBeSentEvent): void {
    if (event.request.url.startsWith('data:') || event.frameId === undefined) return;
    const key = `${session.sessionId}:${event.requestId}`;
    if (event.type === 'Script' && event.frameId === this.mainFrameId) this.scriptLoader = event.loaderId;
    if (event.type === 'Document') {
      this.documentRequests.set(key, event.frameId);
      const frame = this.frameStates.get(event.frameId);
      if (frame !== undefined) frame.loadError = undefined;
    }
    if (event.type === 'EventSource' || event.type === 'WebSocket') return;
    if (this.inflight.size === 0) this.changed();
    this.inflight.set(event.requestId, { sessionId: session.sessionId, frameId: event.frameId, loaderId: event.loaderId });
  }

  private requestEnded(session: Session, requestId: string, errorText?: string): void {
    const key = `${session.sessionId}:${requestId}`;
    const documentFrame = this.documentRequests.get(key);
    if (documentFrame !== undefined) {
      this.documentRequests.delete(key);
      const frame = this.frameStates.get(documentFrame);
      if (frame !== undefined && errorText !== undefined) frame.loadError = errorText;
    }
    if (!this.inflight.delete(requestId)) return;
    if (this.inflight.size === 0) {
      this.networkQuietSince = Date.now();
      this.changed();
    }
  }

  /** Every event of one session the page keeps track of; answers the unsubscribes. */
  private listen(session: Session): (() => void)[] {
    const offs: (() => void)[] = [
      session.on('Page.frameAttached', ({ frameId, parentFrameId }) => {
        this.upsertFrame(frameId, parentFrameId, session);
        this.changed();
      }),
      session.on('Page.frameNavigated', ({ frame }) => {
        this.committed(frame, session, true);
        this.changed();
      }),
      session.on('Page.navigatedWithinDocument', ({ frameId, url }) => {
        const frame = this.frameStates.get(frameId);
        if (frame !== undefined) frame.url = url;
        if (frameId === this.mainFrameId) this.withinDocument += 1;
        this.changed();
      }),
      session.on('Page.frameDetached', ({ frameId, reason }) => {
        // A swapped frame moves to an out-of-process iframe's session, which claims it when it attaches.
        if (reason !== 'swap') this.removeFrame(frameId);
        this.changed();
      }),
      session.on('Page.lifecycleEvent', ({ frameId, loaderId, name }) => {
        const frame = this.frameStates.get(frameId);
        if (frame === undefined) return;
        if (name === 'init') {
          if (frame.loaderId !== loaderId) this.frameChangeCount += 1;
          frame.loaderId = loaderId;
          frame.lifecycle = new Set();
        } else if (frame.loaderId === loaderId || frame.loaderId === '') {
          frame.lifecycle.add(name);
        }
        this.changed();
      }),
      session.on('Page.frameStoppedLoading', ({ frameId }) => {
        // A document that loads no resources of its own (about:blank, an error page) reports no lifecycle; stopping says it has loaded.
        const frame = this.frameStates.get(frameId);
        if (frame === undefined) return;
        frame.lifecycle.add('DOMContentLoaded');
        frame.lifecycle.add('load');
        this.changed();
      }),
      session.on('Runtime.executionContextCreated', ({ context }) => {
        const aux = context.auxData as { frameId?: string; isDefault?: boolean } | undefined;
        if (aux?.frameId === undefined) return;
        const frame = this.frameStates.get(aux.frameId) ?? this.upsertFrame(aux.frameId, undefined, session);
        if (frame.session !== session) return;
        if (aux.isDefault === true) {
          // A new document can come without a commit (`document.write` on the initial `about:blank`): a capture under it is withheld.
          this.frameChangeCount += 1;
          frame.mainWorldId = context.id;
          frame.functions.clear();
        } else if (context.name === WORLD_NAME) {
          frame.isolatedWorldId = context.id;
        }
        this.changed();
      }),
      session.on('Runtime.executionContextDestroyed', ({ executionContextId }) => {
        const frame = this.frameOfContext(session, executionContextId);
        if (frame === undefined) return;
        if (frame.mainWorldId === executionContextId) {
          frame.mainWorldId = undefined;
          frame.functions.clear();
        }
        if (frame.isolatedWorldId === executionContextId) {
          frame.isolatedWorldId = undefined;
          frame.isolated = undefined;
        }
      }),
      session.on('Runtime.executionContextsCleared', () => {
        for (const frame of this.frameStates.values()) if (frame.session === session) this.dropContexts(frame);
      }),
      session.on('Network.requestWillBeSent', (event) => {
        // A redirect reuses the request id: the request is still the same one in flight.
        this.requestStarted(session, event);
      }),
      session.on('Network.loadingFinished', ({ requestId }) => this.requestEnded(session, requestId)),
      session.on('Network.loadingFailed', ({ requestId, errorText }) => this.requestEnded(session, requestId, errorText)),
      session.on('Page.javascriptDialogOpening', (event) => this.dialogOpened(session, event)),
      session.on('Page.javascriptDialogClosed', () => {
        // The browser closes a dialog on its own too, as when its document goes: the oldest of the session is the one.
        const record = this.openDialogs.find((dialog) => dialog.session === session && dialog.open);
        if (record !== undefined) this.dialogDone(record);
      }),
      session.on('Page.fileChooserOpened', ({ frameId, mode, backendNodeId }) => {
        const chooser: FileChooser = { session, frameId, mode, backendNodeId };
        for (const handler of Array.from(this.chooserHandlers)) handler(chooser);
      }),
      session.on('Target.attachedToTarget', (event) => void this.childAttached(event)),
      session.on('Target.detachedFromTarget', ({ sessionId }) => this.childDetached(sessionId)),
    ];
    if (session === this.session) {
      offs.push(session.on('Inspector.targetCrashed', () => this.markCrashed()), session.on('Inspector.detached', () => this.markClosed()));
    }
    return offs;
  }

  /** An out-of-process iframe or a worker attached, held until it is set up. */
  private async childAttached({ sessionId, targetInfo }: Protocol.Target.AttachedToTargetEvent): Promise<void> {
    const child = this.connection.session(sessionId);
    const info: ChildSessionInfo = { targetId: targetInfo.targetId, type: targetInfo.type, url: targetInfo.url };
    if (targetInfo.type !== 'iframe') {
      // A worker has no frames: the hooks see it, then it runs.
      this.sessions.set(sessionId, { session: child, info, offs: [] });
      // A worker has no frame to mark and nothing to report to: it runs whatever its hooks did.
      const hooked = this.runHooks(child, info).catch(() => undefined);
      await Promise.all([hooked, child.send('Runtime.runIfWaitingForDebugger').catch(() => undefined)]);
      return;
    }
    // The frame keeps its place in the tree while its document moves to the new session.
    const existing = this.frameStates.get(targetInfo.targetId);
    this.upsertFrame(targetInfo.targetId, existing?.parentId, child);
    // Nothing waits on an out-of-process iframe's setup to fail with it: the frame is marked instead, and a capture withholds what it shows.
    await this.setUpSession(child, info, false).catch(() => {
      this.failedSessions.add(child);
      this.frameChangeCount += 1;
      this.changed();
    });
  }

  /** A child session went away: the frames it still held go with it, unless a parent session claimed them back. */
  private childDetached(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (entry === undefined) return;
    this.sessions.delete(sessionId);
    for (const off of entry.offs) off();
    for (const frame of Array.from(this.frameStates.values())) if (frame.session === entry.session && this.frameStates.has(frame.frameId)) this.removeFrame(frame.frameId);
    this.dropInflight((request) => request.sessionId === sessionId);
    for (const key of Array.from(this.documentRequests.keys())) if (key.startsWith(`${sessionId}:`)) this.documentRequests.delete(key);
    this.changed();
  }

  /** A dialog closed, answered or not: it blocks the page no longer. */
  private dialogDone(record: { readonly session: Session; open: boolean }): void {
    if (!record.open) return;
    record.open = false;
    this.openDialogs.splice(this.openDialogs.indexOf(record), 1);
    this.changed();
  }

  /** Hands a dialog to the caller, or dismisses it when nobody listens. */
  private dialogOpened(session: Session, event: Protocol.Page.JavascriptDialogOpeningEvent): void {
    const record = { session, open: true };
    this.openDialogs.push(record);
    let handled = false;
    const answer = async (accept: boolean, promptText?: string): Promise<void> => {
      if (handled) throw new Error('the dialog was already accepted or dismissed');
      handled = true;
      try {
        await session.send('Page.handleJavaScriptDialog', { accept, ...(promptText === undefined ? {} : { promptText }) });
      } finally {
        this.dialogDone(record);
      }
    };
    const dialog: CdpDialog = {
      type: () => event.type,
      message: () => event.message,
      defaultValue: () => event.defaultPrompt ?? '',
      accept: (promptText) => answer(true, promptText ?? (event.type === 'prompt' ? event.defaultPrompt : undefined)),
      dismiss: () => answer(false),
    };
    this.changed();
    if (this.onDialog === undefined) {
      void dialog.dismiss().catch(() => undefined);
      return;
    }
    try {
      this.onDialog(dialog);
    } catch {
      void dialog.dismiss().catch(() => undefined);
    }
  }
}
