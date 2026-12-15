/**
 * Actions: one function per kind, each waiting for its node as the kind
 * needs, then sending trusted input through the call's budget. A node
 * action finds the point to act at in the page's viewport and makes the
 * gesture a point action makes there; page-side checks and writes run in
 * the node's own document.
 */

import { statSync } from 'node:fs';
import path from 'node:path';
import {
  CallBudget,
  EngineError,
  LOCATOR_ACTION_KINDS,
  POINTER_ACTION_KINDS,
  pollCondition,
  sleep,
  TestError,
  type Deadline,
  type EngineActions,
  type EngineCall,
  type EnginePointerActions,
  type EnginePressOptions,
  type EngineTypeOptions,
  type KeyModifier,
  type LocatorAction,
  type Momentum,
  type NodeRef,
  type PointerAction,
  type ScrollDirection,
  type ViewportPoint,
} from '@e2e-dev/core/engine';
import { actionablePoint, actionableTarget, op, requireEditableFocus, waitReady, whole, type Box, type NodeTarget } from './actionability.ts';
import type { MouseButton } from './cdp/input.ts';
import { classifyCdpActionError, classifyCdpInputError, isStaleProtocolError, lostFocus, notActionable, stale } from './errors.ts';
import { nextFrame } from './in-page/node-ops.ts';
import { locate } from './locate.ts';
import { newObjectGroup, type CdpPage } from './page.ts';
import { ROOT_NODE_ID, type CdpRefRegistry, type RefHome } from './read.ts';

/** The locator actions this engine performs: the base kinds and the later ones it lists, with held modifiers on a tap. */
export const WEB_ACTIONS: EngineActions = { kinds: [...LOCATOR_ACTION_KINDS, 'blur', 'setInputFilePayloads', 'multiTap', 'scrollTo'], modifiers: true };

/** The pointer actions this engine performs at a point. */
export const WEB_POINTER_ACTIONS: EnginePointerActions = { kinds: POINTER_ACTION_KINDS };

/** How long a long press holds the button when the action names no duration. */
const DEFAULT_LONG_PRESS_MS = 500;
/** How long before its call ends a held press is released: time for the release to reach the app. */
const RELEASE_MARGIN_MS = 100;
/** The time between two moves of a paced drag: one frame at 60 Hz. */
const FRAME_MS = 16;
/** The share of a box one wheel scroll covers, by momentum. */
const WHEEL_SHARE: Readonly<Record<Momentum, number>> = { none: 0.5, slow: 0.75, fast: 1.5 };
/** Below this much budget no `scrollTo` jump starts: a jump is a round trip and a rendered frame. */
const MIN_JUMP_MS = 50;

type ActionOf<K extends LocatorAction['kind']> = Extract<LocatorAction, { readonly kind: K }>;

/** One action on one node: the node, and the budget its input goes through. */
interface Step extends NodeTarget {
  readonly registry: CdpRefRegistry;
  readonly budget: CallBudget;
}

/**
 * Performs one locator action on the node a ref names. A `swipe` on the
 * observation root is the viewport swipe and a `scrollTo` on it scrolls the
 * page; any other action on the root acts on the document element. Stale
 * when the ref no longer binds; `ACTION_MAY_HAVE_COMMITTED` once input may
 * have reached the app.
 */
/** Confirms a single-match located ref still uniquely names the same element before acting on it. */
async function verifyUnique(page: CdpPage, registry: CdpRefRegistry, home: RefHome, deadline: Deadline, signal: AbortSignal): Promise<void> {
  const { unique } = home;
  if (unique === undefined) return;
  const { homes = [] } = await locate(page, unique.expression, {
    registry,
    settings: unique.settings,
    deadline: Date.now() + Math.max(1, deadline.remaining()),
    signal,
    store: false,
  });
  if (homes.length !== 1 || homes[0]?.frameId !== home.frameId || homes[0].registryId !== home.registryId) {
    throw stale(homes.length > 1 ? 'the locator now matches more than one element' : 'the located element changed before the action ran');
  }
}

