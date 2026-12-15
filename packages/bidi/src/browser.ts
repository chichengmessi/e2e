/**
 * The browser members on `context`: what a test asks of the browser rather
 * than of a control on the page. Each call is a `context.<method>` step
 * bounded by the action timeout, or by the test's for a wait.
 */

import {
  timeoutOption,
  EngineError,
  pollCondition,
  rejectUnknownOptions,
  TestError,
  toTextPattern,
  waitDeadline,
  type EngineCall,
  type EngineStepFactory,
  type ViewportSize,
} from '@e2e-dev/core/engine';
import { cookieMatchesUrl, cookieUrlsLabel, resolveCookieUrl, resolveCookieUrls, validateCookies } from './cookies.ts';
import type { BrowserCookie } from './cookie-store.ts';
import type { DialogHandler } from './dialogs.ts';
import type { BidiContextMembers, BidiScreenMembers, BidiMetadata, Cookie, CookieFilter } from './fixtures.ts';
import { isSize } from './options.ts';
import type { BidiSurface } from './surface.ts';
import { urlPattern } from '@e2e-dev/dom';

/** One read of a URL wait: whether the condition holds (undefined: nothing to read yet), and what was seen. */
interface Sample {
  readonly matches: boolean | undefined;
  readonly observed: string;
}

type Options = { timeout?: number } | undefined;

/** What a bidi handle adds over a context: its flat members and its metadata. */
export interface BidiContextParts {
  readonly members: BidiContextMembers;
  readonly metadata: BidiMetadata;
}

/** A read within what is left of a poll's deadline. */
function within(call: EngineCall, remaining: number): EngineCall {
  return { ...call, timeoutMs: Math.max(1, remaining) };
}

/** Polls `read` until it matches, or fails with the last read a little before the call's own timeout. */
async function pollBrowser(call: EngineCall, name: string, label: string, read: (remaining: number) => Promise<Sample>): Promise<void> {
  const deadline = waitDeadline(call.timeoutMs);
  let last: Sample | undefined;
  await pollCondition({
    deadline,
    signal: call.signal,
    negated: false,
    evaluate: async () => {
      try {
        last = await read(deadline.remaining());
      } catch (cause) {
        // A read under a navigation finds no document: the next one reads the page that replaced it.
        if (!(cause instanceof EngineError && cause.retryable)) throw cause;
        last = { matches: undefined, observed: last?.observed ?? 'nothing: the page was loading' };
      }
      return last.matches;
    },
    onTimeout: (cause) =>
      new TestError('ASSERTION_FAILED', `${name} failed\nexpected: ${label}\nobserved: ${last?.observed ?? 'nothing'}`, cause === undefined ? undefined : { cause }),
  });
}

/** `screen.waitForURL`: waits for the URL of the tab the call names to match, a string as a URL glob resolved against the base URL. */
export function waitForUrlStep(surface: BidiSurface, step: EngineStepFactory, resolveUrl: (url: string) => string): BidiScreenMembers['waitForURL'] {
  return step<[url: string | RegExp, options?: Options], void>(
    { name: 'screen.waitForURL', label: (url) => String(url), verifies: true, timeout: (_url, options) => timeoutOption(options) ?? 'test' },
    async (call, url, options) => {
      rejectUnknownOptions('screen.waitForURL', options, ['timeout']);
      const { matches, label } = urlPattern(toTextPattern(url), () => resolveUrl(''));
      await pollBrowser(call, 'screen.waitForURL', `URL ${label}`, async (remaining) => {
        const current = await surface.currentUrl(within(call, remaining));
        return { matches: matches(current), observed: `URL ${current}` };
      });
    },
  );
}

