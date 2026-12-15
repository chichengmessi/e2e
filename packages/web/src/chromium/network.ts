import { readFile } from 'node:fs/promises';
import { STATUS_CODES } from 'node:http';
import path from 'node:path';
import {
  EngineError, raceAbort, rejectUnknownOptions, TestError, timeoutOption, waitDeadline, withTimeout,
  type EngineCall, type EngineStepFactory, type WebResponse,
} from '@e2e-dev/core/engine';
import { urlPattern } from '@e2e-dev/dom';
import type { Protocol } from 'devtools-protocol';
import type { BrowserMembers, PageResponse, WebRequest, WebRoute } from '../browser.ts';
import { configuredHeadersFor, lowercaseNames } from '../protected-app.ts';
import { parseContinue, parseFulfill, requireNoArguments, type ContinueDecision, type FulfillDecision } from '../route-options.ts';
import { routeMethodMatches, routePatternsEqual, toRoutePattern, toWaitPattern, type NormalizedRoutePattern } from '../route-pattern.ts';
import { message, type BackgroundHandlers } from '../support.ts';
import { ProtocolError, type Session } from './cdp/connection.ts';

interface Settings {
  readonly resolveUrl: (url: string) => string;
  readonly projectPath: (path: string) => string;
  readonly handlers: BackgroundHandlers;
  readonly credentialScope: ReadonlySet<string>;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly basicAuth?: { readonly username: string; readonly password: string } | undefined;
  readonly step: EngineStepFactory;
}

type RouteArgs = Parameters<BrowserMembers['route']>;
type WaitOptions = { timeout?: number } | undefined;
type HeadersMap = Readonly<Record<string, string>>;
type AbortListener = (url: string, requestId: string, frameId: string) => void;
type Body = () => Promise<Buffer>;
type ReadBody = (start: () => Promise<Body>) => Promise<Body>;

interface Route {
  readonly pattern: NormalizedRoutePattern;
  readonly matches: (url: string) => boolean;
  readonly handler: RouteArgs[1];
  readonly timeoutMs: number;
}

interface Interception {
  readonly request: WebRequest;
  continued?: ContinueDecision;
  fulfilled?: Buffer;
}

interface InFlight {
  request: WebRequest;
  readonly redirected: boolean;
  interception?: Interception;
  waiting?: Listener<WebRequest>[];
  finish?: (result: Session | string) => void;
}

interface SessionState {
  readonly requests: Map<string, InFlight>;
  readonly paused: Map<string, Interception>;
  readonly redirects: Map<string, { headers: HeadersMap; replace: boolean }>;
  readonly authAttempts: Set<string>;
  readonly fetchIds: Map<string, string>;
  readonly off: (() => void)[];
  registrationBlock?: string;
  intercepting: boolean;
  bypassing: boolean;
  cacheDisabled: boolean;
  configuring?: Promise<void>;
}

interface Candidate<T> {
  readonly view: T;
  readonly settle?: () => void;
}

type Listener<T> = (request: WebRequest, make: (signal: AbortSignal) => Candidate<T>) => void;

const MIME: Record<string, string> = {
  '.html': 'text/html', '.htm': 'text/html', '.txt': 'text/plain', '.csv': 'text/csv', '.css': 'text/css',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.xml': 'application/xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.gif': 'image/gif',
  '.ico': 'image/x-icon', '.webp': 'image/webp', '.avif': 'image/avif', '.pdf': 'application/pdf', '.zip': 'application/zip',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wasm': 'application/wasm', '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg', '.webm': 'video/webm', '.wav': 'audio/wav', '.webmanifest': 'application/manifest+json',
};

/** Converts a request to the public view before any route overrides apply. */
function requestView({ url, method, headers, postData }: Protocol.Network.Request): WebRequest {
  return { url, method, headers: lowercaseNames(headers), ...(postData === undefined ? {} : { postData }) };
}