export function performOnNode(page: CdpPage, registry: CdpRefRegistry, ref: NodeRef, action: LocatorAction, call: EngineCall): Promise<void> {
  const budget = new CallBudget(call, action.kind, (cause, _label, committed) => classifyCdpActionError(cause, action, committed));
  return budget.run(async () => {
    if (action.kind === 'swipe' && ref.id === ROOT_NODE_ID) return swipeViewport(page, budget, action);
    const home = registry.lookup(ref);
    const step: Step = { page, frameId: home.frameId, registryId: home.registryId, call: budget.call, deadline: budget.waits, registry, budget };
    if (action.kind === 'scrollTo' && ref.id === ROOT_NODE_ID) return scrollTo(step, action, true);
    await verifyUnique(page, registry, home, budget.waits, budget.call.signal);
    return act(step, action);
  });
}

/** Only DOM commands need a remote object handle. Release it in the session that owns it. */
async function withHandle(step: Step, run: (objectId: string) => Promise<void>, chooser?: { frameId: string; backendNodeId: number }): Promise<void> {
  const objectGroup = newObjectGroup();
  const frameId = chooser?.frameId ?? step.frameId;
  try {
    const objectId = chooser === undefined
      ? await step.page.resolveRegistryId(frameId, step.registryId, objectGroup)
      : await step.page.resolveBackendNode(frameId, chooser.backendNodeId, objectGroup);
    await run(objectId);
  } finally {
    step.page.releaseGroup(frameId, objectGroup);
  }
}

function act(step: Step, action: LocatorAction): Promise<void> {
  switch (action.kind) {
    case 'tap':
    case 'doubleTap':
    case 'secondaryTap':
    case 'multiTap':
      return tap(step, action);
    case 'hover':
      return actionablePoint(step, false).then((point) => step.budget.send(() => step.page.mouse.move(point.x, point.y)));
    case 'longPress':
      return actionablePoint(step, true).then((point) => longPress(step.page, step.budget, point, action.durationMs));
    case 'focus':
      return focus(step);
    case 'blur':
      return waitReady(step, 'checkConnected').then(() => step.budget.send(() => op(step, 'blur')));
    case 'scrollIntoView':
      return scrollIntoView(step);
    case 'fill':
    case 'clear':
      return fill(step, action.kind === 'fill' ? action.value : '', action.kind === 'fill' && action.sensitive);
    case 'check':
    case 'uncheck':
      return setChecked(step, action.kind === 'check');
    case 'press':
      return press(step, action.key);
    case 'selectOption':
      return selectOption(step, action);
    case 'setInputFiles':
      return setInputFiles(step, resolvePaths(action.paths));
    case 'setInputFilePayloads':
      return setInputFiles(step, { kind: 'payloads', files: action.files.map((file) => ({ name: file.name, mimeType: file.mimeType, base64: Buffer.from(file.buffer).toString('base64') })) });
    case 'dragTo':
      return dragTo(step, action);
    case 'swipe':
      return swipeNode(step, action);
    case 'scrollTo':
      return scrollTo(step, action, false);
  }
}

/** One pointer action at a point in the page's viewport, with nothing resolved behind it: the page decides what the gesture lands on, as it does for a person. */
export function performAtPoint(page: CdpPage, point: ViewportPoint, action: PointerAction, call: EngineCall): Promise<void> {
  const label = `${action.kind} at point`;
  const budget = new CallBudget(call, label, classifyCdpInputError);
  return budget.run(async () => {
    const at = whole(point);
    switch (action.kind) {
      case 'tap':
        return click(page, budget, at, {});
      case 'doubleTap':
        return click(page, budget, at, { clickCount: 2 });
      case 'secondaryTap':
        return click(page, budget, at, { button: 'right' });
      case 'hover':
        return budget.send(() => page.mouse.move(at.x, at.y));
      case 'longPress':
        return longPress(page, budget, at, action.durationMs);
      case 'dragTo':
        return pointerDrag(page, budget, at, () => Promise.resolve(whole(action.target)));
      case 'swipeTo':
        return pointerDrag(page, budget, at, () => Promise.resolve(whole(action.target)), action.durationMs ?? 0);
      case 'swipe':
        return wheel(page, budget, await page.viewportSize(), action, at);
    }
  });
}

