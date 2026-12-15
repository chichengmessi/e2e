/**
 * Reading a page: one in-page read per document, the main frame's and each
 * frame's a read enters (same-process or out-of-process), by the reader the
 * web engines share (`@e2e-dev/dom`), stitched into one tree whose boxes are
 * all in the page's viewport. The reader keeps every element it lists in the
 * document's registry under the id it stamped on it; a ref names that id and
 * the frame whose document holds it.
 */

import {
  callAborted,
  EngineError,
  OBSERVED_NAME_LIMIT,
  OBSERVED_TEXT_LIMIT,
  raceAbort,
  sameSite,
  TestError,
  withTimeout,
  type EngineCall,
  type EngineObserveOptions,
  type EngineSnapshot,
  type LocatorExpression,
  type NodeRef,
  type SemanticNode,
  type ViewportIntersection,
} from '@e2e-dev/core/engine';
import {
  assembleTree,
  decodeJsonTransfer,
  encodeJsonTransfer,
  readSemanticsFunction,
  CLOSED_SHADOW_ROOTS_KEY,
  REGISTRY_KEY,
  SECURE_FIELD_SELECTOR,
  type AllCandidateFilter,
  type FrameChild,
  type FrameInset,
  type JsonTransfer,
  type RawObservedNode,
  type SemanticMode,
} from '@e2e-dev/dom';
import { RefIds } from '../refs.ts';
import { invalidState } from '../support.ts';
import { measureViewportIntersection as measureInPage } from '../viewport-measure.ts';
import { capturePixels } from './capture.ts';
import { isDisconnectedError, isNavigationRaceError, isStaleProtocolError, stale } from './errors.ts';
import { querySelectorAllDeep, queryXPath } from './in-page/node-ops.ts';
import { newObjectGroup, type CdpPage } from './page.ts';

/** The id of every observation's root: the main document's element, stable across observations and navigations. */
export const ROOT_NODE_ID = 'root';

/** Nested frame depth a read enters; deeper frames stay boundary nodes. */
const MAX_FRAME_DEPTH = 4;

/** The most nodes one observation lists, across its documents. */
const MAX_OBSERVED_NODES = 3_000;

/** Budget for reading the main document, still capped by the operation's deadline. */
const DOCUMENT_READ_TIMEOUT_MS = 15_000;

/** Budget for reading one child document: a stalled frame (an ad, a tracker) costs an observation a moment, not its whole budget. */
const FRAME_READ_TIMEOUT_MS = 3_000;

/** Settling before a read is best-effort and spends from the observation's own budget. */
const SETTLE_TIMEOUT_MS = 5_000;

/** Time left for a fresh masked screenshot when the semantic read runs out. */
const PIXEL_FALLBACK_RESERVE_MS = 2_000;

/** Located refs are pruned oldest-first past this bound. */
const MAX_LOCATED_REFS = 4_096;

/** How many times a read starts over when the page replaced a document under it. */
const NAVIGATION_RETRIES = 3;

/** Where a node lives: the frame whose document holds it, and its id in that document's registry. */
export interface RefHome {
  readonly frameId: string;
  readonly registryId: string;
  /** The selectors of the iframes around it, outermost first; empty in the main document. */
  readonly framePath: readonly string[];
  /** When a locate matched this element alone, the expression that named it, so `perform` rejects a ref that turned ambiguous. */
  readonly unique?: { readonly expression: LocatorExpression; readonly settings: ReadSettings };
}

/**
 * The node ids of one tab: the generation the newest observation published,
 * and the nodes locates found, each by the frame whose document holds it.
 */
export class CdpRefRegistry {
  private capture = 0;
  private observed = new Map<string, RefHome>();
  private readonly located = new Map<string, RefHome>();
  private root: RefHome | undefined;

  /** `ids` is shared by the attempt's tabs, so an id names one node of one tab. */
  constructor(readonly ids: RefIds = new RefIds()) {}

  /** Reserves `count` ids for a read before the page can stamp any, even if its answer never arrives. */
  reserveIds(count: number): number {
    return this.ids.reserve(count);
  }

  /** Starts a capture; an older one still running can no longer publish. */
  beginCapture(): number {
    this.capture += 1;
    return this.capture;
  }