/** A body read always gives the caller its own bytes or the original read failure. */
async function readResponseBody(api: 'route.fetch' | 'waitForResponse', read: Body): Promise<Body> {
  try {
    const bytes = await read();
    return async () => Buffer.from(bytes);
  } catch (cause) {
    const error = new TestError('ACTION_FAILED', `${api}: response body could not be read: ${message(cause)}`);
    return () => Promise.reject(error);
  }
}

/** Exposes the same response readers to wait predicates and route handlers. */
function webResponse(url: string, status: number, headers: HeadersMap, body: Body): WebResponse {
  const text = async () => new TextDecoder().decode(await body());
  return {
    url, status, headers, body, text,
    // oxlint-disable-next-line e2e/no-unchecked-json -- the public caller names T, unknown by default
    json: async <T = unknown>() => JSON.parse(await text()) as T,
  };
}

/** A matched response's body gets its own action budget after the wait ends. */
function readWithBudget(call: EngineCall, start: () => Promise<Body>): Promise<Body> {
  const ms = Math.round(waitDeadline(call.timeoutMs).remaining());
  return withTimeout(raceAbort(start, call.signal, 'waitForResponse body'), ms, () => new TestError('ACTION_FAILED',
    `waitForResponse: response body did not finish within ${ms}ms`));
}

/** Keeps an accepted view alive while canceling in-progress reads of rejected candidates. */
function responseCandidate(
  request: WebRequest, response: Protocol.Network.Response, read: Body, signal: AbortSignal, readBody: ReadBody,
): Candidate<PageResponse> {
  let settled = false;
  let pending: Promise<Body> | undefined;
  const start = () => pending ??= readResponseBody('waitForResponse', read);
  const body = async (): Promise<Buffer> => {
    if (!settled && !signal.aborted) {
      const during = await raceAbort(start(), signal, 'waitForResponse body').catch((cause: unknown) => {
        if (!settled) throw cause;
        return undefined;
      });
      if (during) return during();
    }
    return (await readBody(start))();
  };
  const view = { ...webResponse(response.url, response.status, lowercaseNames(response.headers), body), request };
  return { view, settle: () => { settled = true; void start(); } };
}

/** Predicates run concurrently, so a streaming response cannot obstruct a later match. */
async function waitFor<T>(
  api: 'waitForRequest' | 'waitForResponse',
  listeners: Set<Listener<T>>,
  pattern: RouteArgs[0] | ((value: T) => boolean | Promise<boolean>),
  options: WaitOptions,
  call: EngineCall,
  base: () => string,
): Promise<T> {
  rejectUnknownOptions(`context.${api}`, options, ['timeout']);
  const timeout = timeoutOption(options);
  const wanted = toWaitPattern(`context.${api}`, pattern);
  const url = typeof wanted === 'function' ? undefined : urlPattern(wanted.url, base);
  const scope = new AbortController();
  const signal = AbortSignal.any([scope.signal, call.signal]);
  let listener!: Listener<T>;
  const match = new Promise<Candidate<T>>((resolve, reject) => {
    listener = (request, make) => {
      if (typeof wanted !== 'function' && (!url?.matches(request.url) || !routeMethodMatches(wanted, request.method))) return;
      const candidate = make(signal);
      if (typeof wanted !== 'function') return resolve(candidate);
      // Pass through the predicate's exact rejection, including thrown non-Errors.
      try {
        void Promise.resolve(wanted(candidate.view)).then((accept) => { if (accept) resolve(candidate); }, reject);
      } catch (cause) {
        reject(cause);
      }
    };
    listeners.add(listener);
  });
  try {
    const accepted = await withTimeout(raceAbort(match, signal, api), timeout ? Math.min(call.timeoutMs, timeout) : call.timeoutMs,
      () => new EngineError('OPERATION_TIMEOUT', `${api} timed out`, { retryable: false }));
    accepted.settle?.();
    return accepted.view;
  } finally {
    listeners.delete(listener);
    scope.abort();
  }
}