/**
 * Types into whatever holds focus, refusing when nothing that takes
 * keystrokes does. `replace` selects the focused field's whole content in
 * the page and deletes it first.
 */
export function dispatchTypeText(page: CdpPage, { text, replace }: EngineTypeOptions, call: EngineCall): Promise<void> {
  const budget = new CallBudget(call, 'keyboard.type', classifyCdpInputError);
  return budget.run(async () => {
    const objectGroup = newObjectGroup();
    const focused = await requireEditableFocus(page, objectGroup);
    try {
      if (replace === true) {
        // Selected in the page rather than with a shortcut, whose binding differs by platform. Focus that left meanwhile would take the Delete.
        if (!(await budget.send(() => page.callNodeOp(focused.frameId, focused.objectId, 'selectAll', [])))) throw lostFocus();
        await budget.send(() => page.keyboard.press('Delete', { signal: call.signal }));
      }
      await budget.send(() => page.keyboard.type(text, { signal: call.signal }));
    } finally {
      page.releaseGroup(focused.frameId, objectGroup);
    }
  });
}

/** Sends one key, its modifiers held, to whatever holds focus. */
export function pressKey(page: CdpPage, { key, modifiers = [] }: EnginePressOptions, call: EngineCall): Promise<void> {
  const budget = new CallBudget(call, 'keyboard.press', classifyCdpInputError);
  return budget.run(() => budget.send(() => page.keyboard.press(chord(key, modifiers), { signal: call.signal })));
}

/** A key with its modifiers, in the chord form the keyboard presses. */
function chord(key: string, modifiers: readonly KeyModifier[]): string {
  return [...modifiers, key].join('+');
}

// --- node actions ---

async function tap(step: Step, action: ActionOf<'tap' | 'doubleTap' | 'secondaryTap' | 'multiTap'>): Promise<void> {
  const point = await actionablePoint(step, true);
  await click(step.page, step.budget, point, {
    clickCount: action.kind === 'doubleTap' ? 2 : action.kind === 'multiTap' ? action.count : 1,
    button: action.kind === 'secondaryTap' ? 'right' : 'left',
    modifiers: action.modifiers ?? [],
  });
}

async function focus(step: Step): Promise<void> {
  await waitReady(step, 'checkConnected');
  if ((await step.budget.send(() => op(step, 'focus'))) === 'moved') throw lostFocus();
}

/**
 * Scrolls the element into view once it lays out a box, as Playwright does:
 * one of no size counts, and it is scrolled once, so a lazy loader that fills
 * the element as it comes into view does not scroll it again.
 */
async function scrollIntoView(step: Step): Promise<void> {
  const noBox = 'it lays out no box (display: none, or not in the page)';
  let reason = noBox;
  await pollCondition({
    deadline: step.deadline,
    signal: step.call.signal,
    negated: false,
    evaluate: async () => {
      const { box, moving } = await op(step, 'stableBox');
      // A box of no size (an empty element) still has a place to scroll to.
      if (box === null) {
        reason = noBox;
        return op(step, 'scrollIntoViewIfNeeded');
      }
      if (moving) {
        reason = 'it is still moving';
        return false;
      }
      // The browser's own scroll, as Playwright's: an element with display: contents scrolls by what lays out its content.
      const frame = step.page.frame(step.frameId);
      if (frame === undefined) throw new EngineError('NODE_STALE', 'the frame the element is in went away', { retryable: true });
      return withHandle(step, (objectId) => step.budget.send(() => frame.session.send('DOM.scrollIntoViewIfNeeded', { objectId }))).then(() => true, (cause: unknown) => {
        if (cause instanceof Error && /layout object/i.test(cause.message)) return op(step, 'scrollIntoViewIfNeeded');
        throw cause;
      });
    },
    onTimeout: () => notActionable(`the element cannot be scrolled into view: ${reason}`),
  });
}

