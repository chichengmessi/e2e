import type { Protocol } from 'devtools-protocol';
import { sleep, type KeyModifier } from '@e2e-dev/core/engine';
import type { Session } from './connection.ts';
import { KEY_LAYOUT, MAC_EDITING_COMMANDS, type KeyDescription } from './keys.ts';

type Modifier = Exclude<KeyModifier, 'ControlOrMeta'>;
export type MouseButton = 'left' | 'right' | 'middle';
const MODIFIERS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const BUTTONS = { left: 1, right: 2, middle: 4 };
const IS_MAC = process.platform === 'darwin';

interface Gesture {
  readonly delay?: number;
  readonly signal?: AbortSignal;
}

interface ButtonOptions {
  readonly button?: MouseButton;
  readonly clickCount?: number;
}

interface ClickOptions extends Gesture, ButtonOptions {
  readonly modifiers?: readonly KeyModifier[];
}

/** Resolves the shortcut alias on the machine driving the browser. */
function platformKey(key: string): string {
  return key === 'ControlOrMeta' ? (IS_MAC ? 'Meta' : 'Control') : key;
}

/** Returns the logical modifier for either physical side of the key. */
function modifierOf(key: string): Modifier | undefined {
  const name = KEY_LAYOUT.get(platformKey(key))?.key;
  return name !== undefined && Object.hasOwn(MODIFIERS, name) ? name as Modifier : undefined;
}

/**
 * A shared keyboard across tabs, and every tab's pointer that holds a
 * button: Chromium keeps a pointer per tab, so a button one tab holds is not
 * held in another. Releases go to the tab that received each press.
 */
export class HeldInput {
  readonly keys = new Map<string, { keyboard: Keyboard; name: string }>();
  readonly mice = new Set<Mouse>();

  /** Best effort after cancellation, even if one of the tabs has detached. */
  async release(): Promise<void> {
    for (const mouse of [...this.mice].toReversed()) {
      for (const button of mouse.pressed().toReversed()) await mouse.up({ button }).catch(() => undefined);
    }
    for (const { keyboard, name } of [...this.keys.values()].toReversed()) await keyboard.up(name).catch(() => undefined);
  }
}

/** Trusted keyboard events for one Chromium target. */
export class Keyboard {
  constructor(private readonly session: Session, readonly held = new HeldInput()) {}

  /** The modifiers held on either side of the keyboard. */
  modifiers(): ReadonlySet<Modifier> {
    const result = new Set<Modifier>();
    for (const { name } of this.held.keys.values()) {
      const modifier = modifierOf(name);
      if (modifier !== undefined) result.add(modifier);
    }
    return result;
  }

  /** CDP's modifier bit field, shared with pointer events. */
  mask(): number {
    let bits = 0;
    for (const modifier of this.modifiers()) bits |= MODIFIERS[modifier];
    return bits;
  }

  /** Drops the keys a closed or crashed tab held. */
  reset(): void {
    for (const [code, press] of this.held.keys) if (press.keyboard === this) this.held.keys.delete(code);
  }

  /** Presses a physical key, or a Unicode character with no physical key on a US keyboard. */
  async down(name: string): Promise<void> {
    const key = this.describe(name);
    const id = key.code || key.key;
    const previous = this.held.keys.get(id);
    const press = { keyboard: this, name };
    this.held.keys.set(id, press);
    const modifiers = this.modifiers();
    const chord = [...(['Shift', 'Control', 'Alt', 'Meta'] as const).filter((mod) => modifiers.has(mod)), key.code].join('+');
    const commands = IS_MAC ? (MAC_EDITING_COMMANDS[chord] ?? []).filter((command) => !command.startsWith('insert')) : [];
    try {
      await this.session.send('Input.dispatchKeyEvent', {
        type: key.text === '' && key.code !== '' ? 'rawKeyDown' : 'keyDown',
        modifiers: this.mask(), windowsVirtualKeyCode: key.keyCodeWithoutLocation,
        code: key.code, key: key.key, text: key.text, unmodifiedText: key.text, commands,
        autoRepeat: previous !== undefined, location: key.location, isKeypad: key.location === 3,
      });
    } catch (cause) {
      if (this.held.keys.get(id) === press) {
        if (previous === undefined) this.held.keys.delete(id);
        else this.held.keys.set(id, previous);
      }
      throw cause;
    }
  }

