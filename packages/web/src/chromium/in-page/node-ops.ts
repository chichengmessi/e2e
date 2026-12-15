import type { ClockHost } from '../../clock.ts';

/** Whether a node can take an action now. `final` marks a refusal no wait changes, such as the wrong kind of element. */
export type Readiness = { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly final?: true };

/** The option `selectOption` names: by label (the default), value, or position. */
export interface WantedOption {
  readonly label?: string;
  readonly value?: string;
  readonly index?: number;
}

/** Where a scroll into view puts the element along both axes. */
export type ScrollAlign = 'start' | 'center' | 'end';

/** Result of `probeActionable`: the viewport point and the element's own box (null when drawn only by a label), or why it cannot be acted on yet. */
type ActionableProbe =
  | {
      readonly ok: true;
      readonly point: { readonly x: number; readonly y: number };
      readonly ownBox: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
    }
  | { readonly ok: false; readonly reason: string; readonly covered?: true };

/** Outcome of a combined `fillValue` operation on an editable element. */
type FillOutcome =
  | { readonly kind: 'set'; readonly result: Readiness }
  | { readonly kind: 'inserted' }
  | { readonly kind: 'type' }
  | { readonly kind: 'lostFocus' };

/** Outcome of checking a control before toggling its checked state. */
type CheckState = { readonly kind: 'none' | 'already' | 'radio' | 'toggle' };

/** Outcome of checking a node for `setInputFiles`. */
type FileInputState =
  | { readonly kind: 'chooser' }
  | { readonly kind: 'notReady'; readonly reason: string }
  | { readonly kind: 'invalid'; readonly reason: string }
  | { readonly kind: 'ready' };

/** Every operation `nodeOp` runs, by name. A text node acts through its element. */
export interface NodeOps {
  isVisible(): boolean;
  isHidden(): boolean;
  isEditable(): boolean;
  clear(): FillOutcome;
  activeUnder(): Element | null;
  dispatchDragEvents(fromX: number, fromY: number, toX: number, toY: number): 'none' | 'cancelled' | 'dropped' | 'refused';
  followLabel(): Element | null;
  checkControlEnabled(): Readiness;
  readCheckedAsLeft(): boolean | null;
  takesDirectory(): boolean;
  setFiles(files: readonly { readonly name: string; readonly mimeType: string; readonly base64: string }[], inDocument?: boolean): void;
  /** In the document. */
  checkConnected(): Readiness;
  /** In the document, visible, and enabled when `enabled` asks. */
  checkEnabled(enabled: boolean): Readiness;
  /** Whether a click at the viewport point lands on the element, a node inside it, or a label for it. */
  hitTest(x: number, y: number): Readiness;
  /** Scrolls the element to `block` along both axes (the viewport's centre by default), or the label that draws it (see `stableBox`). */
  scrollIntoView(block?: ScrollAlign): void;
  /** Focuses the element: `held` when it holds focus after, `moved` when the app sent focus elsewhere, `none` when it cannot take focus and focus stayed where it was. */
  focus(): 'held' | 'moved' | 'none';
  blur(): void;
  /** A text field or editing host that is enabled and not read-only. */
  checkEditable(): Readiness;
  /**
   * Sets the value of an input that takes no typed text, with its input and
   * change events; null when the value is to be typed instead.
   */
  setValue(value: string): Readiness | null;
  /** Focuses the element and selects its whole content; false when the app moved focus away. */
  selectContents(): boolean;
  /**
   * Replaces the selection in the focused node with `text` the way an IME or
   * a paste does: `beforeinput` and `input`, no key events. False when the
   * browser refused, so the caller types the text instead.
   */
  insertText(text: string): boolean;
  /** A checkbox's or radio's checked state, or `aria-checked` on a role that has one; null when it has none (a toggle button's `aria-pressed` is not a checked state, as on the web). */
  readChecked(): boolean | null;
  /** A `<select>` that is enabled and holds the option, enabled. */
  checkSelect(wanted: WantedOption): Readiness;
  selectOption(wanted: WantedOption): Readiness;
  /** Empties a file input, with its input and change events. */
  clearFiles(inDocument?: boolean): void;
  /** A native radio: one a click never clears. A custom one clears if its app says so. */
  isNativeRadio(): boolean;
  /** Whether the node, the focused element, takes typed text, typed keys as a widget's typeahead, or keys the app handles itself. */
  takesText(): boolean;
  /** How much of the element's box is inside the window, past what its scrolling ancestors clip. */
  viewportIntersection(): { readonly intersects: boolean; readonly ratio: number };
  /** The element's first box with an area, in its document's viewport; null when it lays out none. */
  box(): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
  /**
   * The box a pointer action aims at: the element's `box`, else, for a
   * checkbox or radio with no box that a label of its own draws, the
   * one-pixel box at that label's centre, which a click reaches the control
   * through. Compare the bounding rect and aim point across a frame, or
   * two rendered frames after scrolling, animation, or a layout change.
   */
  stableBox(): Promise<{ readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null; readonly moving: boolean }>;
  /**
   * Scrolls the element to the viewport's centre unless its whole box is in
   * view already. Whether the element lays out a box, one of no size
   * included; an element that lays out none (`display: none`) is not scrolled.
   * With `label`, a checkbox or radio a label draws (see `stableBox`) scrolls
   * that label into view instead.
   */
  scrollIntoViewIfNeeded(label?: boolean): boolean;
  /** Selects the whole content of the element, which holds focus: a field's value, or an editing host's text. False, with nothing selected, when the element takes no text (focus fell back to the page) or is a frame, whose content is another document's. */
  selectAll(): boolean;
  /**
   * Scrolls by a distance the element's scroll container along that axis:
   * the element when it scrolls, else its nearest ancestor that does, else
   * the document. Whether anything moved.
   */
  scrollBy(dx: number, dy: number): { readonly moved: boolean };
  /** Scrolls the element's container to an edge, as far as it goes: whether it is there now, whether this jump moved it, and the container's scroll extent along the axis. */
  scrollToEdge(edge: 'top' | 'bottom' | 'left' | 'right', fromCenter?: boolean): { readonly atEdge: boolean; readonly moved: boolean; readonly extent: number };
  /**
   * Checks enabled/visible, scrolls into view (only if needed, or to `align`
   * after something covered it), waits for a stable box, re-checks enabled,
   * clips to the document viewport, and hit-tests in one call.
   */
  probeActionable(enabled: boolean, align?: ScrollAlign): Promise<ActionableProbe>;
  /** A wheel needs a hit point but does not press the element. */
  swipeBox(align?: ScrollAlign): ActionableProbe;
  /** Runs `setValue`, else `selectContents` + `insertText`, in one call. */
  fillValue(value: string): FillOutcome;
  /** Reads checked state and native-radio refusal for `check`/`uncheck` in one call. */
  checkState(want: boolean): CheckState;
  /** Checks whether a node is a file chooser trigger, a busy file input, an invalid file input, or ready for `count` files. */
  fileInputState(count: number): FileInputState;
}