/**
 * Date, time, color, and range inputs take their value directly; a text
 * field is focused, selected, and given the text in one round trip, or typed
 * into when the browser refuses the insertion. A `sensitive` value is never
 * typed: keystrokes reach every key listener on the page, and a field that
 * refuses the insertion is refused instead.
 */
async function fill(step: Step, value: string, sensitive: boolean): Promise<void> {
  const { budget, page } = step;
  await waitReady(step, 'checkEditable');
  const outcome = await budget.send(() => op(step, 'fillValue', value));
  if (outcome.kind === 'set') {
    if (!outcome.result.ok) throw notActionable(outcome.result.reason);
    return;
  }
  if (outcome.kind === 'lostFocus') throw lostFocus();
  if (outcome.kind === 'inserted') return;
  if (sensitive && value !== '') throw notActionable('the field refused the inserted value, and a sensitive value is never typed key by key');
  if (value === '') await budget.send(() => page.keyboard.press('Delete'));
  else await budget.send(() => page.keyboard.type(value, { signal: step.call.signal }));
}

/**
 * Sets a checkbox, switch, or radio with one click, then polls its state
 * until the deadline, so a control that commits after an await passes and
 * one that never changes fails. A control gone by the first read took the
 * click (an app that swaps a picked radio for its selected view); one that
 * goes later, still in its old state, fails.
 */
async function setChecked(step: Step, want: boolean): Promise<void> {
  const verb = want ? 'check' : 'uncheck';
  const initial = await op(step, 'checkState', want);
  if (initial.kind === 'none') throw notActionable(`Not a checkbox or radio button: the element has no checked state to ${verb}`);
  if (initial.kind === 'already') return;
  if (initial.kind === 'radio') throw notActionable('uncheck cannot clear a radio button; select another radio in its group');
  await click(step.page, step.budget, await actionablePoint(step, true), {});
  const unchanged = (detail = ''): EngineError => notActionable(`${verb} clicked the control but its checked state did not change${detail}`);
  let first = true;
  await pollCondition({
    deadline: step.deadline,
    signal: step.call.signal,
    negated: false,
    evaluate: async () => {
      const firstRead = first;
      first = false;
      try {
        return (await op(step, 'readChecked')) === want;
      } catch (cause) {
        if (!isStaleProtocolError(cause) && !isDetached(cause)) throw cause;
        if (firstRead) return true;
        throw unchanged(' before the control was replaced');
      }
    },
    onTimeout: () => unchanged(),
  });
}

/** Whether a node op refused a node that left its document. */
function isDetached(cause: unknown): boolean {
  return cause instanceof Error && /detached|not in the document|no longer in the/i.test(cause.message);
}

async function press(step: Step, key: string): Promise<void> {
  await waitReady(step, 'checkConnected');
  await step.budget.send(() => op(step, 'focus'));
  await step.budget.send(() => step.page.keyboard.press(key, { signal: step.call.signal }));
}

async function selectOption(step: Step, action: ActionOf<'selectOption'>): Promise<void> {
  const option = typeof action.value === 'string' ? { label: action.value } : action.value;
  await waitReady(step, 'checkSelect', option);
  const outcome = await step.budget.send(() => op(step, 'selectOption', option));
  if (!outcome.ok) throw notActionable(outcome.reason);
}

/** Files for an upload: paths on this machine, or in-memory payloads. */
type Upload =
  | { readonly kind: 'paths'; readonly paths: readonly string[]; readonly directory: boolean }
  | { readonly kind: 'payloads'; readonly files: readonly { readonly name: string; readonly mimeType: string; readonly base64: string }[] };

/**
 * Absolute paths for `setInputFiles`, each one that exists: files, or one
 * directory alone (for a `webkitdirectory` input). A missing path, or a mix
 * the browser cannot upload, fails before anything is clicked.
 */