  /** Publishes one observation's nodes as the current generation; stale when a newer capture started. */
  publish(capture: number, generation: ReadonlyMap<string, RefHome>, treeUnavailable = false): void {
    if (capture !== this.capture) throw stale('observation capture was superseded');
    if (treeUnavailable) this.located.clear();
    this.observed = new Map(generation);
  }

  /** The element the root id stands for: the main document's, as the newest read found it. */
  setRoot(home: RefHome): void {
    this.root = home;
  }

  /** Keeps one located node, pruning the oldest past the bound. */
  storeLocated(id: string, home: RefHome): void {
    this.located.delete(id);
    this.located.set(id, home);
    for (const oldest of this.located.keys()) {
      if (this.located.size <= MAX_LOCATED_REFS) break;
      this.located.delete(oldest);
    }
  }

  /** Where a ref's node lives; stale when no read of this tab listed it. */
  lookup(ref: NodeRef): RefHome {
    if (ref.id === ROOT_NODE_ID) {
      if (this.root === undefined) throw stale('the page has not been read yet');
      return this.root;
    }
    const home = this.located.get(ref.id) ?? this.observed.get(ref.id);
    if (home === undefined) throw stale(`node reference ${ref.id} is stale`);
    return home;
  }

  /** Forgets every ref of the tab: its documents were replaced, or it closed. */
  clear(): void {
    this.capture += 1;
    this.observed = new Map();
    this.located.clear();
    this.root = undefined;
  }
}

/** What a read of a page needs beside the page. */
export interface ReadSettings {
  readonly testIdAttribute: string;
  /** The app's site: a frame off it stays a boundary node in an observation. Undefined admits only blank and `srcdoc` frames. */
  readonly site: string | undefined;
  /** Whether a read with non-ASCII text crosses the protocol as base64 (`prefersBase64Transfer`); true on Chromium. */
  readonly base64Transfer: boolean;
}

/** One document's read, as the page answers it. */
export interface DocumentRead {
  readonly nodes: RawObservedNode[];
  readonly ids: string[];
  readonly truncated: boolean;
  readonly href: string;
  readonly title: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly scroll: { readonly x: number; readonly y: number };
  /** The ids of the elements each selector matched, by selector. */
  readonly selected: Record<string, string[]>;
  /** Selectors the page could not parse, with why. */
  readonly invalid: Record<string, string>;
  /** The closed shadow root each listed element inside one sits in, innermost, numbered from 1 in the read's order; absent from an older page answer. */
  readonly closed?: Record<string, number>;
  /** The frame each listed iframe shows, by `RawObservedNode.frame`; null for one the browser names none for. */
  readonly frameIds: (string | null)[];
}

/** What one read of a document asks of the reader. */
export interface ReadRequest {
  readonly mode: Extract<SemanticMode, { kind: 'tree' | 'all' }>;
  readonly selectors: readonly string[];
  readonly enterFrames?: boolean;
}

/**
 * The read, as one page function of `(options, selectors, base64, enterFrames)`. It
 * queries each selector (`querySelectorAllDeep`: CSS through open and
 * recorded closed shadow roots, XPath, and `>>` chains), reads the document with the matches kept, and answers the
 * encoded read followed by the element of each listed iframe, whose
 * description names the frame it shows.
 */