  /** Releases a key before sending its event so a closed tab cannot leave it held. */
  async up(name: string): Promise<void> {
    const key = this.describe(name);
    this.held.keys.delete(key.code || key.key);
    if (platformKey(name) === modifierOf(name)) {
      for (const [id, held] of this.held.keys) if (modifierOf(held.name) === key.key) this.held.keys.delete(id);
    }
    await this.session.send('Input.dispatchKeyEvent', {
      type: 'keyUp', modifiers: this.mask(), key: key.key, windowsVirtualKeyCode: key.keyCodeWithoutLocation,
      code: key.code, location: key.location, isKeypad: key.location === 3,
    });
  }

  /** Keeps pre-existing holds and unwinds the gesture's modifiers in reverse order. */
  async withModifiers(modifiers: readonly string[], signal: AbortSignal | undefined, action: () => Promise<void>): Promise<void> {
    const added: string[] = [];
    const failures: unknown[] = [];
    try {
      for (const name of modifiers) {
        signal?.throwIfAborted();
        const modifier = modifierOf(name);
        if (modifier === undefined) throw new Error(`Unknown modifier ${JSON.stringify(name)}`);
        if (this.modifiers().has(modifier)) continue;
        await this.down(name);
        added.push(name);
      }
      signal?.throwIfAborted();
      await action();
    } catch (cause) {
      failures.push(cause);
    } finally {
      for (const name of added.toReversed()) await this.up(name).catch((error: unknown) => failures.push(error));
    }
    if (failures.length > 0) throw failures[0];
  }

  /** A final plus is itself a key, including in a chord such as Control++. */
  async press(key: string, options: Gesture = {}): Promise<void> {
    const parts = key === '+' ? ['+'] : key.endsWith('++') ? [...key.slice(0, -2).split('+'), '+'] : key.split('+');
    const name = parts.pop()!;
    await this.withModifiers(parts, options.signal, async () => {
      await this.down(name);
      try {
        if (options.delay) await sleep(options.delay, options.signal);
        options.signal?.throwIfAborted();
      } finally {
        await this.up(name);
      }
    });
  }

  /** Types code points in order, one `delay` each, as Playwright does: held between a key's down and up, or before a character outside the layout, which uses the IME path. */
  async type(text: string, options: Gesture = {}): Promise<void> {
    for (const character of text) {
      options.signal?.throwIfAborted();
      if (KEY_LAYOUT.has(character)) {
        await this.press(character, options);
        continue;
      }
      if (options.delay) await sleep(options.delay, options.signal);
      await this.insertText(character);
    }
  }

  /** Commits text without synthesizing key events. */
  async insertText(text: string): Promise<void> {
    await this.session.send('Input.insertText', { text });
  }

  /** Shift changes physical key codes. A literal character already specifies the text to type. */
  private describe(name: string): KeyDescription {
    const key = platformKey(name);
    let description = KEY_LAYOUT.get(key);
    if (description === undefined) {
      if ([...key].length !== 1) throw new Error(`Unknown key ${JSON.stringify(key)}`);
      description = { key, code: '', keyCode: 0, keyCodeWithoutLocation: 0, text: key, location: 0 };
    }
    const modifiers = this.modifiers();
    if (modifiers.has('Shift') && description.shifted !== undefined) description = description.shifted;
    return (this.mask() & 7) === 0 ? description : { ...description, text: '' };
  }
}

/**
 * Trusted pointer input in viewport CSS pixels. A move with the left button
 * held that starts an HTML drag is intercepted, as Playwright does: headless
 * Chromium runs no drag loop of its own, so the drag's enter, over, and drop
 * are sent as drag events with the data the page put on it.
 */