function resolvePaths(paths: readonly string[]): Upload & { readonly kind: 'paths' } {
  let directories = 0;
  const resolved = paths.map((file) => {
    const absolute = path.resolve(file);
    try {
      if (statSync(absolute).isDirectory()) directories += 1;
    } catch (cause) {
      throw new TestError('INVALID_ARGUMENT', `setInputFiles path does not exist or is under a directory the runner cannot search: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
    return absolute;
  });
  if (directories > 1) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: Multiple directories are not supported');
  if (directories === 1 && resolved.length > 1) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: File paths must be all files or a single directory');
  return { kind: 'paths', paths: resolved, directory: directories === 1 };
}

/**
 * Attaches files to a file input, or to a control that opens a file chooser
 * when clicked (a button over a hidden input): that one is tapped with the
 * chooser awaited, and fails `NOT_ACTIONABLE` when none opens. An empty list
 * clears the input.
 */
async function setInputFiles(step: Step, upload: Upload): Promise<void> {
  const count = upload.kind === 'paths' ? upload.paths.length : upload.files.length;
  let reason = '';
  let state: 'chooser' | 'ready' | undefined;
  await pollCondition({
    deadline: step.deadline,
    signal: step.call.signal,
    negated: false,
    evaluate: async () => {
      const checked = await op(step, 'fileInputState', count);
      if (checked.kind === 'notReady') {
        reason = checked.reason;
        return false;
      }
      if (checked.kind === 'invalid') throw new TestError('INVALID_ARGUMENT', `setInputFiles: ${checked.reason}`);
      state = checked.kind;
      return true;
    },
    onTimeout: () => notActionable(`the element cannot take the action: ${reason}`),
  });
  if (state === 'chooser') {
    const point = await actionablePoint(step, true);
    const chooser = await step.page.waitForFileChooser(() => click(step.page, step.budget, point, {}), Math.max(1, step.deadline.remaining()), step.call.signal);
    const { frameId, backendNodeId } = chooser;
    return withHandle(step, (objectId) => attach(step.budget, { page: step.page, frameId, objectId }, upload), { frameId, backendNodeId: backendNodeId ?? -1 });
  }
  await withHandle(step, (objectId) => attach(step.budget, { page: step.page, frameId: step.frameId, objectId }, upload));
}

/** Sets an upload's files on a file input: paths through the browser, payloads written in the page. */
async function attach(budget: CallBudget, input: { page: CdpPage; frameId: string; objectId: string }, upload: Upload): Promise<void> {
  if (upload.kind === 'payloads') {
    if (upload.files.length === 0) await budget.send(() => op(input, 'clearFiles'));
    else await budget.send(() => op(input, 'setFiles', upload.files));
    return;
  }
  if (upload.paths.length === 0) {
    await budget.send(() => op(input, 'clearFiles'));
    return;
  }
  const takesDirectory = await budget.send(() => op(input, 'takesDirectory'));
  if (upload.directory && !takesDirectory) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: File input does not support directories, pass individual files instead');
  if (!upload.directory && takesDirectory) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: [webkitdirectory] input requires passing a path to a directory');
  const frame = input.page.frame(input.frameId);
  if (frame === undefined) throw new EngineError('NODE_STALE', 'the frame the file input is in went away', { retryable: true });
  await budget.send(() => frame.session.send('DOM.setFileInputFiles', { files: [...upload.paths], objectId: input.objectId }));
}

/**
 * Drags the node onto another. In one document, a drag that starts on a
 * `draggable` element fires the page's HTML drag events, since pointer input
 * starts no HTML drag a page can see; anything else (an app that cancels
 * `dragstart` and follows the pointer, a target in another frame) is a
 * pointer drag. The target is measured again once the source is pressed.
 */
async function dragTo(step: Step, action: ActionOf<'dragTo'>): Promise<void> {
  const { page, budget, registry } = step;
  const otherHome = registry.lookup(action.target);
  const other: NodeTarget = { page, frameId: otherHome.frameId, registryId: otherHome.registryId, call: step.call, deadline: step.deadline };
  const targetPoint = async (): Promise<ViewportPoint> => {
    try {
      await verifyUnique(page, registry, otherHome, step.deadline, step.call.signal);
      return await actionablePoint(other, false);
    } catch (cause) {
      if (budget.sent && cause instanceof EngineError && (cause.code === 'NOT_ACTIONABLE' || cause.code === 'NODE_STALE')) {
        throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `the drop target ${cause.message.replace(/^the element /, '')}, and the source was already pressed`, { retryable: false, cause });
      }
      throw cause;
    }
  };
  let from = await actionablePoint(step, true);
  if (other.frameId === step.frameId) {
    // Over the source first, as a person starts a drag: a drop zone can show only while the source is hovered.
    await page.mouse.move(from.x, from.y);
    // The page's own drag events go to the target too: it must still be the one element the locator named.
    const to = await targetPoint();
    const offset = step.frameId === page.mainFrame ? { x: 0, y: 0 } : await page.frameOffset(step.frameId);
    if (offset === undefined) throw new EngineError('NODE_STALE', 'the frame the element is in went away', { retryable: true });
    const dragged = await budget.send(() => op(step, 'dispatchDragEvents', from.x - offset.x, from.y - offset.y, to.x - offset.x, to.y - offset.y));
    if (dragged === 'dropped' || dragged === 'refused') {
      await budget.send(() => page.mouse.move(to.x, to.y));
      return;
    }
    // Measuring the target may have scrolled the source away from where it was.
    const again = await actionablePoint(step, true);
    if (dragged === 'none') return pointerDrag(page, budget, again, targetPoint, undefined, again.x === from.x && again.y === from.y);
    from = again;
  }
  await pointerDrag(page, budget, from, targetPoint);
}

async function swipeNode(step: Step, action: ActionOf<'swipe'>): Promise<void> {
  const found = await actionableTarget(step, 'swipe');
  const box: Box | null = found.ownBox;
  if (box === null) throw notActionable('the element has no box on screen to swipe');
  await wheel(step.page, step.budget, box, action, found.point);
}

/**
 * Scrolls the node's container (or with `page`, the page, else what is under
 * the viewport's centre) to an edge, one jump and one rendered frame at a
 * time, until a jump finds it there and moves nothing: content that loads at
 * the edge after a jump's frame gets another jump.
 */
async function scrollTo(step: Step, action: ActionOf<'scrollTo'>, page: boolean): Promise<void> {
  const { edge } = action;
  if (!page) await waitReady(step, 'checkEnabled', false);
  let jumps = 0;
  let firstExtent: number | undefined;
  let grew = false;
  const frame = (): Promise<void> => step.page.evaluateMainWorld<void>(step.frameId, nextFrame).catch(() => undefined);
  // Three causes, three reasons: no jump fit the budget, the end kept moving, or the budget ended before a jump confirmed it.
  const outOfBudget = (): EngineError => {
    const done = `${jumps} ${jumps === 1 ? 'jump' : 'jumps'}`;
    const reason = jumps === 0
      ? `the budget ran out before the first jump toward the ${edge} edge`
      : grew
        ? `more content kept loading at the ${edge} edge after ${done}, until the budget ran out`
        : `the budget ran out after ${done}, before a jump confirmed the ${edge} edge`;
    return new EngineError('OPERATION_TIMEOUT', reason, { retryable: false });
  };
  for (;;) {
    if (step.budget.deadline.remaining() < MIN_JUMP_MS) throw outOfBudget();
    step.call.signal.throwIfAborted();
    const { atEdge, moved, extent } = await op(step, 'scrollToEdge', edge, page);
    // At the edge with nothing to move: nothing loaded there since the last jump's frame.
    if (atEdge && !moved) return;
    jumps += 1;
    firstExtent ??= extent;
    if (extent > firstExtent) grew = true;
    await frame();
  }
}

// --- gestures at a point, which node and point actions share ---

/** Clicks at a point with the requested modifiers, button, and consecutive click count. */
async function click(page: CdpPage, budget: CallBudget, at: ViewportPoint, options: { readonly clickCount?: number; readonly button?: MouseButton; readonly modifiers?: readonly KeyModifier[] }): Promise<void> {
  const { clickCount = 1, button = 'left', modifiers = [] } = options;
  await budget.send(() => page.mouse.click(at.x, at.y, { clickCount, button, modifiers, signal: budget.call.signal }));
}

/** Presses at a point and holds for `durationMs`, never past the call's end, and releases whatever happens. */
async function longPress(page: CdpPage, budget: CallBudget, at: ViewportPoint, durationMs = DEFAULT_LONG_PRESS_MS): Promise<void> {
  await budget.send(() => page.mouse.downAt(at.x, at.y));
  const held = Math.min(durationMs, Math.max(0, budget.deadline.remaining() - RELEASE_MARGIN_MS));
  try {
    await sleep(held, budget.call.signal);
  } finally {
    await page.mouse.up();
  }
  budget.check();
  if (held < durationMs) throw new EngineError('OPERATION_TIMEOUT', `the press was released after ${Math.round(held)}ms of ${durationMs}ms: the step's timeout ran out`, { retryable: false });
}

/**
 * Presses at `from` and drags to the point `target` answers once the button
 * is down (an app may rearrange on the press), through the midpoint so drag
 * handlers see motion before the drop; with `durationMs`, paced one move a
 * frame across it.
 */
async function pointerDrag(page: CdpPage, budget: CallBudget, from: ViewportPoint, target: () => Promise<ViewportPoint>, durationMs?: number, hovered = false): Promise<void> {
  const { mouse } = page;
  await budget.send(() => hovered ? mouse.down() : mouse.downAt(from.x, from.y));
  try {
    const to = whole(await target());
    if (durationMs === undefined) {
      const middle = whole({ x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 });
      // Chromium coalesces consecutive moves. The app must see motion before release, and the first move can start an HTML drag.
      await budget.send(() => mouse.move(middle.x, middle.y));
      await budget.send(() => Promise.all([mouse.move(to.x, to.y), mouse.up()]));
      return;
    }
    const steps = Math.max(2, Math.round(durationMs / FRAME_MS));
    const startedAt = performance.now();
    for (let index = 1; index <= steps; index += 1) {
      const due = startedAt + (durationMs * index) / steps;
      await sleep(Math.max(0, due - performance.now()), budget.call.signal);
      await budget.send(() => mouse.move(from.x + ((to.x - from.x) * index) / steps, from.y + ((to.y - from.y) * index) / steps));
    }
  } finally {
    if (mouse.holds('left')) await mouse.up();
  }
}

/** A swipe on the page itself: a wheel where the pointer is, sized by the viewport. */
async function swipeViewport(page: CdpPage, budget: CallBudget, action: { readonly direction: ScrollDirection; readonly momentum?: Momentum }): Promise<void> {
  await wheel(page, budget, await page.viewportSize(), action);
}

/** A wheel scroll at the pointer or at `point`, its distance a share of `box` by momentum. */
async function wheel(page: CdpPage, budget: CallBudget, box: { readonly width: number; readonly height: number }, action: { readonly direction: ScrollDirection; readonly momentum?: Momentum }, point?: ViewportPoint): Promise<void> {
  const { direction } = action;
  const extent = direction === 'up' || direction === 'down' ? box.height : box.width;
  const distance = Math.max(1, Math.round(extent * WHEEL_SHARE[action.momentum ?? 'none']));
  const [deltaX, deltaY] = direction === 'down' ? [0, distance] : direction === 'up' ? [0, -distance] : direction === 'right' ? [distance, 0] : [-distance, 0];
  await budget.send(() => point === undefined
    ? page.mouse.wheel(deltaX, deltaY)
    : page.mouse.wheelAt(point.x, point.y, deltaX, deltaY));
  // Chromium acknowledges the wheel before the compositor updates the document.
  await page.evaluateMainWorld<void>(page.mainFrame, nextFrame).catch(() => undefined);
}