/** Runs one of `NodeOps` on `node`. */
export function nodeOp<K extends keyof NodeOps>(node: Node, name: K, args: Parameters<NodeOps[K]>): ReturnType<NodeOps[K]> {
  const owner = node instanceof Document ? node.documentElement : node instanceof Element ? node : node.parentElement;
  /**
   * The size of the node's window, scrollbars aside, read from the scrolling
   * element: a page may redefine `innerWidth` and `innerHeight` in its own
   * world, where these run. Falls back to them only when there is no such
   * element yet.
   */
  const viewport = (): Element | null => (owner ?? node).ownerDocument?.scrollingElement ?? (node instanceof Document ? node.scrollingElement : null);
  const viewWidth = (): number => viewport()?.clientWidth ?? innerWidth;
  const viewHeight = (): number => viewport()?.clientHeight ?? innerHeight;
  const TEXT_INPUT_TYPES = new Set(['', 'text', 'password', 'email', 'search', 'tel', 'url', 'number']);
  /** Input types whose value is set rather than typed. */
  const SET_VALUE_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range']);
  /** Roles whose `aria-checked` is a checked state, as the web reads them. */
  const CHECKED_ROLES = new Set(['checkbox', 'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'switch', 'treeitem']);
  /** Widgets that take typed keys as typeahead: a key moves to the item it starts. */
  const TYPEAHEAD_ROLES = new Set(['listbox', 'option', 'tree', 'treeitem', 'menu', 'menubar', 'menuitem', 'combobox', 'grid', 'gridcell', 'radiogroup', 'tablist', 'tab']);
  /** Of those, the ones that also take typed text: digits a key at a time. */
  const TYPED_PICKER_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week']);
  /** What a click inside a label presses instead of the label's own control. */
  const INTERACTIVE = 'a,button,input,select,textarea,summary,[contenteditable],[role="button"],[role="link"]';
  /**
   * What a field action on a node inside a label acts on itself, not
   * retargeted to the label's control: Playwright's follow-label list, which
   * differs from `INTERACTIVE` on purpose (a contenteditable is checked by
   * `isContentEditable`, which covers its descendants too).
   */
  const FOLLOW_LABEL_STOPS = 'a, input, textarea, button, select, [role=link], [role=button], [role=checkbox], [role=switch], [role=radio]';
  /** The node's element. A node the document dropped fails as one: the harness locates it again, where a reason would only wait out the deadline. */
  const live = (): Element => {
    if (owner?.isConnected !== true) throw new Error('Node is detached: it is no longer in the document');
    return owner;
  };
  /**
   * The file input to give files to, read again right before they are given:
   * the click that opened a file chooser can run a handler that makes the
   * input a text one, which would take no files and still fire its events.
   * An input the test named must still be in the document, as for any other
   * action. A chooser's input need not be (`inDocument` false): the app can
   * make one and click it without placing it, as DOM.setFileInputFiles allows.
   */
  const fileInput = (inDocument: boolean): HTMLInputElement => {
    if (inDocument) live();
    if (owner instanceof HTMLInputElement && owner.type === 'file') return owner;
    throw new Error(`the input no longer takes files: it is ${owner instanceof HTMLInputElement ? `a ${owner.type} input` : owner === null ? 'no element' : `a <${owner.tagName.toLowerCase()}>`}`);
  };
  /** An input's type as the browser reads it (an unknown type is `text`); another element's type attribute. */
  const typeOf = (target: Element): string => (target instanceof HTMLInputElement ? target.type : (target.getAttribute('type') ?? '').toLowerCase());
  /**
   * The nearest element matching `selector`, from `target` up the tree it is
   * drawn in, as Chromium's tree reads it: a slotted element's slot, and the
   * host of each shadow root (`closest` stops at a root and skips the slot).
   */
  const above = (target: Element, selector: string): Element | null => {
    for (let at: Element | null = target; at !== null; at = flatParent(at)) {
      if (at.matches(selector)) return at;
    }
    return null;
  };
  /**
   * Whether the element is disabled, as Chromium's tree and Playwright read
   * it: its nearest form control's :disabled (a disabled fieldset disables its
   * controls, not a link in it), or the nearest aria-disabled attribute above
   * it saying true (a nearer aria-disabled="false" enables it again).
   */
  const isDisabled = (target: Element): boolean => {
    const control = target.closest('button, input, select, textarea, option, optgroup');
    if (control?.matches(':disabled') === true) return true;
    return above(target, '[aria-disabled]')?.getAttribute('aria-disabled')?.toLowerCase() === 'true';
  };
  const closedRoots = (globalThis as Record<symbol, (WeakMap<Element, ShadowRoot> & { readonly count?: number }) | undefined>)[Symbol.for('e2e.closedShadowRoots')];
  const modalOrder = (globalThis as Record<symbol, WeakMap<Element, number> | undefined>)[Symbol.for('e2e.modalDialogOrder')];
  const hasClosedRoots = closedRoots !== undefined && closedRoots.count !== 0;
  const shadowOf = (el: Element): ShadowRoot | null => el.shadowRoot ?? (hasClosedRoots ? closedRoots.get(el) ?? null : null);
  /** An element's parent in the flat tree: its slot (open or tracked closed shadow root), parentElement, or shadow host. */
  const flatParent = (at: Element): Element | null => {
    if (at.assignedSlot != null) return at.assignedSlot;
    if (at.parentElement !== null) {
      const closed = hasClosedRoots ? closedRoots.get(at.parentElement) : undefined;
      if (closed !== undefined && typeof closed.querySelectorAll === 'function') {
        const wanted = at.getAttribute('slot') ?? '';
        for (const slot of closed.querySelectorAll('slot')) {
          if (!(slot instanceof HTMLSlotElement)) continue;
          if (closed.slotAssignment === 'manual') {
            if (slot.assignedElements().includes(at)) return slot;
          } else if ((slot.getAttribute('name') ?? '') === wanted) {
            return slot;
          }
        }
      }
      return at.parentElement;
    }
    const root = at.getRootNode();
    return root instanceof ShadowRoot ? root.host : null;
  };  /** The first rect with an area, as a box. */
  const firstArea = (rects: readonly DOMRect[]): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null => {
    for (const rect of rects) if (rect.width > 0 && rect.height > 0) return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    return null;
  };
  /** Where an element with display: contents shows: the first box its content lays out; null for any other element. */
  const contentsBox = (element: Element): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null => {
    if (element.getClientRects().length > 0 || getComputedStyle(element).display !== 'contents') return null;
    const range = element.ownerDocument.createRange();
    range.selectNodeContents(element);
    return firstArea(Array.from(range.getClientRects()));
  };
  /** The element a scroll moves into view for `target`: itself, or for one with display: contents (no box of its own), its nearest ancestor that lays one out. */
  const laidOut = (target: Element): Element => {
    if (target.getClientRects().length > 0 || getComputedStyle(target).display !== 'contents') return target;
    for (let at = flatParent(target); at !== null; at = flatParent(at)) if (at.getClientRects().length > 0) return at;
    return target;
  };

  const openModalDialogsIn = (root: Document | ShadowRoot, found: Element[] = []): Element[] => {
    if (typeof root.querySelectorAll === 'function') {
      try {
        for (const el of root.querySelectorAll('dialog:modal')) {
          if (el.localName === 'dialog' && el.matches('dialog:modal')) found.push(el);
        }
      } catch {
        // A browser without `:modal` support leaves no modal dialog to block on.
      }
    }
    const elements = typeof (root as Document).getElementsByTagName === 'function' ? (root as Document).getElementsByTagName('*') : typeof root.querySelectorAll === 'function' ? root.querySelectorAll('*') : [];
    for (let i = 0; i < elements.length; i += 1) {
      const el = elements[i]!;
      const shadow = shadowOf(el);
      if (shadow !== null) openModalDialogsIn(shadow, found);
    }
    return found;
  };
  /** The innermost element at a point, including tracked closed roots. */
  const deepAt = (doc: Document, x: number, y: number): Element | null => {
    if (typeof doc.elementFromPoint !== 'function') return null;
    let hit = doc.elementFromPoint(x, y);
    const visited = new Set<Element>();
    while (hit !== null && !visited.has(hit)) {
      visited.add(hit);
      const shadow = shadowOf(hit);
      if (shadow === null || typeof shadow.elementFromPoint !== 'function') break;
      const inner = shadow.elementFromPoint(x, y);
      if (inner === null || inner === hit) break;
      hit = inner;
    }
    return hit;
  };
  const modalAncestorsAt = (doc: Document, open: ReadonlySet<Element>, x: number, y: number): { readonly hit: Element; readonly ancestors: readonly Element[] } | undefined => {
    const hit = deepAt(doc, x, y);
    if (hit === null) return undefined;
    const ancestors: Element[] = [];
    for (let at: Element | null = hit; at !== null; at = flatParent(at)) {
      if (open.has(at)) ancestors.push(at);
    }
    return ancestors.length > 0 ? { hit, ancestors } : undefined;
  };
  const hitTopModalIn = (doc: Document, open: ReadonlySet<Element>, dialogs: readonly Element[]): { readonly definite?: Element; readonly nested?: Element } => {
    let nestedCandidate: Element | undefined;
    let nestedConsistent = true;
    const probeAt = (x: number, y: number): Element | undefined => {
      const res = modalAncestorsAt(doc, open, x, y);
      if (res === undefined) return undefined;
      // Only one open modal contains the hit: inert lower modals cannot be hit, so this modal is guaranteed topmost.
      if (res.ancestors.length === 1) return res.ancestors[0];
      // For nested modals, hitting the inner dialog outside its own border box means we hit its `::backdrop`, which
      // only the topmost modal receives.
      const innermost = res.ancestors[0]!;
      if (res.hit === innermost && typeof innermost.getBoundingClientRect === 'function') {
        const rect = innermost.getBoundingClientRect();
        if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) return innermost;
      }
      // Track a consistent innermost nested modal as a fallback for full-viewport unrecorded `show-modal` dialogs,
      // without overriding complete recorded `modalOrder` (an enclosing modal opened last can leave inner hits live).
      if (nestedCandidate === undefined) nestedCandidate = innermost;
      else if (nestedCandidate !== innermost) nestedConsistent = false;
      return undefined;
    };
    const fromViewport = probeAt(0, 0) ?? probeAt(Math.floor(viewWidth() / 2), Math.floor(viewHeight() / 2));
    if (fromViewport !== undefined) return { definite: fromViewport };
    for (const dialog of dialogs) {
      if (typeof dialog.getBoundingClientRect !== 'function') continue;
      const rect = dialog.getBoundingClientRect();
      const left = Math.max(0, rect.left);
      const topEdge = Math.max(0, rect.top);
      const right = Math.min(viewWidth(), rect.right);
      const bottom = Math.min(viewHeight(), rect.bottom);
      if (right <= left || bottom <= topEdge) continue;
      const hit = probeAt(Math.floor((left + right) / 2), Math.floor((topEdge + bottom) / 2)) ?? probeAt(Math.floor(left + 1), Math.floor(topEdge + 1));
      if (hit !== undefined) return { definite: hit };
    }
    return nestedConsistent && nestedCandidate !== undefined ? { nested: nestedCandidate } : {};
  };
  const topModalIn = (doc: Document, dialogs: readonly Element[]): Element | undefined => {
    if (dialogs.length <= 1) return dialogs[0];
    const open = new Set(dialogs);
    // Prefer an unambiguous native top-layer hit-test first: it reflects completed top-layer insertion even for
    // `show-modal` invokers or reentrant `beforetoggle` handlers.
    const hit = hitTopModalIn(doc, open, dialogs);
    if (hit.definite !== undefined) return hit.definite;
    // Next, use recorded showModal() order when every open modal has one: a nested dialog opened before its enclosing
    // dialog can still hold focus or cover the viewport even though the outer dialog is topmost in the top layer.
    let top: Element | undefined;
    let topOrder = 0;
    let complete = true;
    for (const dialog of dialogs) {
      const order = modalOrder?.get(dialog);
      if (order === undefined) {
        complete = false;
        break;
      }
      if (order > topOrder) {
        top = dialog;
        topOrder = order;
      }
    }
    if (complete && top !== undefined) return top;
    // Fall back to focus only when focus sits inside a single open modal: if multiple nested modals contain focus and
    // neither an unambiguous hit nor a complete order disambiguated them, fall back to a consistent nested hit.
    let active = doc.activeElement;
    while (active !== null) {
      const inner = shadowOf(active)?.activeElement ?? null;
      if (inner === null) break;
      active = inner;
    }
    const focusedModals: Element[] = [];
    for (let at: Element | null = active; at !== null; at = flatParent(at)) {
      if (open.has(at)) focusedModals.push(at);
    }
    if (focusedModals.length === 1) return focusedModals[0];
    return hit.nested;
  };
  // Compute modal state at most once per `nodeOp` invocation so repeated checks inside one op do not re-scan the DOM.
  let modalState: { readonly doc: Document; readonly hasModals: boolean; readonly topModal: Element | undefined } | undefined;
  const resolveModalState = (doc: Document): { readonly hasModals: boolean; readonly topModal: Element | undefined } => {
    if (modalState !== undefined && modalState.doc === doc) return modalState;
    const modals = openModalDialogsIn(doc);
    modalState = { doc, hasModals: modals.length > 0, topModal: modals.length > 0 ? topModalIn(doc, modals) : undefined };
    return modalState;
  };
  /**
   * Whether an `inert` attribute or an open modal `<dialog>` blocks the
   * element in the tree as rendered: through the slot it is assigned to and
   * the shadow host of each root it sits in. The topmost modal dialog is in
   * the top layer, out of reach of an `inert` above it (though not of its own),
   * and makes everything outside it - including lower modal dialogs - inert.
   */
  const isInert = (target: Element): boolean => {
    const { hasModals, topModal } = resolveModalState(target.ownerDocument);
    for (let at: Element | null = target; at !== null; at = flatParent(at)) {
      if (at.hasAttribute('inert')) return true;
      if (hasModals) {
        // Only the resolved topmost modal stays live; if multiple open modals cannot be ordered by any signal,
        // conservatively treat them as inert so actions never mutate a lower modal behind an undecided top modal.
        if (topModal !== undefined && at === topModal) return false;
      } else if (at.matches('dialog:modal')) {
        return false;
      }
    }
    return hasModals;
  };
  const holdsFocus = (target: Element): boolean => {
    const root = target.getRootNode();
    return (root instanceof Document || root instanceof ShadowRoot) && root.activeElement === target;
  };
  /**
   * The index of the option `wanted` names, or a reason it cannot be chosen. A
   * label matches an option's label, which is its text unless it has a label
   * attribute: then its text never matches, as on the web.
   */
  const findOption = (select: HTMLSelectElement, wanted: WantedOption): { readonly index: number } | Readiness => {
    const options = [...select.options];
    const byLabel = options.findIndex((option) => option.label === wanted.label);
    let index: number;
    if (wanted.index !== undefined) index = wanted.index >= 0 && wanted.index < options.length ? wanted.index : -1;
    else if (wanted.value !== undefined) index = options.findIndex((option) => option.value === wanted.value);
    else index = byLabel >= 0 ? byLabel : options.findIndex((option) => !option.hasAttribute('label') && option.text.trim() === wanted.label);
    const option = options[index];
    if (option === undefined) {
      const byValue = wanted.label !== undefined && options.some((each) => each.value === wanted.label) ? `; an option has the value ${JSON.stringify(wanted.label)}: pass { value: ${JSON.stringify(wanted.label)} }` : '';
      return { ok: false, reason: `no option matches ${JSON.stringify(wanted)}; the options are ${options.map((each) => JSON.stringify(each.label)).join(', ')}${byValue}` };
    }
    // :disabled covers an option a disabled group holds.
    if (option.matches(':disabled')) return { ok: false, reason: `option being selected is not enabled: ${JSON.stringify(option.label)} is disabled` };
    return { index };
  };
  /**
   * The element a field action works on: the node, or, for a node inside a
   * label that is no control itself (the label's own text), the label's
   * control, as Playwright's follow-label retargeting does for web(). Read
   * once, by `followLabel`: the checks and the writes after it take the
   * control's own node, so a label that comes to name another control in
   * between cannot send the write past the checks.
   */
  const labelled = (): Element => {
    const element = live();
    if (element.matches(FOLLOW_LABEL_STOPS) || (element instanceof HTMLElement && element.isContentEditable)) return element;
    return element.closest('label')?.control ?? element;
  };
  /** The editing host an element in a contenteditable sits in, which takes focus for it: the element itself otherwise. */
  const editingHost = (target: Element): Element => {
    let host = target;
    if (target instanceof HTMLElement && target.isContentEditable) while (host.parentElement?.isContentEditable === true) host = host.parentElement;
    return host;
  };
  const fire = (target: Element): void => {
    // The page may have replaced its global `Event`: the document still makes native events, whose prototype names the real constructor.
    const NativeEvent: typeof Event = typeof Event === 'function' ? Event : Object.getPrototypeOf(target.ownerDocument.createEvent('Event')).constructor;
    target.dispatchEvent(new NativeEvent('input', { bubbles: true, composed: true }));
    target.dispatchEvent(new NativeEvent('change', { bubbles: true }));
  };
  /** Hit-test `element` at `(x, y)` from the document down through open and closed shadow roots. */
  const hitTestFor = (element: Element, x: number, y: number): Readiness => {
    const hit = deepAt(element.ownerDocument, x, y);
    if (hit === null) return { ok: false, reason: 'its centre is outside the window' };
    // A part of a button or link is pressed through it, as Playwright retargets one: a hit on the control (its
    // part may have pointer-events: none) reaches the part too. A field is never retargeted.
    const control = element.matches('input, textarea, select') ? element : (element.closest('button, [role=button], a, [role=link]') ?? element);
    // Walk up from the hit through slots, parents, and shadow hosts: Node.contains stops at a slot and a shadow root.
    for (let at: Element | null = hit; at !== null; at = flatParent(at)) {
      if (at === element || at === control) return { ok: true };
    }
    // A click inside the label of the element reaches it, unless it presses another control the label holds, including
    // interactive controls inside shadow roots within the label.
    for (let at: Element | null = hit; at !== null; at = flatParent(at)) {
      if (at instanceof HTMLLabelElement) {
        if (at.control === element) return { ok: true };
        break;
      }
      if (at.matches(INTERACTIVE)) break;
    }
    return { ok: false, reason: `another element (${hit.tagName.toLowerCase()}${hit.id === '' ? '' : `#${hit.id}`}) would receive the click` };
  };
  /** Whether `element` is a checkbox or radio hidden or visually clipped away (such as `display: none` or `.sr-only`). */
  const isClippedHiddenCheckbox = (element: Element): element is HTMLInputElement => {
    if (!(element instanceof HTMLInputElement) || (element.type !== 'checkbox' && element.type !== 'radio')) return false;
    const own = element.getBoundingClientRect();
    if (own.width <= 0 || own.height <= 0) return true;
    const style = getComputedStyle(element);
    return (
      style.clip === 'rect(0px, 0px, 0px, 0px)' ||
      style.clip === 'rect(0px 0px 0px 0px)' ||
      /^inset\(\s*(?:50%|100%)\s*\)$/.test(style.clipPath ?? '') ||
      (own.width <= 1 && own.height <= 1 && (style.overflow === 'hidden' || style.overflow === 'clip' || style.overflowX === 'hidden' || style.overflowX === 'clip'))
    );
  };
  const visibleLabels = (element: HTMLInputElement): HTMLLabelElement[] => {
    const found: HTMLLabelElement[] = [];
    for (const label of element.labels ?? []) {
      if (!label.checkVisibility({ visibilityProperty: true })) continue;
      const box = label.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) found.push(label);
    }
    return found;
  };
  /** Picks a whole-pixel viewport point inside `label` whose deep hit-test activates `element` without hitting an interactive descendant. */
  const verifiedLabelPoint = (element: HTMLInputElement, label: HTMLLabelElement): { readonly x: number; readonly y: number } | null => {
    if (typeof element.ownerDocument.elementFromPoint !== 'function') return null;
    const rect = label.getBoundingClientRect();
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(viewWidth(), rect.right);
    const bottom = Math.min(viewHeight(), rect.bottom);
    if (right <= left || bottom <= top) return null;
    const width = right - left;
    const height = bottom - top;
    const clampX = (value: number): number => Math.min(Math.floor(right - 0.001), Math.max(Math.ceil(left), Math.round(value)));
    const clampY = (value: number): number => Math.min(Math.floor(bottom - 0.001), Math.max(Math.ceil(top), Math.round(value)));
    const cx = clampX(left + width / 2);
    const cy = clampY(top + height / 2);
    const candidates: readonly (readonly [number, number])[] = [
      [cx, cy],
      [clampX(left + width * 0.25), cy],
      [clampX(left + width * 0.75), cy],
      [clampX(left + 2), cy],
      [clampX(right - 2), cy],
      [cx, clampY(top + 2)],
      [cx, clampY(bottom - 2)],
    ];
    const seen = new Set<string>();
    for (const [x, y] of candidates) {
      const key = `${x},${y}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (hitTestFor(element, x, y).ok) return { x, y };
    }
    return null;
  };
  /** Whether the element's own viewport-clipped center already activates `element` or its label. */
  const ownPointReachable = (element: HTMLInputElement, own: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }): boolean => {
    if (typeof element.ownerDocument.elementFromPoint !== 'function') return false;
    const left = Math.max(0, own.x);
    const top = Math.max(0, own.y);
    const right = Math.min(viewWidth(), own.x + own.width);
    const bottom = Math.min(viewHeight(), own.y + own.height);
    if (right <= left || bottom <= top) return false;
    return hitTestFor(element, Math.round(left + (right - left) / 2), Math.round(top + (bottom - top) / 2)).ok;
  };
  /** Finds a visible associated label for a clipped/hidden checkbox or radio, preferring one with a verified reachable activation point. */
  const labelFallback = (element: HTMLInputElement): { readonly label: HTMLLabelElement; readonly point: { readonly x: number; readonly y: number } | null } | null => {
    const labels = visibleLabels(element);
    if (labels.length === 0) return null;
    for (const label of labels) {
      const point = verifiedLabelPoint(element, label);
      if (point !== null) return { label, point };
    }
    return { label: labels[0]!, point: null };
  };
  /** The label to scroll into view when a hidden or clipped checkbox/radio cannot be reached at its own box. */
  const drawingLabel = (element: Element): Element | null => {
    if (!isClippedHiddenCheckbox(element)) return null;
    const own = ops.box();
    if (own !== null && ownPointReachable(element, own)) return null;
    return labelFallback(element)?.label ?? null;
  };
  /** How much of `target`'s box is inside the window, past what its scrolling ancestors clip. */
  const intersection = (target: Element): { readonly intersects: boolean; readonly ratio: number } => {
    const box = target.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return { intersects: false, ratio: 0 };
    let { left, top, right, bottom } = box;
    const clip = (by: { left: number; top: number; right: number; bottom: number }, x: boolean, y: boolean): void => {
      if (x) [left, right] = [Math.max(left, by.left), Math.min(right, by.right)];
      if (y) [top, bottom] = [Math.max(top, by.top), Math.min(bottom, by.bottom)];
    };
    // A fixed box is clipped by the window alone; an absolute one by the scrollers that position it.
    let position = getComputedStyle(target).position;
    for (let parent = flatParent(target); parent !== null && position !== 'fixed'; parent = flatParent(parent)) {
      const style = getComputedStyle(parent);
      if (style.display === 'contents') continue;
      if (position !== 'absolute' || style.position !== 'static') {
        const inner = parent.getBoundingClientRect();
        const edge = { left: inner.left + parent.clientLeft, top: inner.top + parent.clientTop, right: inner.left + parent.clientLeft + parent.clientWidth, bottom: inner.top + parent.clientTop + parent.clientHeight };
        if (parent !== document.documentElement && parent !== document.body) clip(edge, style.overflowX !== 'visible', style.overflowY !== 'visible');
        position = style.position;
      }
    }
    clip({ left: 0, top: 0, right: viewWidth(), bottom: viewHeight() }, true, true);
    const inside = Math.max(0, right - left) * Math.max(0, bottom - top);
    const ratio = Math.min(1, inside / (box.width * box.height));
    return { intersects: inside > 0, ratio };
  };
  /** A display:contents element is visible through the text or children it paints. */
  const visible = (element: Element): boolean => {
    const style = getComputedStyle(element);
    if (style.display === 'contents') {
      for (const child of element.childNodes) {
        if (child instanceof Element && visible(child)) return true;
        if (child.nodeType !== Node.TEXT_NODE || style.visibility !== 'visible') continue;
        const range = element.ownerDocument.createRange();
        range.selectNode(child);
        const box = range.getBoundingClientRect();
        if (box.width > 0 && box.height > 0) return true;
      }
      return false;
    }
    if (!element.checkVisibility({ visibilityProperty: true })) return false;
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  };
  /** The viewport inherits body overflow only when neither element establishes containment. */
  const scrollContainer = (start: Element, vertical: boolean, fromCenter: boolean): Element | null => {
    const doc = start.ownerDocument;
    const view = doc.defaultView ?? window;
    const scrolling = doc.scrollingElement ?? doc.documentElement;
    const overflowOf = (style: CSSStyleDeclaration): string => (vertical ? style.overflowY : style.overflowX);
    // Any containment stops the body's overflow from reaching the viewport:
    // `contain`, and a container type, which applies it without showing in
    // `contain`. Of the container types only `scroll-state` applies none, and an
    // older browser has no `containerType`.
    const contained = (style: CSSStyleDeclaration): boolean =>
      style.contain !== 'none' || (style.containerType ?? 'normal').split(' ').some((type) => type !== 'normal' && type !== 'scroll-state');

    // The viewport takes the root element's overflow, or the body's when the
    // root's is visible on both axes and neither has containment; the body
    // then does not scroll itself.
    const rootStyle = view.getComputedStyle(doc.documentElement);
    const bodyStyle = doc.body === null ? undefined : view.getComputedStyle(doc.body);
    const bodyGivesOverflow = bodyStyle !== undefined && rootStyle.overflowX === 'visible' && rootStyle.overflowY === 'visible'
      && !contained(rootStyle) && !contained(bodyStyle);
    const viewportScrolls = (): boolean => {
      const overflow = overflowOf(bodyGivesOverflow && bodyStyle !== undefined ? bodyStyle : rootStyle);
      return overflow !== 'hidden' && overflow !== 'clip';
    };
    const scrolls = (element: Element): boolean => {
      const room = vertical ? element.scrollHeight - element.clientHeight : element.scrollWidth - element.clientWidth;
      if (room < 1) return false;
      if (element === scrolling) return viewportScrolls();
      if (element === doc.body && bodyGivesOverflow) return false;
      const overflow = overflowOf(view.getComputedStyle(element));
      return overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay';
    };
    let from: Element | null = start;
    // The screen is the page when the page scrolls along the axis, as a test
    // migrated from `cy.scrollTo` expects; an inner pane that happens to sit
    // under the center is scrolled only through a locator.
    if (fromCenter && scrolls(scrolling)) return scrolling;
    if (fromCenter) from = deepAt(doc, viewWidth() / 2, viewHeight() / 2);
    for (let element = from; element !== null; element = flatParent(element)) {
      if (scrolls(element)) return element;
      if (element === scrolling) break;
    }
    return scrolls(scrolling) ? scrolling : null;
  };
  let scrolled = false;
  const scroll = (target: Element, block: ScrollAlign, before = target.getBoundingClientRect()): void => {
    target.scrollIntoView({ block, inline: block, behavior: 'instant' });
    const after = target.getBoundingClientRect();
    scrolled = before.left !== after.left || before.top !== after.top;
  };
  const aim = (box: NonNullable<ReturnType<NodeOps['box']>>): ActionableProbe => {
    // Clip against the element's own document viewport so oversized or partially scrolled elements inside an iframe hit-test their visible area.
    const left = Math.max(0, box.x);
    const top = Math.max(0, box.y);
    const right = Math.min(viewWidth(), box.x + box.width);
    const bottom = Math.min(viewHeight(), box.y + box.height);
    if (right <= left || bottom <= top) return { ok: false, reason: 'it is outside the viewport' };
    // A whole pixel inside the visible part, nearest its centre: Chromium hit-tests input at whole pixels, so the centre
    // of a box one pixel wide (8.5 for [8, 9)) rounded up would land beside it.
    const pixel = (low: number, high: number): number => {
      const middle = low + (high - low) / 2;
      const rounded = Math.round(middle);
      if (rounded >= low && rounded < high) return rounded;
      const floored = Math.floor(middle);
      return floored >= low ? floored : rounded;
    };
    const centre = { x: pixel(left, right), y: pixel(top, bottom) };
    const hit = ops.hitTest(centre.x, centre.y);
    if (!hit.ok) return { ok: false, reason: hit.reason, covered: true };
    return { ok: true, point: centre, ownBox: ops.box() };
  };
  const ops: NodeOps = {
    isVisible() {
      return owner?.isConnected === true && visible(owner);
    },
    isHidden() {
      return !ops.isVisible();
    },
    isEditable() {
      return owner?.isConnected === true && ops.checkEditable().ok;
    },
    clear() {
      return ops.fillValue('');
    },
    activeUnder() {
      let active = node instanceof Document || node instanceof ShadowRoot ? node.activeElement : shadowOf(live())?.activeElement ?? null;
      while (active !== null) {
        const inner = shadowOf(active)?.activeElement ?? null;
        if (inner === null) break;
        active = inner;
      }
      return active;
    },
    dispatchDragEvents(fromX, fromY, toX, toY) {
      let source: Element | null = live();
      while (source !== null && !(source instanceof HTMLElement && source.draggable)) source = flatParent(source);
      if (source === null) return 'none';
      const data = new DataTransfer();
      const dispatch = (target: Element, type: string, x = toX, y = toY): boolean =>
        target.dispatchEvent(new DragEvent(type, { bubbles: true, composed: true, cancelable: type !== 'dragleave' && type !== 'dragend', clientX: x, clientY: y, screenX: x, screenY: y, dataTransfer: data }));
      if (!dispatch(source, 'dragstart', fromX, fromY)) return 'cancelled';
      dispatch(source, 'drag');
      const target = deepAt(source.ownerDocument, toX, toY);
      let dropped = false;
      if (target !== null) {
        dispatch(target, 'dragenter');
        // A target accepts a drop by cancelling dragover.
        dropped = !dispatch(target, 'dragover');
        dispatch(target, dropped ? 'drop' : 'dragleave');
      }
      dispatch(source, 'dragend');
      return dropped ? 'dropped' : 'refused';
    },
    followLabel() {
      const control = labelled();
      return control === owner ? null : control;
    },
    checkControlEnabled() {
      return isDisabled(live()) ? { ok: false, reason: 'the control its label names is disabled' } : { ok: true };
    },
    readCheckedAsLeft() {
      return owner instanceof HTMLInputElement && (owner.type === 'checkbox' || owner.type === 'radio') ? owner.checked : null;
    },

    checkConnected() {
      live();
      return { ok: true };
    },
    checkEnabled(enabled) {
      const element = live();
      if (enabled && isDisabled(element)) return { ok: false, reason: 'it is disabled' };
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      if (getComputedStyle(element).visibility !== 'visible') return { ok: false, reason: 'it is not visible' };
      return { ok: true };
    },
    hitTest(x, y) {
      return hitTestFor(live(), x, y);
    },
    scrollIntoView(block = 'center') {
      const element = live();
      const target = laidOut(drawingLabel(element) ?? element);
      scroll(target, block);
    },
    focus() {
      const target = live();
      // Whether the element took focus at all, even for a moment: an app's focus handler can send it on at once.
      let took = false;
      const onFocus = (): void => {
        took = true;
      };
      target.addEventListener('focus', onFocus, { once: true });
      if (target instanceof HTMLElement || target instanceof SVGElement) target.focus();
      target.removeEventListener('focus', onFocus);
      if (holdsFocus(target)) return 'held';
      // A composite widget hands focus to a part of itself (a grid row to its editor): the element holds it through
      // that part, and what is typed next goes where a person who tabbed here would type.
      const root = target.getRootNode();
      const active = root instanceof Document || root instanceof ShadowRoot ? root.activeElement : null;
      if (took && active !== null && target.contains(active)) return 'held';
      return took ? 'moved' : 'none';
    },
    blur() {
      const target = live();
      // The prototype's blur, so an override on the element (or a missing method on MathML) cannot skip it.
      if (target instanceof HTMLElement) HTMLElement.prototype.blur.call(target);
      else if (target instanceof SVGElement) SVGElement.prototype.blur.call(target);
      else if (typeof MathMLElement === 'function' && target instanceof MathMLElement) MathMLElement.prototype.blur.call(target);
    },
    checkEditable() {
      const element = live();
      const type = typeOf(element);
      const field = element instanceof HTMLTextAreaElement || (element instanceof HTMLInputElement && (TEXT_INPUT_TYPES.has(type) || SET_VALUE_TYPES.has(type))) ? element : undefined;
      // Playwright's wording, which tests written against it match on.
      if (element instanceof HTMLInputElement && field === undefined) return { ok: false, reason: `Input of type ${JSON.stringify(type)} cannot be filled`, final: true };
      if (field === undefined && !(element instanceof HTMLElement && element.isContentEditable)) return { ok: false, reason: 'Element is not an <input>, <textarea> or [contenteditable] element', final: true };
      if (isDisabled(element)) return { ok: false, reason: 'it is disabled' };
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      // An editing host says so itself: it has no readOnly of its own. An element inside one is as read-only as its host.
      const readOnly = (at: Element): boolean => at.getAttribute('aria-readonly')?.toLowerCase() === 'true';
      if (field?.readOnly === true || (field === undefined && (readOnly(element) || readOnly(editingHost(element))))) return { ok: false, reason: 'it is read-only' };
      // A value can be set on a field no user reaches; typing into one would fail on its own.
      if (!element.checkVisibility({ visibilityProperty: true })) return { ok: false, reason: 'it is not visible' };
      return { ok: true };
    },
    setValue(value) {
      const element = live();
      if (!(element instanceof HTMLInputElement)) return null;
      const type = typeOf(element);
      // Never the value itself: a sensitive fill's value must not reach a message.
      const refused: Readiness = { ok: false, reason: `Malformed value for input[type=${type}]` };
      if (type === 'number' && value.trim() !== '' && Number.isNaN(Number(value))) return { ok: false, reason: 'Cannot type text into input[type=number]' };
      if (!SET_VALUE_TYPES.has(type)) return null;
      // As Playwright's fill: the value trimmed, a color in the lower case the input keeps, a range clamped by the input.
      const set = type === 'color' ? value.trim().toLowerCase() : value.trim();
      if (type === 'range') {
        if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(set) || !Number.isFinite(Number(set))) return refused;
      } else {
        // Tried on a detached input of the same type first: the field would sanitize a malformed value to "" and lose what it held.
        const probe = element.ownerDocument.createElement('input');
        probe.type = type;
        probe.value = set;
        // A malformed value sanitizes to "" (a color to black); a well-formed one may come back normalized, such as seconds of :00 dropped.
        if (type === 'color' ? probe.value !== set : set !== '' && probe.value === '') return refused;
      }
      element.focus();
      // A focus handler that rendered a new input leaves this one detached, and no value is set on it.
      live();
      element.value = set;
      fire(element);
      return { ok: true };
    },
    selectContents() {
      const target = live();
      // An element inside an editing host takes no focus of its own: the host does, and the target's contents are selected in it.
      const host = editingHost(target);
      if (host instanceof HTMLElement) host.focus();
      live();
      if (!holdsFocus(host)) return false;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        target.select();
        return true;
      }
      const range = target.ownerDocument.createRange();
      range.selectNodeContents(target);
      const selection = target.ownerDocument.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return true;
    },
    insertText(text) {
      const target = live();
      if (!holdsFocus(editingHost(target))) return false;
      const doc = target.ownerDocument;
      const before = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ? target.value : target.textContent;
      // An empty value deletes the selection; deleting nothing from an empty field changes nothing, which is the fill asked for.
      if (text === '') return before === '' || doc.execCommand('delete', false);
      return doc.execCommand('insertText', false, text);
    },
    readChecked() {
      const target = live();
      if (target instanceof HTMLInputElement && (target.type === 'checkbox' || target.type === 'radio')) return target.checked;
      // A role list names the role first and a fallback after it; ARIA's values are read in any case.
      if (!CHECKED_ROLES.has(target.getAttribute('role')?.trim().split(/\s+/)[0]?.toLowerCase() ?? '')) return null;
      const aria = target.getAttribute('aria-checked')?.toLowerCase();
      // A mixed checkbox is not checked, and neither is one with no aria-checked (ARIA's default): check() clicks it.
      return aria === 'true';
    },
    checkSelect(wanted) {
      const element = live();
      if (!(element instanceof HTMLSelectElement)) return { ok: false, reason: 'Element is not a <select> element', final: true };
      if (isDisabled(element)) return { ok: false, reason: 'it is disabled' };
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      if (!element.checkVisibility({ visibilityProperty: true })) return { ok: false, reason: 'it is not visible' };
      const found = findOption(element, wanted);
      return 'index' in found ? { ok: true } : found;
    },
    selectOption(wanted) {
      const ready = ops.checkSelect(wanted);
      if (!ready.ok) return ready;
      const element = live();
      if (!(element instanceof HTMLSelectElement)) return { ok: false, reason: 'Element is not a <select> element', final: true };
      // Focused first: a focus handler can reorder the options, and the option is the one there after it. One that
      // replaced the select leaves this one detached, and nothing is selected.
      element.focus();
      live();
      const found = findOption(element, wanted);
      if (!('index' in found)) return found;
      element.selectedIndex = found.index;
      fire(element);
      return { ok: true };
    },
    takesDirectory() {
      return owner instanceof HTMLInputElement && owner.webkitdirectory;
    },
    clearFiles(inDocument = true) {
      const input = fileInput(inDocument);
      if (input.files === null || input.files.length === 0) return;
      input.value = '';
      fire(input);
    },
    setFiles(files, inDocument = true) {
      const input = fileInput(inDocument);
      const transfer = new DataTransfer();
      for (const file of files) transfer.items.add(new File([Uint8Array.from(atob(file.base64), (character) => character.charCodeAt(0))], file.name, { type: file.mimeType }));
      input.files = transfer.files;
      fire(input);
    },
    isNativeRadio() {
      const target = live();
      return target instanceof HTMLInputElement && target.type === 'radio';
    },
    // Measured from the boxes rather than with an IntersectionObserver, which answers at the page's next frame: a
    // window the app keeps hidden draws none.
    viewportIntersection() {
      return intersection(live());
    },
    box() {
      return firstArea(Array.from(live().getClientRects()));
    },
    async stableBox() {
      const element = live();
      // Picked again in each frame: a checkbox can lay out a box of its own as it scrolls in, and its label can hide or leave.
      const read = () => {
        // An element with display: contents lays out no box of its own: a pointer aims at its content's.
        const ownBox = ops.box() ?? contentsBox(element);
        if (!isClippedHiddenCheckbox(element)) {
          if (ownBox === null) return null;
          const { left, top, width, height } = element.getBoundingClientRect();
          return { own: ownBox, point: null, left, top, width, height };
        }
        // Keep the input's own box when a hit at its center already activates the input or its wrapping label.
        if (ownBox !== null && ownPointReachable(element, ownBox)) {
          const { left, top, width, height } = element.getBoundingClientRect();
          return { own: ownBox, point: null, left, top, width, height };
        }
        const fallback = labelFallback(element);
        if (fallback !== null) {
          const { left, top, width, height } = fallback.label.getBoundingClientRect();
          return { own: null, point: fallback.point, left, top, width, height };
        }
        if (ownBox === null) return null;
        const { left, top, width, height } = element.getBoundingClientRect();
        return { own: ownBox, point: null, left, top, width, height };
      };
      const initial = read();
      if (initial === null) return { box: null, moving: false };
      // A transition can show its starting position twice while waiting for its first rendered frame.
      const animated = (): boolean => {
        for (let at: Element | null = element; at !== null; at = flatParent(at)) {
          if (at.getAnimations?.().some((animation) => animation.pending || animation.playState === 'running')) return true;
        }
        return false;
      };
      const needsTwoFrames = scrolled || initial.own === null || animated();
      // Background tabs and offscreen cross-origin frames may never render.
      const frame = () => {
        if (document.visibilityState === 'hidden') return Promise.resolve();
        return new Promise<void>((resolve) => {
          const clock: { builtins: Pick<Window, 'setTimeout' | 'clearTimeout' | 'requestAnimationFrame' | 'cancelAnimationFrame'> } | undefined = Reflect.get(window, '__pwClock');
          const native = clock?.builtins ?? window;
          const timer = native.setTimeout(() => {
            native.cancelAnimationFrame(request);
            resolve();
          }, 100);
          const request = native.requestAnimationFrame(() => {
            native.clearTimeout(timer);
            resolve();
          });
        });
      };
      // A wrapped link's first line can move while its bounding rectangle holds.
      const changed = (before: ReturnType<typeof read>, after: ReturnType<typeof read>): boolean =>
        before === null || after === null ||
        before.left !== after.left ||
        before.top !== after.top ||
        before.width !== after.width ||
        before.height !== after.height ||
        before.own?.x !== after.own?.x ||
        before.own?.y !== after.own?.y ||
        before.own?.width !== after.own?.width ||
        before.own?.height !== after.own?.height ||
        before.point?.x !== after.point?.x ||
        before.point?.y !== after.point?.y;
      await frame();
      let after = read();
      let moving = false;
      if (needsTwoFrames || changed(initial, after) || animated()) {
        const before = after;
        await frame();
        after = read();
        moving = changed(before, after);
      }
      if (after === null) return { box: null, moving: false };
      if (after.own !== null) return { box: after.own, moving };
      const aimX = after.point?.x ?? Math.round(after.left + after.width / 2);
      const aimY = after.point?.y ?? Math.round(after.top + after.height / 2);
      return { box: { x: aimX - 0.5, y: aimY - 0.5, width: 1, height: 1 }, moving };
    },
    scrollIntoViewIfNeeded(label = false) {
      const element = live();
      const target = laidOut((label ? drawingLabel(element) : null) ?? element);
      if (target.getClientRects().length === 0) return false;
      const rect = target.getBoundingClientRect();
      const inside = rect.top >= 0 && rect.left >= 0 && rect.bottom <= viewHeight() && rect.right <= viewWidth();
      // A box the window holds whole can still sit past the visible part of a scrolling ancestor.
      const clipped = rect.width > 0 && rect.height > 0 && intersection(target).ratio < 1;
      if (!inside || clipped) scroll(target, 'center', rect);
      return true;
    },
    selectAll() {
      const target = live();
      // A frame takes the keys, but its content is another document's to select: a selection here would leave the Delete nothing to remove there.
      if (!ops.takesText() || ['IFRAME', 'FRAME', 'WEBVIEW'].includes(target.tagName)) return false;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        try {
          target.select();
        } catch {
          // An input type with no selection (a number in some browsers) is replaced as a whole by the keys that follow.
        }
        return true;
      }
      const range = target.ownerDocument.createRange();
      range.selectNodeContents(target);
      const selection = target.ownerDocument.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return true;
    },
    scrollBy(dx, dy) {
      const target = scrollContainer(live(), dx === 0, node instanceof Document);
      if (target === null) return { moved: false };
      const before = [target.scrollLeft, target.scrollTop];
      target.scrollBy({ left: dx, top: dy, behavior: 'instant' });
      return { moved: target.scrollLeft !== before[0] || target.scrollTop !== before[1] };
    },
    scrollToEdge(edge, fromCenter = node instanceof Document) {
      const horizontal = edge === 'left' || edge === 'right';
      const container = scrollContainer(live(), !horizontal, fromCenter);
      if (container === null) return { atEdge: true, moved: false, extent: 0 };
      const max = horizontal ? container.scrollWidth - container.clientWidth : container.scrollHeight - container.clientHeight;
      // Content that overflows leftward or upward (right-to-left text, a reversed flex column) scrolls over [-max, 0], not
      // [0, max]. The scroll asks for a point past either range, the browser stops it at the edge, and where it stopped
      // says which range it is. Instant, so a smooth-scrolling container is at the edge when it is read.
      const toward = edge === 'top' || edge === 'left' ? -1 : 1;
      const past = toward * 2 * (max + 1);
      const before = horizontal ? container.scrollLeft : container.scrollTop;
      container.scrollTo(horizontal ? { left: past, behavior: 'instant' } : { top: past, behavior: 'instant' });
      const now = horizontal ? container.scrollLeft : container.scrollTop;
      const goal = toward < 0 ? (now < -1 ? -max : 0) : now > 1 ? max : 0;
      return { atEdge: Math.abs(now - goal) <= 1, moved: Math.abs(now - before) > 1, extent: horizontal ? container.scrollWidth : container.scrollHeight };
    },
    takesText() {
      const active = live();
      if (active.tagName === 'IFRAME' || active.tagName === 'WEBVIEW') return true;
      if (active instanceof HTMLElement && active.isContentEditable) return true;
      if (active instanceof HTMLTextAreaElement) return !active.readOnly && !active.disabled;
      if (TYPEAHEAD_ROLES.has(active.getAttribute('role') ?? '')) return true;
      // A date or time input takes typed digits; a range or color picker takes none.
      if (active instanceof HTMLInputElement) return (TEXT_INPUT_TYPES.has(typeOf(active)) || TYPED_PICKER_TYPES.has(typeOf(active))) && !active.readOnly && !active.disabled;
      // Keys to the page itself, a select, a button, or a link (HTML or SVG) are lost or click. Any other element the app made
      // focusable (a canvas, a widget with a tabindex and key handlers of its own) opted into keys, as on the web.
      if (active === active.ownerDocument.body || active === active.ownerDocument.documentElement) return false;
      return !(active instanceof HTMLSelectElement || active instanceof HTMLButtonElement || active instanceof HTMLAnchorElement || active instanceof SVGAElement);
    },
    async probeActionable(enabled, align) {
      const ready = ops.checkEnabled(enabled);
      if (!ready.ok) return { ok: false, reason: ready.reason };
      if (align !== undefined) ops.scrollIntoView(align);
      else ops.scrollIntoViewIfNeeded(true);
      const { box, moving } = await ops.stableBox();
      if (box === null) return { ok: false, reason: 'it has no box on screen (hidden, or empty)' };
      if (moving) return { ok: false, reason: 'it is still moving' };
      // Checked again once the box holds still: an app can disable or block the element as it scrolls in or settles.
      modalState = undefined;
      const settledState = ops.checkEnabled(enabled);
      if (!settledState.ok) return { ok: false, reason: settledState.reason };
      return aim(box);
    },
    swipeBox(align) {
      const ready = ops.checkEnabled(false);
      if (!ready.ok) return ready;
      if (align !== undefined) ops.scrollIntoView(align);
      else ops.scrollIntoViewIfNeeded();
      const box = ops.box();
      return box === null ? { ok: false, reason: 'it has no box on screen to swipe' } : aim(box);
    },
    fillValue(value) {
      const ready = ops.checkEditable();
      if (!ready.ok) return { kind: 'set', result: ready };
      const set = ops.setValue(value);
      if (set !== null) return { kind: 'set', result: set };
      if (!ops.selectContents()) return { kind: 'lostFocus' };
      return ops.insertText(value) ? { kind: 'inserted' } : { kind: 'type' };
    },
    checkState(want) {
      const now = ops.readChecked();
      if (now === null) return { kind: 'none' };
      if (now === want) return { kind: 'already' };
      if (!want && ops.isNativeRadio()) return { kind: 'radio' };
      return { kind: 'toggle' };
    },
    fileInputState(count) {
      const element = live();
      if (!(element instanceof HTMLInputElement) || element.type !== 'file') return { kind: 'chooser' };
      if (isDisabled(element)) return { kind: 'notReady', reason: 'it is disabled' };
      if (isInert(element)) return { kind: 'notReady', reason: 'it is inert (a modal or the app blocks it)' };
      if (count > 1 && !element.multiple) return { kind: 'invalid', reason: `the file input takes one file, not ${count}: it has no multiple attribute` };
      return { kind: 'ready' };
    },
  };
  // TypeScript cannot tie `args` to the method `name` picks; `NodeOps` holds the two together for callers.
  const run = ops[name] as (...values: Parameters<NodeOps[K]>) => ReturnType<NodeOps[K]>;
  return run.apply(ops, args);
}

/** Follows focus into both open and recorded closed shadow roots. */
export function activeUnder(root: Node = document): Element | null {
  const closed: WeakMap<Element, ShadowRoot> | undefined = Reflect.get(globalThis, Symbol.for('e2e.closedShadowRoots'));
  let active = root instanceof Document || root instanceof ShadowRoot ? root.activeElement : null;
  while (active !== null) {
    const inner = (active.shadowRoot ?? closed?.get(active) ?? null)?.activeElement ?? null;
    if (inner === null) break;
    active = inner;
  }
  return active;
}

/** Resolves after the next frame renders, or at once in a hidden window, which renders none. Sent as source text: self-contained. */
export function nextFrame(): Promise<void> {
  if (document.visibilityState === 'hidden') return Promise.resolve();
  const clock: ClockHost['__pwClock'] = Reflect.get(window, '__pwClock');
  const native = clock?.builtins ?? window;
  return new Promise((resolve) => {
    native.requestAnimationFrame(() => native.setTimeout(resolve, 0));
    native.setTimeout(resolve, 100);
  });
}


type QueryRoot = Document | Element | ShadowRoot;

/**
 * Every element a locator's selector string matches under `roots` (the
 * document, or the matches of a scope, each read from that element), as
 * Playwright's selectors read it: parts chained with `>>` each search inside
 * the previous part's matches, all of them together, so `nth=` picks among
 * the matches of every root; `:scope` is the element searched from; a part is CSS (`css=` or bare), XPath
 * (`xpath=`, or a path starting `//`, `..`, or `(/`), `nth=<index>`,
 * `visible=<true|false>`, or `id=`, `data-testid=`, `data-test-id=`,
 * `data-test=` with a value. CSS reaches into open shadow roots, not closed
 * ones, and its combinators cross a shadow boundary as if the shadow tree's
 * top elements were the host's children (`host > .inner`).
 * An invalid selector throws. Sent as source text: self-contained, with
 * `queryXPath` passed in.
 */
export function querySelectorAllDeep(roots: QueryRoot | readonly QueryRoot[], selector: string, xpath: (root: QueryRoot, expression: string) => Element[]): Element[] {
  // Node kinds by number: the page may have replaced `Element` or `Node`, so no `instanceof` on its globals.
  // CSS stops at a closed shadow root, as Playwright's does: only a scope inside one searches it.
  const shadowOf = (element: Element): ShadowRoot | null => element.shadowRoot;
  /** Every element under `scope` in composed order: each element, then its open shadow tree, then its light children. */
  const deep = (scope: QueryRoot): Element[] => {
    const out: Element[] = [];
    const visit = (parent: QueryRoot | Element): void => {
      for (let child = parent.firstElementChild; child !== null; child = child.nextElementSibling) {
        out.push(child);
        const shadow = shadowOf(child);
        if (shadow !== null) visit(shadow);
        visit(child);
      }
    };
    if (scope.nodeType === 1) {
      const shadow = shadowOf(scope as Element);
      if (shadow !== null) visit(shadow);
    }
    visit(scope);
    return out;
  };
  /** Splits `text` at each top-level occurrence of `at` (outside quotes, brackets, and parentheses). */
  const split = (text: string, at: (index: number) => number): string[] => {
    const parts: string[] = [];
    let depth = 0;
    let quote = '';
    let start = 0;
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index]!;
      if (char === '\\') {
        index += 1;
        continue;
      }
      if (quote !== '') {
        if (char === quote) quote = '';
        continue;
      }
      if (char === '"' || char === "'") quote = char;
      else if (char === '(' || char === '[') depth += 1;
      else if (char === ')' || char === ']') depth -= 1;
      else if (depth === 0) {
        const length = at(index);
        if (length > 0) {
          parts.push(text.slice(start, index));
          start = index + length;
          index += length - 1;
        }
      }
    }
    parts.push(text.slice(start));
    return parts;
  };
  /** One complex selector as its compounds and the combinators between them (`>`, `+`, `~`, or a space for a descendant). */
  const complex = (item: string): { readonly compounds: string[]; readonly combinators: string[] } => {
    const compounds: string[] = [];
    const combinators: string[] = [];
    let depth = 0;
    let quote = '';
    let current = '';
    let between: string | undefined;
    for (let index = 0; index < item.length; index += 1) {
      const char = item[index]!;
      const combinator = quote === '' && depth === 0 && (char === '>' || char === '+' || char === '~' || /\s/.test(char));
      if (combinator) {
        if (current !== '') {
          compounds.push(current);
          current = '';
          between = ' ';
        }
        if (between !== undefined && char.trim() !== '') between = char;
        continue;
      }
      if (current === '' && between !== undefined) {
        combinators.push(between);
        between = undefined;
      }
      current += char;
      if (char === '\\') {
        current += item[index + 1] ?? '';
        index += 1;
      } else if (quote !== '') {
        if (char === quote) quote = '';
      } else if (char === '"' || char === "'") quote = char;
      else if (char === '(' || char === '[') depth += 1;
      else if (char === ')' || char === ']') depth -= 1;
    }
    if (current !== '') compounds.push(current);
    return { compounds, combinators };
  };
  const parentOf = (element: Element): Element | null => {
    const parent = element.parentNode;
    if (parent === null) return null;
    if (parent.nodeType === 1) return parent as Element;
    return parent.nodeType === 11 ? ((parent as Partial<ShadowRoot>).host ?? null) : null;
  };
  /** One compound against one element; `:scope` is the element searched from, as a scoped query reads it. */
  const matchesCompound = (element: Element, compound: string, scope: Element | null): boolean => {
    if (!compound.includes(':scope')) return element.matches(compound);
    return element === scope && element.matches(compound.replaceAll(':scope', '*'));
  };
  const matchesFrom = (element: Element, compounds: readonly string[], combinators: readonly string[], at: number, scope: Element | null): boolean => {
    if (!matchesCompound(element, compounds[at]!, scope)) return false;
    if (at === 0) return true;
    switch (combinators[at - 1]) {
      case '>': {
        const parent = parentOf(element);
        return parent !== null && matchesFrom(parent, compounds, combinators, at - 1, scope);
      }
      case '+': {
        const previous = element.previousElementSibling;
        return previous !== null && matchesFrom(previous, compounds, combinators, at - 1, scope);
      }
      case '~': {
        for (let previous = element.previousElementSibling; previous !== null; previous = previous.previousElementSibling) {
          if (matchesFrom(previous, compounds, combinators, at - 1, scope)) return true;
        }
        return false;
      }
      default: {
        for (let ancestor = parentOf(element); ancestor !== null; ancestor = parentOf(ancestor)) {
          if (matchesFrom(ancestor, compounds, combinators, at - 1, scope)) return true;
        }
        return false;
      }
    }
  };
  const css = (scope: QueryRoot, text: string): Element[] => {
    // Parses the selector, so an invalid one throws the browser's own error.
    document.createDocumentFragment().querySelector(text);
    const items = split(text, (index) => (text[index] === ',' ? 1 : 0)).map((item) => complex(item.trim()));
    const scoped = text.includes(':scope');
    const from = scope.nodeType === 1 ? (scope as Element) : ((scope as Partial<Document>).documentElement ?? null);
    // Playwright climbs from `:scope` through a shadow root's host, which a closed root does not give back: nothing matches there.
    if (scoped && from !== null && from.getRootNode().nodeType === 11 && (from.getRootNode() as ShadowRoot).mode === 'closed') return [];
    // Without a combinator or `:scope`, a selector matches an element alone, as the browser matches it.
    if (!scoped && items.every((item) => item.combinators.length === 0)) return deep(scope).filter((element) => element.matches(text));
    return deep(scope).filter((element) => items.some(({ compounds, combinators }) => matchesFrom(element, compounds, combinators, compounds.length - 1, from)));
  };
  const attribute = (name: string, value: string): string => `[${name}=${JSON.stringify(value)}]`;
  const queryPart = (scope: QueryRoot, part: string): Element[] => {
    const named = /^([a-z][a-z-]*)=([\s\S]*)$/.exec(part);
    const engine = named?.[1];
    const body = named?.[2] ?? part;
    switch (engine) {
      case 'css':
        return css(scope, body);
      case 'xpath':
        return xpath(scope, body);
      case 'id':
      case 'data-testid':
      case 'data-test-id':
      case 'data-test':
        return css(scope, attribute(engine, body.replace(/^"(.*)"$/s, '$1')));
      case undefined:
        return part.startsWith('//') || part.startsWith('..') || part.startsWith('(/') ? xpath(scope, part) : css(scope, part);
      default:
        throw new Error(`"${engine}=" is not a selector engine the page can run`);
    }
  };
  let scopes: (QueryRoot | Element)[] = Array.isArray(roots) ? [...(roots as readonly QueryRoot[])] : [roots as QueryRoot];
  const parts = split(selector, (index) => (selector.startsWith('>>', index) ? 2 : 0)).map((part) => part.trim());
  for (const [index, part] of parts.entries()) {
    if (part === '') throw new Error(`${JSON.stringify(selector)} has an empty part`);
    const nth = /^nth=(-?\d+)$/.exec(part);
    if (nth !== null && index > 0) {
      const at = Number(nth[1]);
      const picked = scopes.at(at);
      scopes = picked === undefined ? [] : [picked];
      continue;
    }
    const visible = /^visible=(true|false)$/.exec(part);
    if (visible !== null && index > 0) {
      const wanted = visible[1] === 'true';
      scopes = scopes.filter((scope) => scope.nodeType === 1 && (scope as Element).checkVisibility() === wanted);
      continue;
    }
    const found = new Set<Element>();
    for (const scope of scopes) for (const element of queryPart(scope, part)) if (element !== scope) found.add(element);
    scopes = [...found];
  }
  return scopes.filter((scope): scope is Element => scope.nodeType === 1);
}

/** XPath cannot take a ShadowRoot context. Start descendant queries at each top-level child, including the child itself. */
export function queryXPath(root: QueryRoot, expression: string): Element[] {
  const closed: WeakMap<Element, ShadowRoot> | undefined = Reflect.get(globalThis, Symbol.for('e2e.closedShadowRoots'));
  const found = new Set<Element>();
  const evaluate = (start: Document | Element, path: string): void => {
    const doc = start instanceof Document ? start : start.ownerDocument;
    const result = doc.evaluate(path, start, null, XPathResult.ORDERED_NODE_ITERATOR_TYPE);
    for (let item = result.iterateNext(); item !== null; item = result.iterateNext()) if (item instanceof Element) found.add(item);
  };
  const visit = (scope: QueryRoot): void => {
    if (scope instanceof ShadowRoot) {
      for (const child of scope.children) {
        const path = expression.replace(/^\.?\/\//, 'descendant-or-self::').replace(/^\.?\//, 'self::');
        evaluate(child, path);
      }
    } else {
      evaluate(scope, scope instanceof Element && expression.startsWith('/') ? `.${expression}` : expression);
    }
    const scan = (element: Element): void => {
      const nested = element.shadowRoot ?? closed?.get(element);
      if (nested) visit(nested);
    };
    if (scope instanceof Element) scan(scope);
    for (const el of scope.querySelectorAll('*')) scan(el);
  };
  visit(root);
  return [...found];
}
