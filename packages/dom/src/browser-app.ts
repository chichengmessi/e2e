import { ConfigurationError, resolveNavigationUrl, type NormalizedBaseUrl } from '@e2e-dev/core/engine';

export interface BrowserApp {
  readonly base: NormalizedBaseUrl;
  readonly file: boolean;
  readonly origin: string | undefined;
  readonly site: string | undefined;
}

/** Resolve the browser's navigation base, credential origin and frame site at configuration time. */
export function browserApp(url: string | undefined): BrowserApp {
  if (typeof url !== 'string' || url.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', 'a browser needs app.url, such as http://localhost:3000');
  }
  const base = normalizeBaseUrl(url.trim());
  const file = base.origin === 'file://';
  return { base, file, origin: file ? undefined : base.origin, site: file ? undefined : siteOf(new URL(base.href).hostname) };
}

/** A colon followed by a port belongs to the host, even in file:8443/report. */
function normalizeBaseUrl(raw: string): NormalizedBaseUrl {
  const explicit = /^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i.test(raw);
  const url = URL.parse(explicit ? raw : `https://${raw}`);
  if (!url) throw new ConfigurationError('INVALID_APP_URL', 'invalid app URL');
  if (url.username || url.password) throw new ConfigurationError('INVALID_APP_URL', 'app URL must not contain userinfo');
  if (url.href.includes('?')) throw new ConfigurationError('INVALID_APP_URL', 'app URL must not contain a query');
  if (url.href.includes('#')) throw new ConfigurationError('INVALID_APP_URL', 'app URL must not contain a fragment');
  if (url.protocol === 'file:') {
    const base = { href: url.href, origin: 'file://', basePath: url.pathname };
    const problem = leftFileApp(url.href, base);
    if (problem !== undefined) throw new ConfigurationError('INVALID_APP_URL', problem);
    return base;
  }
  const host = url.hostname.replace(/\.$/, '');
  const local = host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);
  // Reparse with the correct scheme so a literal port 443 survives on loopback.
  if (!explicit && local) return normalizeBaseUrl(`http://${raw}`);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ConfigurationError('INVALID_APP_URL', 'app URL must be http(s) or file:');
  if (url.protocol === 'http:' && !local) throw new ConfigurationError('INVALID_APP_URL', 'plain HTTP is allowed only for loopback hosts');
  if (url.port === '0') throw new ConfigurationError('INVALID_APP_URL', 'app.url requires a fixed port');
  return { href: url.href, origin: url.origin, basePath: url.pathname };
}

/** Use the same decoded path and symlink checks for a page-initiated navigation as for a typed URL. */
export function leftFileApp(location: string | undefined, base: NormalizedBaseUrl): string | undefined {
  if (base.origin !== 'file://' || location === undefined || URL.parse(location)?.protocol !== 'file:') return undefined;
  try {
    resolveNavigationUrl(location, base);
    return undefined;
  } catch (cause) {
    if (cause instanceof ConfigurationError) return cause.message;
    throw cause;
  }
}

/** Match the host grouping used by sameSite for child frames. */
function siteOf(host: string): string {
  if (host.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return host;
  const labels = host.split('.');
  if (labels.length <= 2) return host;
  const keep = labels.at(-1)!.length === 2 && labels.at(-2)!.length <= 3 ? 3 : 2;
  return labels.slice(-keep).join('.');
}