const PAGE_READ = `function (options, selectors, base64, enterFrames) {
  const readSemantics = ${readSemanticsFunction.toString()};
  const encodeJsonTransfer = ${encodeJsonTransfer.toString()};
  const querySelectorAllDeep = ${querySelectorAllDeep.toString()};
  const queryXPath = ${queryXPath.toString()};
  const REF_KEY = Symbol.for('e2e.observation.ref');
  const registryKey = ${JSON.stringify(REGISTRY_KEY)};
  const matched = Object.create(null);
  const invalid = Object.create(null);
  const keep = new Set();
  for (const selector of selectors) {
    try {
      const found = querySelectorAllDeep(document, selector, queryXPath);
      matched[selector] = found;
      for (const element of found) keep.add(element);
    } catch (error) {
      invalid[selector] = error instanceof Error ? error.message : String(error);
    }
  }
  if (document.documentElement === null) {
    const empty = encodeJsonTransfer({ nodes: [], ids: [], truncated: false, href: location.href, title: '', viewport: { width: innerWidth, height: innerHeight }, scroll: { x: scrollX, y: scrollY }, selected: {}, invalid }, base64);
    return enterFrames ? [empty] : empty;
  }
  const read = readSemantics(document.documentElement, { ...options, registry: registryKey, keep });
  const listed = new Set(read.ids);
  const selected = Object.create(null);
  for (const selector in matched) selected[selector] = matched[selector].map((element) => element[REF_KEY]).filter((id) => listed.has(id));
  const registry = globalThis[Symbol.for(registryKey)];
  // The closed root each listed element sits in, innermost, numbered in the order the read meets them: a locator counts
  // the matches outside closed roots first. Only a document that attached a closed root pays for the walk.
  const closedRoots = globalThis[Symbol.for(${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)})];
  const closed = Object.create(null);
  if (closedRoots !== undefined && closedRoots.count !== 0) {
    const ordinals = new Map();
    for (const id of read.ids) {
      const element = registry?.get(id)?.deref();
      if (element === undefined) continue;
      for (let root = element.getRootNode(); root.nodeType === 11 && root.host !== undefined; root = root.host.getRootNode()) {
        if (root.mode !== 'closed') continue;
        if (!ordinals.has(root)) ordinals.set(root, ordinals.size + 1);
        closed[id] = ordinals.get(root);
        break;
      }
    }
  }
  const data = { nodes: read.nodes, ids: read.ids, truncated: read.truncated, href: location.href, title: document.title, viewport: { width: innerWidth, height: innerHeight }, scroll: { x: scrollX, y: scrollY }, selected, invalid, closed };
  const sent = encodeJsonTransfer(data, base64);
  if (!enterFrames) return sent;
  const frames = [];
  for (let index = 0; index < read.nodes.length; index += 1) {
    const at = read.nodes[index].frame;
    if (at !== undefined) frames[at] = registry?.get(read.ids[index])?.deref() ?? null;
  }
  return [typeof sent === 'string' ? sent : JSON.stringify(data), ...frames];
}`;

/** Reads one frame's document in its page's own world, where the reader's document scripts keep closed shadow roots and modal order. */
export async function readDocument(page: CdpPage, frameId: string, settings: ReadSettings, request: ReadRequest): Promise<DocumentRead> {
  const frame = page.frame(frameId);
  if (frame === undefined) throw stale(`frame ${frameId} is no longer in the page`);
  const { session } = frame;
  const options = { testIdAttribute: settings.testIdAttribute, secureFieldSelector: SECURE_FIELD_SELECTOR, mode: request.mode };
  // Only a walk entering a child document needs iframe handles for DOM.describeNode.
  const enterFrames = request.enterFrames ?? request.mode.kind === 'tree';
  const args = [{ value: options }, { value: request.selectors }, { value: settings.base64Transfer }, { value: enterFrames }];
  if (!enterFrames) {
    const { value } = await page.callFunction(frameId, PAGE_READ, args);
    if (value == null) throw stale('the page answered the read with no data');
    return { ...decodeJsonTransfer(value as JsonTransfer<Omit<DocumentRead, 'frameIds'>>), frameIds: [] };
  }
  const objectGroup = newObjectGroup();
  try {
    const answer = await page.callFunction(frameId, PAGE_READ, args, { returnByValue: false, objectGroup });
    if (answer.objectId === undefined) throw stale('the page answered the read with no data');
    const { result: properties } = await session.send('Runtime.getProperties', { objectId: answer.objectId, ownProperties: true });
    const items = new Map<number, { readonly value?: unknown; readonly objectId?: string | undefined }>();
    for (const property of properties) {
      if (!/^\d+$/.test(property.name) || property.value === undefined) continue;
      items.set(Number(property.name), property.value);
    }
    const first = items.get(0)?.value;
    if (typeof first !== 'string') throw stale('the page answered the read with no data');
    // The reader's own answer; the caller checks that its ids and nodes align.
    const data = decodeJsonTransfer(first as JsonTransfer<Omit<DocumentRead, 'frameIds'>>);
    const frameIds = await Promise.all(
      Array.from({ length: Math.max(0, items.size - 1) }, async (_, index) => {
        const objectId = items.get(index + 1)?.objectId;
        if (objectId === undefined) return null;
        try {
          return (await session.send('DOM.describeNode', { objectId })).node.frameId ?? null;
        } catch {
          return null;
        }
      }),
    );
    return { ...data, frameIds };
  } finally {
    page.releaseGroup(frameId, objectGroup);
  }
}