/** Builds what a bidi handle adds over a context. */
export function contextMembers(surface: BidiSurface, step: EngineStepFactory, resolveUrl: (url: string) => string): BidiContextParts {
  const resize = step<[size: ViewportSize], void>(
    { name: 'context.setViewport', viewport: (size) => ({ ...size, scale: 1 }) },
    async (call, size) => {
      if (!isSize(size)) throw new TestError('INVALID_ARGUMENT', 'context.setViewport takes { width, height }, whole CSS pixels above 0');
      await surface.resize(size, call);
    },
  );

  const members = {
    cookies: step({ name: 'context.cookies', label: cookieUrlsLabel }, async (call, urls?: string | readonly string[]) => {
      const targets = resolveCookieUrls(urls, resolveUrl);
      const all = await surface.cookies(call);
      const kept = targets === undefined ? all : all.filter((cookie) => targets.some((url) => cookieMatchesUrl({ domain: cookie.domain, path: cookie.path ?? '/', secure: cookie.secure === true }, url)));
      return kept.map(
        (cookie): Cookie => ({
          name: cookie.name,
          value: cookie.value,
          domain: cookie.domain,
          path: cookie.path ?? '/',
          ...(cookie.expires === undefined || cookie.expires < 0 ? {} : { expires: Math.floor(cookie.expires) }),
          httpOnly: cookie.httpOnly === true,
          secure: cookie.secure === true,
          ...(cookie.sameSite === undefined ? {} : { sameSite: cookie.sameSite }),
        }),
      );
    }),
    setCookies: step({ name: 'context.setCookies' }, async (call, cookies: readonly Cookie[]) => {
      validateCookies(cookies);
      const scheme = new URL(resolveUrl('')).protocol === 'https:' ? 'https' : 'http';
      // The harness's URL rule decides which cookie targets are admitted; a domain cookie is checked as the origin it would be sent to.
      const stored = cookies.map((cookie): BrowserCookie => {
        const target = resolveCookieUrl(cookie.url === undefined ? `${scheme}://${cookie.domain.replace(/^\./, '')}` : cookie.url, resolveUrl);
        const where = cookie.url === undefined ? { domain: cookie.domain, path: cookie.path ?? '/' } : urlCookieScope(target);
        return {
          name: cookie.name,
          value: cookie.value,
          ...where,
          ...(cookie.expires === undefined || cookie.expires === -1 ? {} : { expires: cookie.expires }),
          ...(cookie.httpOnly === undefined ? {} : { httpOnly: cookie.httpOnly }),
          ...(cookie.secure === undefined ? {} : { secure: cookie.secure }),
          ...(cookie.sameSite === undefined ? {} : { sameSite: cookie.sameSite }),
        };
      });
      await surface.setCookies(stored, call);
    }),
    clearCookies: step({ name: 'context.clearCookies' }, async (call, options?: CookieFilter) => {
      rejectUnknownOptions('context.clearCookies', options, ['name', 'domain', 'path']);
      for (const field of ['name', 'domain', 'path'] as const) {
        const value = options?.[field];
        if (value !== undefined && typeof value !== 'string' && !(value instanceof RegExp)) throw new TestError('INVALID_ARGUMENT', `context.clearCookies ${field} must be a string or RegExp`);
      }
      if (options === undefined || (options.name === undefined && options.domain === undefined && options.path === undefined)) {
        await surface.clearCookies(undefined, call);
        return;
      }
      const all = await surface.cookies(call);
      await surface.clearCookies(all.filter((cookie) => cookieFilterMatches(options, cookie)), call);
    }),
    setViewport: (size: ViewportSize) => resize(typeof size === 'object' && size !== null ? { width: size.width, height: size.height } : size),
    // A step, so the registration is recorded as `context.onDialog`.
    onDialog: step({ name: 'context.onDialog' }, async (_call, handler: DialogHandler) => {
      if (handler !== 'accept' && handler !== 'dismiss' && typeof handler !== 'function') {
        throw new TestError('INVALID_ARGUMENT', "context.onDialog() takes 'accept', 'dismiss', or a function that answers the dialog");
      }
      const off = surface.onDialog(handler);
      return () => {
        off();
        return Promise.resolve();
      };
    }),
  };
  const metadata: BidiMetadata = {
    get browser() {
      return surface.identity().name as BidiMetadata['browser'];
    },
    get version() {
      return surface.identity().version;
    },
  };
  return { members, metadata };
}

/** Where a cookie set for a URL applies: the URL's host, and its path up to the last slash. */
function urlCookieScope(url: string): { readonly domain: string; readonly path: string } {
  const parsed = new URL(url);
  const slash = parsed.pathname.lastIndexOf('/');
  return { domain: parsed.hostname, path: slash <= 0 ? '/' : parsed.pathname.slice(0, slash) };
}

/** Whether a cookie matches every field of a `clearCookies` filter: a string exactly, a RegExp by test. */
function cookieFilterMatches(filter: CookieFilter, cookie: BrowserCookie): boolean {
  const field = (wanted: string | RegExp | undefined, value: string): boolean => wanted === undefined || (typeof wanted === 'string' ? wanted === value : new RegExp(wanted.source, wanted.flags.replace(/[gy]/g, '')).test(value));
  return field(filter.name, cookie.name) && field(filter.domain, cookie.domain) && field(filter.path, cookie.path ?? '/');
}
