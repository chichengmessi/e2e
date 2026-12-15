/**
 * The page's state lives in the URL hash (`#?status=failed&q=login`,
 * `#?test=<result id>&attempt=2`), so the back button works and a link
 * points at the same view. A hash never reaches a server, and works on
 * `file://`.
 */

import { useSyncExternalStore } from 'react';

/**
 * In-memory route used when `history.replaceState` is blocked (opaque-origin
 * sandboxed iframes), so typing in the search box does not push a browser
 * history entry on every keystroke. Cleared on any real `hashchange`.
 */
let memoryHash: string | undefined;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/**
 * Whether `<a href="#...">` resolves to a different document than the current
 * one: true inside an `<iframe srcdoc>` (whose base URL is the parent's URL,
 * or `about:blank`), where a native hash link would navigate the frame away.
 */
function hashResolvesOutsideDocument(): boolean {
  try {
    const stripHash = (url: string): string => {
      const idx = url.indexOf('#');
      return idx === -1 ? url : url.slice(0, idx);
    };
    const resolved = new URL('#', document.baseURI).href;
    return stripHash(resolved) !== stripHash(window.location.href);
  } catch {
    return false;
  }
}

function subscribe(onChange: () => void): () => void {
  const onHashChange = (): void => {
    memoryHash = undefined;
    onChange();
  };
  listeners.add(onChange);
  window.addEventListener('hashchange', onHashChange);
  const intercept = hashResolvesOutsideDocument();
  const onClick = (event: MouseEvent): void => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null;
    const href = anchor?.getAttribute('href');
    if (href == null || anchor?.hasAttribute('target')) return;
    event.preventDefault();
    memoryHash = undefined;
    window.location.hash = href;
  };
  if (intercept) document.addEventListener('click', onClick);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener('hashchange', onHashChange);
    if (intercept) document.removeEventListener('click', onClick);
  };
}

const readHash = (): string => memoryHash ?? window.location.hash;

/** The hash's query parameters, re-read on every hash change. */
export function useRoute(): URLSearchParams {
  return new URLSearchParams(useSyncExternalStore(subscribe, readHash).replace(/^#\??/u, ''));
}

/** The hash link for these parameters, empty values left out. */
export function routeHref(params: Readonly<Record<string, string | undefined>>): string {
  const query = new URLSearchParams(Object.entries(params).flatMap(([key, value]) => (value === undefined || value === '' ? [] : [[key, value]])));
  return `#?${query.toString()}`;
}

/** Replaces the hash without adding a history entry: typing in the search box. */
export function replaceRoute(params: Readonly<Record<string, string | undefined>>): void {
  const hash = routeHref(params);
  try {
    window.history.replaceState(null, '', hash);
    memoryHash = undefined;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  } catch {
    // Sandboxed iframes with an opaque origin disallow history.replaceState;
    // keep the search route in memory so typing does not spam browser history.
    memoryHash = hash;
    notify();
  }
}