/** One step of a frame chain a locate reads: what it queries, filters, and enters at one depth. */
export interface WalkStep {
  readonly selectors: readonly string[];
  readonly filter?: AllCandidateFilter;
  readonly enterFrames: boolean;
  readonly frameSelectors?: readonly string[];
}

/** One walk over a page's documents. */
export interface Walk {
  readonly page: CdpPage;
  readonly registry: CdpRefRegistry;
  readonly settings: ReadSettings;
  /** `tree` is the observation for a model; `all` is every element as a locator reads it. */
  readonly mode: 'tree' | 'all';
  /** Whether frames are entered: in an observation those on the site, in a locate only those its expression names. */
  readonly enterFrames: boolean;
  /** In a locate, the `frame` selectors the expression names: an iframe matching none of them is not entered. */
  readonly frameSelectors?: readonly string[];
  readonly selectors: readonly string[];
  readonly filter?: AllCandidateFilter;
  /** Per-depth selectors and filters, for a pure `frame` chain. */
  readonly steps?: readonly WalkStep[];
  /** Absolute time (epoch ms) by which the whole walk must be done. */
  readonly deadline: number;
  readonly signal: AbortSignal;
}

/** A walk's documents, stitched. */
export interface Walked {
  readonly tree: SemanticNode;
  readonly nodeCount: number;
  /** Nodes on screen are missing: a node cap, a depth limit, or an on-site frame that could not be read. */
  readonly truncated: boolean;
  /** The main document's read, for its location, title, viewport, and scroll. */
  readonly main: DocumentRead;
  /** Where the main document was when it was read. */
  readonly location: string;
  /** Ids each selector matched, across every document read. */
  readonly selected: Map<string, Set<string>>;
  /** Ids of nodes under `aria-hidden`, across every document read. */
  readonly ariaHidden: Set<string>;
  /** Ids of nodes whose `checked` or `pressed` state is mixed, across every document read. */
  readonly mixed: Set<string>;
  /** The labels the reader found for each labelled node. */
  readonly labels: Map<string, readonly string[]>;
  /** The frame each node's document is. */
  readonly documentOf: Map<string, string>;
  /** The frame the document under each entered iframe node is. */
  readonly frameDocuments: Map<string, string>;
  /** Where each listed node lives, for the registry to publish once the walk is whole. */
  readonly homes: Map<string, RefHome>;
  /** The closed shadow root each node inside one sits in, as `DocumentRead.closed` numbers them, by node id. */
  readonly closedRoots: Map<string, number>;
}

/** A child frame read past its budget. */
class FrameTimeout extends Error {}

/** A frame's document turned out to be off the app's site by the time it was read. */
class OffSiteDocument extends Error {}

/** Bounds a read by a per-document budget and the walk's signal. */
function withinBudget<T>(work: Promise<T>, ms: number, signal: AbortSignal, onTimeout: () => Error): Promise<T> {
  return withTimeout(raceAbort(work, signal, 'read'), Math.max(1, ms), onTimeout);
}

/**
 * Whether a frame's document is on the app's site. `about:blank` and
 * `srcdoc` documents inherit their parent's origin; a `data:` document has
 * an opaque one and is not admitted.
 */
function isOnSiteFrame(url: string, site: string | undefined): boolean {
  if (url === '' || url === 'about:blank' || url === 'about:srcdoc') return true;
  if (site === undefined) return false;
  const protocol = URL.canParse(url) ? new URL(url).protocol : undefined;
  return protocol !== 'data:' && sameSite(url, site);
}