/** Chromium requires one entry per Set-Cookie line. */
function headerEntries(headers: HeadersMap): Protocol.Fetch.HeaderEntry[] {
  return Object.entries(headers).flatMap(([name, field]) =>
    (name === 'set-cookie' ? field.split('\n') : [field]).map((value) => ({ name, value })));
}

/** Commas and scheme names inside quoted challenge parameters are data. */
function challengesBasic(header: string | null): boolean {
  const challenges = header?.replace(/"(?:[^"\\]|\\.)*"/g, '""') ?? '';
  return /(?:^|,)\s*basic(?:\s|,|$)/i.test(challenges);
}

/** Drops both Network and Fetch bookkeeping for a completed request. */
function forgetRequest(state: SessionState, id: string): void {
  state.paused.delete(id);
  state.requests.delete(id);
  state.redirects.delete(id);
  const fetchId = state.fetchIds.get(id);
  if (fetchId !== undefined) state.authAttempts.delete(fetchId);
  state.fetchIds.delete(id);
}

const BROWSER_HEADERS = new Set([
  'accept-charset', 'accept-encoding', 'access-control-request-headers', 'access-control-request-method',
  'connection', 'content-length', 'cookie', 'date', 'dnt', 'expect', 'host', 'keep-alive', 'origin', 'referer',
  'set-cookie', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'via',
]);

/** Leave cookies and framing to Chromium, and retain the browser's own origin and security headers. */
function continueHeaders(request: WebRequest, overrides: HeadersMap): Protocol.Fetch.HeaderEntry[] {
  const headers = { ...overrides };
  for (const [name, value] of Object.entries(headers)) {
    if (BROWSER_HEADERS.has(name) || /^(?:proxy-|sec-|:)/.test(name) ||
      (/^x-(?:http-method(?:-override)?|method-override)$/.test(name) && /^(?:connect|trace|track)$/i.test(value))) {
      delete headers[name];
    }
  }
  for (const [name, value] of Object.entries(request.headers)) {
    if (name === 'origin' || name === 'referer' || name.startsWith('sec-')) headers[name] = value;
  }
  return headerEntries(headers);
}