export class Mouse {
  private x = 0;
  private y = 0;
  /** The HTML drag in progress: the data its `dragstart` set. */
  private dragData: Protocol.Input.DragData | undefined;
  /** Whether the first move since the button went down still has to check for a drag. */
  private dragPending = false;
  /** The buttons this tab's pointer holds, in the order they went down. */
  private readonly buttons: MouseButton[] = [];

  constructor(private readonly session: Session, private readonly keyboard: Keyboard, private readonly held = keyboard.held) {}

  /** The buttons this tab's pointer holds, in the order they went down. */
  pressed(): readonly MouseButton[] {
    return [...this.buttons];
  }

  /** Whether this tab's pointer holds `button`. */
  holds(button: MouseButton): boolean {
    return this.buttons.includes(button);
  }

  /** Drops the buttons a closed or crashed tab held. */
  reset(): void {
    this.buttons.length = 0;
    this.held.mice.delete(this);
    this.dragData = undefined;
    this.dragPending = false;
  }

  /** Current coordinates and CDP bit fields, without `releasing`; `force` is the pointer's pressure, half while a button is held, as a mouse reports it. */
  private state(releasing?: MouseButton) {
    let buttons = 0;
    for (const button of this.buttons) if (button !== releasing) buttons |= BUTTONS[button];
    return { x: this.x, y: this.y, buttons, modifiers: this.keyboard.mask(), force: buttons === 0 ? 0 : 0.5 };
  }

  /** Sends evenly spaced moves, retaining the button during a drag. */
  async move(x: number, y: number, options: { steps?: number; signal?: AbortSignal } = {}): Promise<void> {
    const steps = options.steps ?? 1;
    if (!Number.isSafeInteger(steps) || steps < 1) throw new Error('mouse.move steps must be a positive integer');
    const start = this.state();
    for (let i = 1; i <= steps; i += 1) {
      options.signal?.throwIfAborted();
      this.x = start.x + (x - start.x) * i / steps;
      this.y = start.y + (y - start.y) * i / steps;
      const button = this.buttons.at(-1) ?? 'none';
      const state = this.state();
      if (this.dragData !== undefined) {
        await this.session.send('Input.dispatchDragEvent', { type: 'dragOver', x: state.x, y: state.y, data: this.dragData, modifiers: state.modifiers });
        continue;
      }
      if (!this.dragPending || !this.holds('left')) {
        await this.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', button, ...state });
        continue;
      }
      this.dragPending = false;
      await this.moveMaybeDragging(button, state);
    }
  }

  /** The first move with the left button held: a drag it starts is held back from the browser and taken over. */
  private async moveMaybeDragging(button: MouseButton | 'none', state: ReturnType<Mouse['state']>): Promise<void> {
    let intercepted: Protocol.Input.DragData | undefined;
    let intercepting = false;
    const off = this.session.on('Input.dragIntercepted', ({ data }) => {
      intercepted = data;
    });
    try {
      intercepting = await this.session.send('Input.setInterceptDrags', { enabled: true }).then(() => true, () => false);
      await this.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', button, ...state });
      if (!intercepting) return;
      // The browser reports the drag as the move starts it, ahead of the move's own answer; a turn of the loop lets a late report land.
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      // Left on, interception would hold back every later drag of the page, including a person's.
      if (intercepting) await this.session.send('Input.setInterceptDrags', { enabled: false }).catch(() => undefined);
      off();
    }
    if (intercepted === undefined) return;
    this.dragData = intercepted;
    await this.session.send('Input.dispatchDragEvent', { type: 'dragEnter', x: state.x, y: state.y, data: intercepted, modifiers: state.modifiers });
  }