/** The part of a URL that names its document: no fragment, and for a local file no query either. */
function documentOf(url: string): string {
  const end = url.search(url.startsWith('file:') ? /[?#]/ : /#/);
  return end === -1 ? url : url.slice(0, end);
}

/**
 * Where the main document was when it was read: the browser's URL, unless a
 * file app's read walked a local file the browser no longer shows, which
 * the app's directory bound must then judge.
 */
function observedLocation(href: string, shown: string, site: string | undefined): string {
  if (site !== undefined || !href.startsWith('file:') || documentOf(href) === documentOf(shown)) return shown;
  if (shown.startsWith('file:')) throw stale('the page moved to another file while it was read');
  return href;
}

/**
 * Reads one document and the frames the walk enters below it, sharing the
 * node budget. A child frame that stalls, navigates, or goes away under the
 * read leaves the tree incomplete (`truncated`), never wrong; a closed tab or
 * any other failure fails the walk at any depth.
 */
export async function walkFrames(walk: Walk, frameId: string, framePath: readonly string[], budget: number, mainDocument?: string): Promise<Walked> {
  const step = walk.steps?.[framePath.length];
  const selectors = step === undefined ? walk.selectors : step.selectors;
  const filter = step === undefined ? walk.filter : step.filter;
  const enterFrames = step === undefined ? walk.enterFrames : step.enterFrames;
  const frameSelectors = step === undefined ? walk.frameSelectors : step.frameSelectors;
  const { page, registry, settings } = walk;
  const mode: ReadRequest['mode'] = walk.mode === 'tree'
    ? { kind: 'tree', maxNodes: budget, idSeed: registry.reserveIds(budget), nameLimit: OBSERVED_NAME_LIMIT, textLimit: OBSERVED_TEXT_LIMIT }
    : { kind: 'all', maxNodes: budget, idSeed: registry.reserveIds(budget), ...(filter === undefined ? {} : { filter }) };
  const cap = framePath.length === 0 ? DOCUMENT_READ_TIMEOUT_MS : FRAME_READ_TIMEOUT_MS;
  const until = Math.min(walk.deadline, Date.now() + cap);
  const read = await withinBudget(readDocument(page, frameId, settings, { mode, selectors, enterFrames }), until - Date.now(), walk.signal, () =>
    framePath.length === 0 ? new EngineError('OPERATION_TIMEOUT', 'reading the page timed out', { retryable: false }) : new FrameTimeout());
  const invalid = Object.entries(read.invalid)[0];
  if (invalid !== undefined) {
    throw new TestError('INVALID_LOCATOR', `${JSON.stringify(invalid[0])} is not a selector the page can read: ${invalid[1]}`);
  }
  const { nodes } = read;
  const ids = [...read.ids];
  if (!Array.isArray(ids) || ids.length !== nodes.length || nodes.length === 0) throw stale('the page had no document to read');
  const shown = page.frame(frameId)?.url ?? read.href;
  const location = framePath.length === 0 ? observedLocation(read.href, shown, settings.site) : read.href;
  const main = mainDocument ?? documentOf(location);
  // A frame can navigate between the check on its URL and its read: it stays in only if the document read is the app's.
  if (framePath.length > 0 && walk.mode === 'tree' && !isOnSiteFrame(read.href, settings.site) && documentOf(read.href) !== main) throw new OffSiteDocument();
  const homes = new Map<string, RefHome>();
  for (const id of ids) homes.set(id, { frameId, registryId: id, framePath });
  if (framePath.length === 0) {
    const realRoot = ids[0]!;
    registry.setRoot({ frameId, registryId: realRoot, framePath });
    ids[0] = ROOT_NODE_ID;
  }
  const rootAlias = framePath.length === 0 ? read.ids[0] : undefined;
  const alias = (id: string): string => (id === rootAlias ? ROOT_NODE_ID : id);
  const selected = new Map<string, Set<string>>();
  for (const [selector, matched] of Object.entries(read.selected)) selected.set(selector, new Set(matched.map(alias)));
  const ariaHidden = new Set(ids.filter((_, index) => nodes[index]?.ariaHidden === true));
  const mixed = new Set(ids.filter((_, index) => nodes[index]?.mixed === true));
  const labels = new Map<string, readonly string[]>();
  for (const [index, id] of ids.entries()) {
    const found = nodes[index]?.labels;
    if (found !== null && found !== undefined) labels.set(id, found);
  }
  const documentOfId = new Map<string, string>(ids.map((id) => [id, frameId]));
  const closedRoots = new Map<string, number>(Object.entries(read.closed ?? {}).map(([id, root]) => [alias(id), root]));
  const frameDocuments = new Map<string, string>();
  let nodeCount = nodes.length;
  let truncated = read.truncated;
  const children = new Map<number, FrameChild>();
  for (let index = 0; index < nodes.length; index += 1) {
    const raw = nodes[index]!;
    if (raw.frame === undefined || raw.frameSelector === undefined || raw.frameInset === undefined) continue;
    const child = read.frameIds[raw.frame];
    if (child === null || child === undefined || !enterFrames) continue;
    if (frameSelectors !== undefined && !frameSelectors.some((selector) => selected.get(selector)?.has(ids[index]!) === true)) continue;
    const childFrame = page.frame(child);
    // A frame whose document has not committed shows nothing yet.
    if (childFrame === undefined || childFrame.mainWorldId === undefined) continue;
    // Third-party frames (ads, trackers, embeds) are not the agent's to read: they stay boundary nodes by design.
    if (walk.mode === 'tree' && !isOnSiteFrame(childFrame.url, settings.site) && documentOf(childFrame.url) !== main) continue;
    if (framePath.length >= MAX_FRAME_DEPTH || budget - nodeCount <= 0 || Date.now() >= walk.deadline) {
      truncated = true;
      continue;
    }
    let inner: Walked;
    try {
      inner = await walkFrames(walk, child, [...framePath, raw.frameSelector], budget - nodeCount, main);
    } catch (cause) {
      if (cause instanceof OffSiteDocument) continue;
      if (page.isClosed() || isDisconnectedError(cause) || walk.signal.aborted) throw cause;
      if (cause instanceof FrameTimeout || isStaleProtocolError(cause) || page.frame(child) === undefined) {
        truncated = true;
        continue;
      }
      throw cause;
    }
    children.set(index, { tree: inner.tree, inset: raw.frameInset as FrameInset });
    frameDocuments.set(ids[index]!, child);
    for (const [id, document] of inner.documentOf) documentOfId.set(id, document);
    for (const [id, document] of inner.frameDocuments) frameDocuments.set(id, document);
    for (const [id, home] of inner.homes) homes.set(id, home);
    for (const [id, root] of inner.closedRoots) closedRoots.set(id, root);
    nodeCount += inner.nodeCount;
    truncated ||= inner.truncated;
    // A frame under aria-hidden is out of the accessibility tree with everything in it.
    for (const id of raw.ariaHidden === true ? inner.documentOf.keys() : inner.ariaHidden) ariaHidden.add(id);
    for (const id of inner.mixed) mixed.add(id);
    for (const [id, found] of inner.labels) labels.set(id, found);
    for (const [matchedSelector, matched] of inner.selected) {
      const into = selected.get(matchedSelector) ?? new Set<string>();
      for (const id of matched) into.add(id);
      selected.set(matchedSelector, into);
    }
  }
  return {
    tree: assembleTree(nodes, ids, framePath, children),
    nodeCount,
    truncated,
    main: read,
    location,
    selected,
    ariaHidden,
    mixed,
    labels,
    documentOf: documentOfId,
    frameDocuments,
    homes,
    closedRoots,
  };
}

/**
 * Runs a read of the page, again when a navigation replaced a document
 * under it, until the deadline: nothing was dispatched, so a read of the
 * new document is the one to answer with.
 */
export async function readThroughNavigation<T>(page: CdpPage, deadline: number, signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  for (let tries = 0; ; tries += 1) {
    const generation = page.generation;
    try {
      const result = await read();
      if (page.generation !== generation) throw stale('the page loaded another document while it was read');
      return result;
    } catch (cause) {
      if (page.isClosed()) throw invalidState('the tab closed while it was read');
      const raced = isNavigationRaceError(cause) || (cause instanceof EngineError && cause.code === 'NODE_STALE') || page.generation !== generation;
      if (!raced || signal.aborted || tries + 1 >= NAVIGATION_RETRIES || Date.now() >= deadline) {
        if (raced && !(cause instanceof EngineError)) throw stale('the page loaded another document while it was read', cause);
        throw cause;
      }
    }
  }
}

/**
 * One observation of a page: the main document and every on-site frame,
 * read under the call's deadline, its refs published only once it is whole.
 * With `options.pixels`, masked pixels are captured alongside; with
 * `pixelFallback`, a read that runs out of time gives way to pixels alone
 * when every secure field is proven masked.
 */
export async function observePage(page: CdpPage, registry: CdpRefRegistry, settings: ReadSettings, options: EngineObserveOptions | undefined, call: EngineCall): Promise<EngineSnapshot> {
  const deadline = Date.now() + call.timeoutMs;
  const settle = Math.min(deadline, Date.now() + SETTLE_TIMEOUT_MS) - Date.now();
  await page.waitForLoadState('domcontentloaded', Math.max(1, settle), call.signal).catch(() => undefined);
  if (call.signal.aborted) throw callAborted(call.signal, 'observe');
  const capture = registry.beginCapture();
  const semanticDeadline = options?.pixelFallback === true ? deadline - Math.min(PIXEL_FALLBACK_RESERVE_MS, (deadline - Date.now()) / 4) : deadline;
  const fullPage = options?.fullPage === true;
  // The initial image is independent of the reader; a fallback always takes a fresh one.
  const pixels = options?.pixels === true
    ? capturePixels(page, { ...call, timeoutMs: Math.max(1, semanticDeadline - Date.now()) }, { fullPage }).catch(() => undefined)
    : Promise.resolve(undefined);
  let snapshot: EngineSnapshot;
  try {
    const walked = await readThroughNavigation(page, semanticDeadline, call.signal, () =>
      walkFrames({ page, registry, settings, mode: 'tree', enterFrames: true, selectors: [], deadline: semanticDeadline, signal: call.signal }, page.mainFrame, [], MAX_OBSERVED_NODES));
    const shot = await pixels;
    if (call.signal.aborted) throw callAborted(call.signal, 'observe');
    registry.publish(capture, walked.homes);
    snapshot = {
      location: walked.location,
      root: walked.tree,
      viewport: walked.main.viewport,
      ...(walked.truncated ? { truncated: true } : {}),
      ...(shot === undefined ? {} : { pixels: shot.pixels, maskedRegionCount: shot.maskedRegionCount }),
    };
  } catch (cause) {
    if (options?.pixelFallback !== true || !(cause instanceof EngineError) || cause.code !== 'OPERATION_TIMEOUT') throw cause;
    await pixels;
    const shot = await capturePixels(page, { ...call, timeoutMs: Math.max(1, deadline - Date.now()) }, { fullPage }).catch(() => undefined);
    if (shot === undefined || !shot.maskingProven) throw cause;
    registry.publish(capture, new Map(), true);
    snapshot = {
      location: page.url(),
      root: { ref: { id: ROOT_NODE_ID, revision: '' } },
      viewport: await page.viewportSize(),
      truncated: true,
      treeUnavailable: true,
      pixels: shot.pixels,
      maskedRegionCount: shot.maskedRegionCount,
    };
  }
  return snapshot;
}

/** The node a ref names, as a handle in the page's own world of its frame, in `objectGroup`. */
async function resolveRef(page: CdpPage, registry: CdpRefRegistry, ref: NodeRef, objectGroup: string): Promise<{ readonly home: RefHome; readonly objectId: string }> {
  const home = registry.lookup(ref);
  if (page.frame(home.frameId) === undefined) throw stale(`node ${ref.id} was in a frame that is no longer in the page`);
  const objectId = await page.resolveRegistryId(home.frameId, home.registryId, objectGroup);
  return { home, objectId };
}

/**
 * How much of a node's box is inside the viewport, measured with the page's
 * `IntersectionObserver` as Playwright's `toBeInViewport` reads it, so
 * scrolling ancestors and frames clip it. A page that renders no frame
 * (a background tab) never answers the observer: then the boxes measured
 * in the page decide.
 */
export async function measureCdpViewportIntersection(page: CdpPage, ref: NodeRef, registry: CdpRefRegistry, call: EngineCall): Promise<ViewportIntersection> {
  const objectGroup = newObjectGroup();
  const { home, objectId } = await resolveRef(page, registry, ref, objectGroup);
  try {
    const observed = page.callOn<ViewportIntersection | 'detached' | 'unsupported'>(home.frameId, objectId, `function () { return (${measureInPage.toString()})(this); }`);
    const budget = Math.max(1, Math.min(2_000, call.timeoutMs / 2));
    const measured = await withinBudget(observed, budget, call.signal, () => new FrameTimeout()).catch(async (cause: unknown) => {
      if (!(cause instanceof FrameTimeout)) throw cause;
      return page.callNodeOp(home.frameId, objectId, 'viewportIntersection', []);
    });
    if (measured === 'detached') throw stale('node is detached; locate it again');
    if (measured === 'unsupported') throw new EngineError('UNSUPPORTED_CAPABILITY', 'the browser has no IntersectionObserver to measure the viewport with', { retryable: false });
    return measured;
  } catch (cause) {
    if (isNavigationRaceError(cause)) throw stale('the page loaded another document while the node was measured', cause);
    throw cause;
  } finally {
    page.releaseGroup(home.frameId, objectGroup);
  }
}