/** Sends fixture bytes without converting binary bodies through a string. */
async function fulfill(session: Session, requestId: string, interception: Interception, decision: FulfillDecision): Promise<void> {
  const { status, path: file, json } = decision;
  const bytes = file !== undefined ? await readFile(file) : Buffer.from(json !== undefined ? JSON.stringify(json) : decision.body ?? '');
  const headers = { ...lowercaseNames(decision.headers) };
  const { request } = interception;
  const origin = request.headers['origin'];
  if (origin && origin !== URL.parse(request.url)?.origin && headers['access-control-allow-origin'] === undefined) {
    headers['access-control-allow-origin'] = origin;
    headers['access-control-allow-credentials'] ??= 'true';
  }
  const type = decision.contentType ?? (json !== undefined ? 'application/json'
    : file !== undefined ? MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream' : undefined);
  if (type !== undefined) headers['content-type'] = type;
  if (bytes.length) headers['content-length'] ??= String(bytes.length);
  // Chromium can discard the body before Network.getResponseBody, e.g. for a rejected stylesheet.
  interception.fulfilled = bytes;
  await session.send('Fetch.fulfillRequest', {
    requestId, responseCode: status, responsePhrase: STATUS_CODES[status] ?? 'Unknown',
    responseHeaders: headerEntries(headers), body: bytes.toString('base64'),
  });
}

/** Routes and waits shared by every attached page and out-of-process frame in one context. */
export class CdpNetworkManager {
  private readonly sessions = new Map<Session, SessionState>();
  private readonly serviceWorkers = new Set<Session>();
  private readonly requests = new Set<Listener<WebRequest>>();
  private readonly responses = new Set<Listener<PageResponse>>();
  private readonly abortListeners = new Set<AbortListener>();
  private readonly aborted = new Map<string, string>();
  private readonly readBody: ReadBody;
  private readonly headers: HeadersMap | undefined;
  private routes: Route[] = [];
  private offline = false;

  constructor(private readonly settings: Settings) {
    this.headers = settings.headers === undefined ? undefined : lowercaseNames(settings.headers);
    this.readBody = settings.step({ name: 'context.waitForResponse.body' }, readWithBudget);
  }

  /** Observes a test's abort before the navigation receives its network error. */
  onRouteAbort(listener: AbortListener): () => void {
    this.abortListeners.add(listener);
    return () => void this.abortListeners.delete(listener);
  }

  /** Whether the last request for this URL was aborted by a route. */
  wasRouteAborted(url: string): boolean {
    return this.aborted.has(url);
  }

  /** Installs listeners before enabling delivery, including when a popup is paused on startup. */
  async attachSession(session: Session): Promise<void> {
    if (this.sessions.has(session)) return;
    const state: SessionState = {
      requests: new Map(), paused: new Map(), redirects: new Map(), fetchIds: new Map(), authAttempts: new Set(),
      off: [], intercepting: false, bypassing: false, cacheDisabled: false,
    };
    this.sessions.set(session, state);
    const announce = (sent: InFlight, paused?: Interception) => {
      if (paused) {
        sent.interception = paused;
        sent.request = { ...sent.request, headers: { ...sent.request.headers, ...paused.request.headers } };
      }
      const waiting = sent.waiting;
      delete sent.waiting;
      for (const listener of waiting ?? []) {
        if (this.requests.has(listener)) listener(sent.request, () => ({ view: sent.request }));
      }
    };
    // An out-of-process iframe's navigation starts on the parent and can finish on the child.
    const ownerOf = (id: string) => {
      if (state.requests.has(id)) return state;
      for (const candidate of this.sessions.values()) {
        if (candidate.requests.has(id)) return candidate;
      }
      return state;
    };
    const finish = (id: string, failure?: string) => {
      const owner = ownerOf(id);
      const sent = owner.requests.get(id);
      if (sent) announce(sent);
      sent?.finish?.(failure ?? session);
      forgetRequest(owner, id);
      if (owner !== state) forgetRequest(state, id);
    };
    state.off.push(
      session.on('Network.requestWillBeSent', ({ requestId, request, redirectResponse, initiator }) => {
        if (initiator.type === 'preflight' && this.routes.length) return;
        const previous = state.requests.get(requestId);
        if (previous && redirectResponse) {
          announce(previous);
          this.response(session, requestId, previous, redirectResponse);
          previous.finish?.('Response body is unavailable for redirect responses');
        }
        const view = requestView(request);
        this.aborted.delete(view.url);
        const sent: InFlight = { request: view, redirected: redirectResponse !== undefined, waiting: [...this.requests] };
        state.requests.set(requestId, sent);
        // Only Fetch carries cookies added by the browser. Either event can arrive first.
        const paused = state.paused.get(requestId);
        state.paused.delete(requestId);
        if (paused || !state.intercepting || !/^https?:/.test(view.url)) announce(sent, paused);
      }),
      session.on('Network.responseReceived', ({ requestId, response }) => {
        const sent = ownerOf(requestId).requests.get(requestId);
        if (sent) {
          announce(sent);
          this.response(session, requestId, sent, response);
        }
      }),
      session.on('Network.loadingFinished', ({ requestId }) => finish(requestId)),
      session.on('Network.loadingFailed', ({ requestId, errorText }) => finish(requestId, errorText)),
      session.on('Fetch.requestPaused', (event) => {
        const paused: Interception = { request: requestView(event.request) };
        const preflight = this.routes.length > 0 && paused.request.method === 'OPTIONS' && !!paused.request.headers['access-control-request-method'];
        if (event.networkId && !preflight) {
          const sent = state.requests.get(event.networkId);
          if (sent?.waiting) announce(sent, paused);
          else state.paused.set(event.networkId, paused);
          const earlier = state.fetchIds.get(event.networkId);
          if (earlier !== undefined && earlier !== event.requestId) state.authAttempts.delete(earlier);
          state.fetchIds.set(event.networkId, event.requestId);
        }
        const work = (preflight ? this.preflight(session, event.requestId, paused.request.headers)
          : this.route(session, state, event, paused)).catch(() => {
          // A target can close before an automatic continuation reaches Chromium.
          return session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Aborted' }).catch(() => undefined);
        });
        this.settings.handlers.track('route', work);
      }),
      session.on('Fetch.authRequired', (event) => {
        void this.authenticate(session, state, event).catch(() =>
          session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Aborted' }).catch(() => undefined));
      }),
    );
    try {
      await Promise.all([
        this.configure(session, state), this.emulate(session),
        ...(this.headers === undefined ? [] : [this.blockRegistration(session, state)]),
      ]);
      state.off.push(session.onDetach(() => void this.detachSession(session).catch(() => undefined)));
    } catch (cause) {
      await this.detachSession(session);
      throw cause;
    }
  }

  /** Bypassing a service worker alone still lets it register and fetch without the configured headers. */
  private async blockRegistration(session: Session, state: SessionState): Promise<void> {
    const { identifier } = await session.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'if (globalThis.ServiceWorkerContainer) ServiceWorkerContainer.prototype.register = async () => undefined',
    });
    state.registrationBlock = identifier;
  }

  /** Apply connectivity before the worker runs, keeping its internal fetches out of page request waits. */
  async attachServiceWorker(session: Session): Promise<void> {
    this.serviceWorkers.add(session);
    session.onDetach(() => this.serviceWorkers.delete(session));
    await Promise.all([session.send('Network.enable'), session.send('Runtime.enable')]);
    await this.emulate(session);
    await session.send('Runtime.runIfWaitingForDebugger');
  }

  /** Releases a detached target and settles body readers still waiting for its events. */
  async detachSession(session: Session): Promise<void> {
    const state = this.sessions.get(session);
    if (!state) return;
    this.sessions.delete(session);
    for (const remove of state.off) remove();
    for (const request of state.requests.values()) request.finish?.('session detached');
    state.requests.clear();
    state.paused.clear();
    state.redirects.clear();
    state.authAttempts.clear();
    state.fetchIds.clear();
    // A persistent page can outlive this manager. Leaving Fetch enabled would stall its requests.
    const reset: Promise<void>[] = [];
    if (state.registrationBlock !== undefined) reset.push(session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: state.registrationBlock }));
    reset.push(this.configure(session, state, true));
    if (this.offline) reset.push(this.emulate(session, false));
    await Promise.allSettled(reset);
  }

  /** Waits for the first matching page request across this context. */
  waitForRequest(pattern: Parameters<BrowserMembers['waitForRequest']>[0], options: WaitOptions, call: EngineCall): Promise<WebRequest> {
    return waitFor('waitForRequest', this.requests, pattern, options, call, () => this.settings.resolveUrl(''));
  }

  /** Matches at headers and defers the body read until completion. */
  waitForResponse(pattern: Parameters<BrowserMembers['waitForResponse']>[0], options: WaitOptions, call: EngineCall): Promise<PageResponse> {
    return waitFor('waitForResponse', this.responses, pattern, options, call, () => this.settings.resolveUrl(''));
  }

  /** Delivers a response to current waits, sharing the protocol read between them. */
  private response(session: Session, requestId: string, sent: InFlight, response: Protocol.Network.Response): void {
    if (!this.responses.size) return;
    const { continued, fulfilled } = sent.interception ?? {};
    const request = continued ? { ...sent.request, ...continued } : sent.request;
    if (continued?.url) response = { ...response, url: continued.url };
    const done = new Promise<Session | string>((resolve) => { sent.finish = resolve; });
    const bytes = async () => {
      if (response.status === 204 || request.method === 'HEAD') return Buffer.alloc(0);
      if (fulfilled && (response.status < 300 || response.status >= 400)) return fulfilled;
      const finished = await done;
      if (typeof finished === 'string') throw new Error(finished);
      const result = await finished.send('Network.getResponseBody', { requestId }).catch((cause: unknown) => {
        if (finished === session) throw cause;
        return session.send('Network.getResponseBody', { requestId });
      });
      return Buffer.from(result.body, result.base64Encoded ? 'base64' : 'utf8');
    };
    let pending: Promise<Buffer> | undefined;
    const read = () => pending ??= bytes();
    for (const listener of this.responses) {
      listener(request, (signal) => responseCandidate(request, response, read, signal, this.readBody));
    }
  }

  /** Registers a handler above all earlier routes. */
  async addRoute(pattern: RouteArgs[0], handler: RouteArgs[1], call: EngineCall): Promise<void> {
    const normalized = toRoutePattern('context.route', pattern);
    const { matches } = urlPattern(normalized.url, () => this.settings.resolveUrl(''));
    const route = { pattern: normalized, handler, matches, timeoutMs: call.timeoutMs };
    this.routes.unshift(route);
    try {
      await this.refresh();
    } catch (cause) {
      this.routes = this.routes.filter((entry) => entry !== route);
      if (!this.routes.length) await this.refresh().catch(() => undefined);
      throw cause;
    }
  }

  /** Removes structurally identical patterns, including the method qualifier. */
  async removeRoutes(pattern: RouteArgs[0]): Promise<void> {
    const normalized = toRoutePattern('context.unroute', pattern);
    this.routes = this.routes.filter((route) => !routePatternsEqual(route.pattern, normalized));
    await this.refresh();
  }

  /** Keeps configured headers and authentication after removing test routes. */
  async clearRoutes(): Promise<void> {
    this.routes = [];
    await this.refresh();
  }

  /** Applies the same interception rules to all sessions. */
  private async refresh(): Promise<void> {
    await Promise.all(Array.from(this.sessions, ([session, state]) => this.configure(session, state)));
  }

  /** Dispatch the first setup before the target resumes, then serialize changes for that session. */
  private configure(session: Session, state: SessionState, detach = false): Promise<void> {
    const bypass = !detach && (this.routes.length > 0 || this.headers !== undefined);
    const handleAuthRequests = !detach && this.settings.basicAuth !== undefined;
    const intercept = bypass || handleAuthRequests;
    const apply = async () => {
      const changes: Promise<void>[] = [];
      if (state.cacheDisabled !== bypass) {
        changes.push(session.send('Network.setCacheDisabled', { cacheDisabled: bypass }).then(() => { state.cacheDisabled = bypass; }));
      }
      if (state.bypassing !== bypass) {
        changes.push(session.send('Network.setBypassServiceWorker', { bypass }).then(() => { state.bypassing = bypass; }));
      }
      if (state.intercepting !== intercept) {
        const command = intercept ? session.send('Fetch.enable', { patterns: [{ urlPattern: '*' }], handleAuthRequests }) : session.send('Fetch.disable');
        changes.push(command.then(() => { state.intercepting = intercept; }));
      }
      const failure = (await Promise.allSettled(changes)).find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    };
    const pending = state.configuring ? state.configuring.then(apply, apply) : apply();
    state.configuring = pending;
    return pending;
  }

  /** New targets inherit the current connectivity setting. */
  async setOffline(offline: boolean): Promise<void> {
    this.offline = offline;
    await Promise.all([...this.sessions.keys(), ...this.serviceWorkers].map((session) => this.emulate(session)));
  }

  /** Applies the network state to one page or frame. */
  private emulate(session: Session, offline = this.offline): Promise<void> {
    return session.send('Network.emulateNetworkConditions', { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  }

  /** Only an allowed server can receive credentials, once per request, never a proxy. */
  private async authenticate(session: Session, state: SessionState, event: Protocol.Fetch.AuthRequiredEvent): Promise<void> {
    const { authChallenge, requestId } = event;
    const { basicAuth, credentialScope } = this.settings;
    const origin = URL.parse(authChallenge.origin)?.origin;
    const provide = basicAuth !== undefined && authChallenge.source !== 'Proxy' && origin !== undefined &&
      credentialScope.has(origin) && !state.authAttempts.has(requestId);
    if (provide) state.authAttempts.add(requestId);
    await session.send('Fetch.continueWithAuth', {
      requestId, authChallengeResponse: provide ? { response: 'ProvideCredentials', ...basicAuth } : { response: 'CancelAuth' },
    });
  }

  /** Resolves headers against the final destination of a continue override. */
  private configured(url: string): HeadersMap | undefined {
    return configuredHeadersFor(url, this.settings.credentialScope, this.headers);
  }

  /** Reads the upstream response without following a redirect or deciding the route. */
  private async upstream(request: WebRequest, original: Protocol.Network.Request, timeoutMs: number): Promise<WebResponse> {
    const signal = AbortSignal.timeout(timeoutMs);
    const { basicAuth, credentialScope } = this.settings;
    const headers = { ...request.headers, ...this.configured(request.url) };
    const entries = original.postDataEntries;
    let payload: string | Buffer<ArrayBuffer> | undefined = request.postData;
    if (entries?.length) {
      payload = Buffer.concat(entries.map(({ bytes }) => {
        if (bytes === undefined) throw new TestError('ACTION_FAILED', 'route.fetch: request body bytes are unavailable');
        return Buffer.from(bytes, 'base64');
      }));
    }
    if (original.hasPostData && payload === undefined) throw new TestError('ACTION_FAILED', 'route.fetch: request body bytes are unavailable');
    const send = () => raceAbort(() => fetch(request.url, {
      signal, method: request.method, headers, redirect: 'manual',
      ...(payload === undefined ? {} : { body: payload }),
    }), signal, 'route.fetch');
    let result = await send();
    if (result.status === 401 && basicAuth && credentialScope.has(new URL(request.url).origin) &&
      headers['authorization'] === undefined && challengesBasic(result.headers.get('www-authenticate'))) {
      await result.body?.cancel();
      headers['authorization'] = `Basic ${Buffer.from(`${basicAuth.username}:${basicAuth.password}`).toString('base64')}`;
      result = await send();
    }
    const responseHeaders = Object.fromEntries(result.headers);
    const setCookies = result.headers.getSetCookie();
    if (setCookies.length) responseHeaders['set-cookie'] = setCookies.join('\n');
    const body = await readResponseBody('route.fetch', async () => Buffer.from(await result.arrayBuffer()));
    return webResponse(result.url, result.status, responseHeaders, body);
  }

  /** Let the route decide the actual request, without exposing a browser-generated OPTIONS request. */
  private preflight(session: Session, requestId: string, headers: HeadersMap): Promise<void> {
    return session.send('Fetch.fulfillRequest', {
      requestId, responseCode: 204, responseHeaders: headerEntries({
        'access-control-allow-origin': headers['origin'] ?? '*',
        'access-control-allow-methods': headers['access-control-request-method']!,
        'access-control-allow-credentials': 'true',
        'access-control-allow-headers': headers['access-control-request-headers'] ?? '',
      }),
    });
  }

  /** Takes one snapshot of the handler stack for a paused request. */
  private async route(session: Session, state: SessionState, event: Protocol.Fetch.RequestPausedEvent, interception: Interception): Promise<void> {
    const { requestId, networkId, frameId } = event;
    const { request } = interception;
    // A cross-origin redirect can start a fresh Fetch job with only the Network id in common.
    if (event.redirectedRequestId !== undefined || (networkId && state.requests.get(networkId)?.redirected)) {
      // A redirect retains the starting request's overrides and never enters a test route twice.
      const original = networkId === undefined ? undefined : state.redirects.get(networkId);
      const headers = original?.replace ? original.headers : { ...request.headers, ...original?.headers };
      await session.send('Fetch.continueRequest', { requestId, ...(original === undefined ? {} : { headers: continueHeaders(request, headers) }) });
      return;
    }
    const resume = async ({ headers, postData, ...changes }: ContinueDecision = {}): Promise<void> => {
      const configured = this.configured(changes.url ?? request.url);
      const merged = headers === undefined && configured === undefined ? undefined : { ...lowercaseNames(headers ?? request.headers), ...configured };
      if (merged && changes.url && new URL(changes.url).origin !== new URL(request.url).origin) {
        for (const name of ['cookie', 'authorization', 'proxy-authorization']) {
          if (configured?.[name] === undefined && merged[name] === request.headers[name]) delete merged[name];
        }
      }
      if (networkId && merged) {
        // Never replay Chromium's own cookies or challenge credentials on a redirect.
        const overrides = { ...lowercaseNames(headers ?? {}) };
        if (overrides['authorization'] === request.headers['authorization']) delete overrides['authorization'];
        state.redirects.set(networkId, { headers: { ...overrides, ...configured }, replace: headers !== undefined });
      }
      await session.send('Fetch.continueRequest', {
        requestId, ...changes,
        ...(merged === undefined ? {} : { headers: continueHeaders(request, merged) }),
        ...(postData === undefined ? {} : { postData: Buffer.from(postData).toString('base64') }),
      });
    };
    const abort = async (): Promise<void> => {
      const id = networkId ?? requestId;
      this.aborted.set(request.url, id);
      if (this.aborted.size > 256) this.aborted.delete(this.aborted.keys().next().value!);
      for (const listener of this.abortListeners) {
        try {
          listener(request.url, id, frameId);
        } catch {
          // A failed observer must not leave a paused request hanging.
        }
      }
      await session.send('Fetch.failRequest', { requestId, errorReason: 'Failed' });
    };
    const routes = this.routes.filter((route) => route.matches(request.url) && routeMethodMatches(route.pattern, request.method));
    const next = async (): Promise<void> => {
      const route = routes.shift();
      if (!route) return resume();
      let decision: Promise<void> | undefined;
      const decide = (name: string, act: () => Promise<void>): Promise<void> => {
        if (decision) return Promise.reject(new TestError('ACTION_FAILED', `route handler already decided; ${name} called twice`));
        // Synchronous validation failures leave the handler free to choose another action.
        try {
          decision = act();
        } catch (cause) {
          return Promise.reject(cause);
        }
        decision = decision.catch(async (cause: unknown) => {
          // The page can cancel the request while its route handler is awaiting something else.
          if (cause instanceof ProtocolError && cause.message.endsWith('Invalid InterceptionId.')) return;
          await abort().catch(() => undefined);
          throw cause;
        });
        // A handler may start a decision without awaiting it, then do unrelated work.
        void decision.catch(() => undefined);
        return decision;
      };
      const publicRoute: WebRoute = {
        request,
        fetch: async (...args: unknown[]) => {
          requireNoArguments('route.fetch', args);
          return this.upstream(request, event.request, route.timeoutMs);
        },
        fulfill: (response) => decide('fulfill', () =>
          fulfill(session, requestId, interception, parseFulfill(response, this.settings.projectPath))),
        continue: (overrides) => decide('continue', () => {
          const result = parseContinue(overrides, request.url, this.settings.resolveUrl);
          interception.continued = result;
          return resume(result);
        }),
        fallback: (...args: unknown[]) => decide('fallback', () => {
          requireNoArguments('route.fallback', args);
          return next();
        }),
        abort: (...args: unknown[]) => decide('abort', () => {
          requireNoArguments('route.abort', args);
          return abort();
        }),
      };
      try {
        await route.handler(publicRoute);
        if (!decision) throw new TestError('ACTION_FAILED', 'route handler returned without calling fulfill, continue, fallback, or abort');
        await decision;
      } catch (cause) {
        this.settings.handlers.fail(cause instanceof Error ? cause : new TestError('ACTION_FAILED', `route handler failed: ${message(cause)}`));
        if (!decision) await abort().catch(() => undefined);
        else await decision.catch(() => undefined);
      }
    };
    await next();
  }
}
