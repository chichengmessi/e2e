/**
 * The waits before an action: until the node can take it, and for a pointer
 * action the point to send it to, moved from the node's own document into
 * the page's viewport through the frames between. Every check runs in the
 * node's document, in the page's own world, where the reader's records of
 * closed shadow roots and modal dialogs are.
 */

import { EngineError, pollCondition, type Deadline, type EngineCall, type ViewportPoint } from '@e2e-dev/core/engine';
import { notActionable, stale } from './errors.ts';
import { activeUnder, type NodeOps, type Readiness, type ScrollAlign } from './in-page/node-ops.ts';
import { newObjectGroup, type CdpPage } from './page.ts';

/** A box in CSS pixels. */
export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** One node an action works on: the page, the frame whose document holds it, its reader id there, and the wait's deadline. */
export interface NodeTarget {
  readonly page: CdpPage;
  readonly frameId: string;
  readonly registryId: string;
  readonly call: EngineCall;
  readonly deadline: Deadline;
}

/** Where a pointer action goes: the point in the page's viewport, and the element's own box in its document (null when only a label draws it). */
export interface ActionableTarget {
  readonly point: ViewportPoint;
  readonly ownBox: Box | null;
}

/** The checks `waitReady` runs: the `NodeOps` that answer `Readiness`. */
type ReadinessCheck = { [K in keyof NodeOps]: ReturnType<NodeOps[K]> extends Readiness ? K : never }[keyof NodeOps];

/** Runs one of `NodeOps` on the target's node. */
export function op<K extends keyof NodeOps>(
  target: Pick<NodeTarget, 'page' | 'frameId' | 'registryId'> | { readonly page: CdpPage; readonly frameId: string; readonly objectId: string },
  name: K,
  ...args: Parameters<NodeOps[K]>
): Promise<Awaited<ReturnType<NodeOps[K]>>> {
  return 'objectId' in target
    ? target.page.callNodeOp(target.frameId, target.objectId, name, args)
    : target.page.callRegistryOp(target.frameId, target.registryId, name, args);
}

/** What a page read answers once the wait it ran for ended. */
const ENDED = Symbol('ended');

/**
 * A page read raced against the wait's deadline: one that would end past it
 * (a stability check that waits for frames a background tab never renders)
 * leaves the wait to report what it waited for.
 */