  /** Holds a button at the current position. */
  async down({ button = 'left', clickCount = 1 }: ButtonOptions = {}): Promise<void> {
    const previous = this.holds(button);
    const pending = this.dragPending;
    if (!previous) this.buttons.push(button);
    this.held.mice.add(this);
    if (button === 'left') this.dragPending = true;
    try {
      await this.session.send('Input.dispatchMouseEvent', { type: 'mousePressed', button, clickCount, ...this.state() });
    } catch (cause) {
      if (!previous && this.holds(button)) {
        if (button === 'left') this.dragPending = pending;
        this.drop(button);
      }
      throw cause;
    }
  }

  /** Forgets a held button, and the pointer with it once it holds none. */
  private drop(button: MouseButton): void {
    const index = this.buttons.indexOf(button);
    if (index !== -1) this.buttons.splice(index, 1);
    if (this.buttons.length === 0) this.held.mice.delete(this);
  }

  /** A press flushes the preceding move, which Chromium otherwise holds until vsync. */
  async downAt(x: number, y: number, options: ButtonOptions = {}): Promise<void> {
    if (this.buttons.length > 0) {
      await this.move(x, y);
      return this.down(options);
    }
    try {
      await Promise.all([this.move(x, y), this.down(options)]);
    } catch (cause) {
      if (this.holds(options.button ?? 'left')) await this.up(options).catch(() => undefined);
      throw cause;
    }
  }

  /**
   * Releases a button at the current position: the drop of an HTML drag in
   * progress. The button stays held until the browser took the release, so
   * `HeldInput.release` sends it again after a failure.
   */
  async up({ button = 'left', clickCount = 1 }: ButtonOptions = {}): Promise<void> {
    if (button === 'left') this.dragPending = false;
    const data = button === 'left' ? this.dragData : undefined;
    const state = this.state(button);
    if (data !== undefined) {
      this.dragData = undefined;
      await this.session.send('Input.dispatchDragEvent', { type: 'drop', x: state.x, y: state.y, data, modifiers: state.modifiers });
    } else {
      await this.session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button, clickCount, ...state });
    }
    this.drop(button);
  }

  /** Clicks with the requested modifiers and consecutive click counts. */
  async click(x: number, y: number, options: ClickOptions = {}): Promise<void> {
    const { signal, delay, button = 'left' } = options;
    await this.keyboard.withModifiers(options.modifiers ?? [], signal, async () => {
      const count = options.clickCount ?? 1;
      if (!delay && count === 1 && this.buttons.length === 0) {
        // Every send settles before a failure is reported: none rejects unheard, and a release that failed leaves its button held for `HeldInput.release`.
        const settled = await Promise.allSettled([this.move(x, y), this.down({ button }), this.up({ button })]);
        const failed = settled.find((result) => result.status === 'rejected');
        if (failed !== undefined) throw failed.reason;
        signal?.throwIfAborted();
        return;
      }
      for (let clickCount = 1; clickCount <= count; clickCount += 1) {
        signal?.throwIfAborted();
        if (clickCount === 1) await this.downAt(x, y, { button });
        else await this.down({ button, clickCount });
        try {
          if (delay) await sleep(delay, signal);
          signal?.throwIfAborted();
        } finally {
          await this.up({ button, clickCount });
        }
      }
    });
  }

  /** Clicks twice at one point. */
  dblclick(x: number, y: number, options: ClickOptions = {}): Promise<void> {
    return this.click(x, y, { ...options, clickCount: 2 });
  }

  /** Repeated swipes at one point need no extra mousemove events. */
  async wheelAt(x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
    if (x === this.x && y === this.y) return this.wheel(deltaX, deltaY);
    if (this.buttons.length > 0) {
      await this.move(x, y);
      return this.wheel(deltaX, deltaY);
    }
    await Promise.all([this.move(x, y), this.wheel(deltaX, deltaY)]);
  }

  /** Scrolls at the pointer's current position. */
  async wheel(deltaX: number, deltaY: number): Promise<void> {
    await this.session.send('Input.dispatchMouseEvent', { type: 'mouseWheel', deltaX, deltaY, ...this.state() });
  }
}
