/**
 * The session handle `runtime.launch()` hands core: a plain object of the
 * contract's members over one `BidiSurface`, so the surface's own methods
 * and state stay the engine's.
 */

import { LOCATOR_ACTION_KINDS, POINTER_ACTION_KINDS, rejectUnknownOptions, type EngineSessionHandle } from '@e2e-dev/core/engine';
import { contextMembers, waitForUrlStep } from './browser.ts';
import type { BidiExtension, BidiScreenMembers } from './fixtures.ts';
import { screenKeyboard, screenMembers, urlResolver } from './page-members.ts';
import type { BidiSurface } from './surface.ts';

export function sessionHandle(surface: BidiSurface): EngineSessionHandle<BidiExtension> {
  const resolveUrl = urlResolver(surface.app);
  return {
    domClasses: true,
    observe: (options, call) => surface.observe(options, call),
    locate: (expression, call) => surface.locate(expression, call),
    perform: (ref, action, call) => surface.perform(ref, action, call),
    actions: { kinds: [...LOCATOR_ACTION_KINDS, 'blur', 'multiTap', 'scrollTo'], modifiers: true },
    performAt: (point, action, call) => surface.performAt(point, action, call),
    pointerActions: { kinds: POINTER_ACTION_KINDS },
    // Console calls and uncaught errors arrive as `log.entryAdded` events on Firefox and as
    // `goog:cdp.Runtime.consoleAPICalled` and `goog:cdp.Runtime.exceptionThrown` on Chromium, each from a tab of the handle.
    logs: true,
    errors: true,
    measureViewportIntersection: (ref, call) => surface.measureViewportIntersection(ref, call),
    info: async () => surface.info(),
    // Resolved here, so screen and agent navigations follow the same scheme policy.
    navigate: async ({ url, options }, call) => {
      rejectUnknownOptions('screen.navigate', options as object | undefined, ['timeout']);
      await surface.navigate(resolveUrl(url), 'interactive', call, 'navigation');
    },
    back: (call) => surface.back(call),
    resize: (size, call) => surface.resize(size, call),
    openApp: (options, call) => surface.openApp(options, call),
    closeApp: (call) => surface.closeApp(call),
    reset: (call) => surface.reset(call),
    flush: (call) => surface.flush(call),
    keyboard: {
      type: ({ text, replace }, call) => surface.typeText(text, replace === true, call),
      press: ({ key, modifiers }, call) => surface.pressKey(modifiers === undefined || modifiers.length === 0 ? key : [...modifiers, key].join('+'), call),
    },
    screens: {
      list: (call) => surface.listScreens(call),
      focus: ({ id }, call) => surface.focusScreen(id, call),
      close: ({ id }, call) => surface.closeScreen(id, call),
      open: (call) => surface.openScreen(call),
      url: (call) => surface.currentUrl(call),
      title: (call) => surface.currentTitle(call),
    },
    storage: {
      get: (call) => surface.getStorage(call),
      set: (storage, call) => surface.setStorage(storage, call),
    },
    artifacts: {
      // Both browsers paint the whole page past the viewport, and the masks with it.
      screenshot: (options, call) => surface.screenshot(options, call),
    },
    extend(step) {
      const { members, metadata } = contextMembers(surface, step, resolveUrl);
      return {
        context: members,
        metadata,
        app: { get baseUrl() { return resolveUrl('').replace(/\/$/, ''); } },
        screen: (screen, screenStep): Omit<BidiScreenMembers, 'url' | 'keyboard'> => ({
          ...screenMembers(surface, screen, screenStep),
          waitForURL: waitForUrlStep(surface, screenStep, resolveUrl),
        }),
        keyboard: (_core, screenStep) => screenKeyboard(surface, screenStep),
      };
    },
    dispose: (options) => surface.dispose(options),
  };
}