async function beforeDeadline<T>(target: NodeTarget, read: Promise<T>): Promise<T | typeof ENDED> {
  read.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<typeof ENDED>((resolve) => {
        timer = setTimeout(() => resolve(ENDED), Math.max(1, target.deadline.remaining()));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Waits until a page-side check passes, for actions that need no point. Gives up with the check's last reason at the deadline, or at once on a final refusal. */
export async function waitReady<K extends ReadinessCheck>(target: NodeTarget, check: K, ...args: Parameters<NodeOps[K]>): Promise<void> {
  let reason = '';
  await pollCondition({
    deadline: target.deadline,
    signal: target.call.signal,
    negated: false,
    evaluate: async () => {
      const state = (await op(target, check, ...args)) as Readiness;
      if (state.ok) return true;
      if (state.final === true) throw notActionable(`the element cannot take the action: ${state.reason}`);
      reason = state.reason;
      return false;
    },
    onTimeout: () => notActionable(`the element cannot take the action: ${reason}`),
  });
}

/** Where a pointer action scrolls a covered element on each retry, in turn. */
const RETRY_ALIGNS: readonly ScrollAlign[] = ['end', 'center', 'start'];

/** Rounds a point to whole CSS pixels: Chromium truncates fractional pointer coordinates. */
export function whole(point: ViewportPoint): ViewportPoint {
  return { x: Math.round(point.x), y: Math.round(point.y) };
}

/**
 * Where a point of a frame's viewport is in the page's, and whether a click
 * there reaches through every iframe on the way. Stale when a frame on the
 * way went away.
 */
async function toPage(page: CdpPage, frameId: string, point: ViewportPoint): Promise<{ readonly point: ViewportPoint; readonly hit: boolean }> {
  if (frameId === page.mainFrame) return { point, hit: true };
  const offset = await page.frameOffset(frameId, point);
  if (offset === undefined) throw stale('the frame the element is in went away');
  return { point: { x: point.x + offset.x, y: point.y + offset.y }, hit: offset.hit };
}

/**
 * Waits until the node can take a pointer action, then returns the point to
 * send it to in the page's viewport: in the document, enabled when `enabled`
 * asks, scrolled into view, laid out with a box that holds still for a
 * frame, still enabled then, and the topmost thing at its centre (or a label
 * for it), through every frame around it. After each read where something
 * covered it, it is scrolled to the end, the centre, then the start of the
 * view in turn, as Playwright retries, to clear sticky chrome at an edge.
 * A swipe uses the current box without waiting for stability.
 */
export async function actionableTarget(target: NodeTarget, enabled: boolean | 'swipe'): Promise<ActionableTarget> {
  let reason = 'it never became actionable';
  let found: ActionableTarget | undefined;
  let covered = false;
  let retries = 0;
  const probe = async (): Promise<ActionableTarget | string> => {
    const align = covered ? RETRY_ALIGNS[retries++ % RETRY_ALIGNS.length] : undefined;
    covered = false;
    const alignment = align === undefined ? [] as const : [align] as const;
    const check = enabled === 'swipe' ? op(target, 'swipeBox', ...alignment) : op(target, 'probeActionable', enabled, ...alignment);
    const checked = await beforeDeadline(target, check);
    if (checked === ENDED || target.call.signal.aborted) return reason;
    if (!checked.ok) {
      covered = checked.covered === true;
      return checked.reason;
    }
    const placed = await toPage(target.page, target.frameId, checked.point);
    if (!placed.hit) {
      covered = true;
      return 'the frame it is in is hidden, or something covers the frame there';
    }
    return { point: whole(placed.point), ownBox: checked.ownBox };
  };
  await pollCondition({
    deadline: target.deadline,
    signal: target.call.signal,
    negated: false,
    evaluate: async () => {
      const answer = await probe();
      if (typeof answer === 'string') {
        reason = answer;
        return false;
      }
      found = answer;
      return true;
    },
    onTimeout: () => notActionable(`the element cannot take the action: ${reason}`),
  });
  if (found === undefined) throw notActionable(`the element cannot take the action: ${reason}`);
  return found;
}

/** The point `actionableTarget` finds. */
export async function actionablePoint(target: NodeTarget, enabled: boolean): Promise<ViewportPoint> {
  return (await actionableTarget(target, enabled)).point;
}

/**
 * The focused element of a frame's document, through open and recorded
 * closed shadow roots; none when focus is on the page itself or in a frame
 * inside it, whose own document answers, or when the document does not hold
 * focus at all: a sibling frame focus left keeps its `activeElement`.
 */
const FOCUSED = `function () {
  if (!document.hasFocus()) return undefined;
  const activeUnder = ${activeUnder.toString()};
  const active = activeUnder(document);
  if (active === null || active === document.body || active === document.documentElement) return undefined;
  if (active.tagName === 'IFRAME' || active.tagName === 'FRAME') return undefined;
  return active;
}`;

/** A focused element's handle in its frame's own world. */
interface FocusedHandle {
  readonly frameId: string;
  readonly objectId: string;
}

/** The element that holds keyboard focus, as a handle in its frame's own world, in `objectGroup`; undefined when focus is on no element of any frame. Every other frame's answer is released. */
async function focusedElement(page: CdpPage, objectGroup: string): Promise<FocusedHandle | undefined> {
  const answers = await Promise.all(
    page
      .frames()
      .filter((frame) => frame.mainWorldId !== undefined)
      .map(async (frame) => {
        try {
          const result = await page.callFunction(frame.frameId, FOCUSED, [], { returnByValue: false, objectGroup });
          return result.objectId === undefined ? undefined : { frameId: frame.frameId, session: frame.session, objectId: result.objectId };
        } catch {
          // A frame that navigated or went away under the read holds no focus to type into.
          return undefined;
        }
      }),
  );
  const found = answers.find((answer) => answer !== undefined);
  for (const answer of answers) if (answer !== undefined && answer !== found) page.releaseObject(answer.session, answer.objectId);
  return found === undefined ? undefined : { frameId: found.frameId, objectId: found.objectId };
}

/**
 * Refuses typing when nothing that takes keystrokes has focus, in any frame
 * of the page: keys sent to a document body are accepted by the browser and
 * lost. A text field, an editing host, or any element the app made focusable
 * (a canvas, a widget with key handlers) takes them. Answers the focused
 * element, as a handle in `objectGroup`; a refusal releases it.
 */
export async function requireEditableFocus(page: CdpPage, objectGroup: string = newObjectGroup()): Promise<FocusedHandle> {
  const focused = await focusedElement(page, objectGroup);
  if (focused === undefined) throw noEditableFocus();
  try {
    if (await page.callNodeOp(focused.frameId, focused.objectId, 'takesText', [])) return focused;
  } catch (cause) {
    page.releaseGroup(focused.frameId, objectGroup);
    throw cause;
  }
  page.releaseGroup(focused.frameId, objectGroup);
  throw noEditableFocus();
}

/** The refusal to type with nothing that takes keystrokes focused. */
function noEditableFocus(): EngineError {
  return new EngineError('NOT_ACTIONABLE', 'nothing that takes keystrokes has focus: the typed text would reach no field. Tap the field first, or type into a listed input by id.', { retryable: false });
}
