/**
 * The only way GBrain Connect reaches the network. A request goes to HTTPS on
 * a public address, checked and pinned after DNS, and never follows a
 * redirect. A service the owner put on this computer (http on loopback) may
 * use loopback too; a public service can't point GBrain at it.
 */
import { createPinnedHttpFetch, HttpProxyError } from '../core/guarded-http.ts';
import { assertSecureEndpoint } from '../core/harness/credentials.ts';
import { SSRFError, validateAndResolveUrl } from '../core/ssrf-validate.ts';

const REQUEST_TIMEOUT_MS = 30_000;
/** Bun decodes the body here, because an MCP answer can be a stream. */
const pinned = createPinnedHttpFetch(((url: string, init: RequestInit) => fetch(url, { ...init, redirect: 'error', decompress: true } as RequestInit)) as typeof fetch);

/** The request was stopped here and never left this computer. */
export const neverSent = (e: unknown) => e instanceof SSRFError || e instanceof HttpProxyError;

const onLoopback = (url: URL) => url.protocol === 'http:';

/** Throws unless `address` is one GBrain may contact on behalf of the service at `serviceUrl`. */
export function assertServiceAddress(address: string, serviceUrl: string): void {
  assertSecureEndpoint(address);
  if (onLoopback(new URL(address)) && !onLoopback(new URL(serviceUrl))) throw new Error('A public service may not send GBrain to an address on this computer');
}

/** `beforeSend` runs after DNS, with nothing in between it and the request, and stops the request by throwing. */
export function serviceFetch(serviceUrl: string, beforeSend?: (method: string) => void): (input: string | URL, init?: RequestInit) => Promise<Response> {
  return async (input, init = {}) => {
    const url = new URL(input);
    assertServiceAddress(url.href, serviceUrl);
    const target = onLoopback(url)
      ? { resolvedUrl: url.href, resolvedIp: url.hostname, originalHost: '', ipv6: false }
      : await validateAndResolveUrl(url.href);
    const method = init.method ?? 'GET';
    beforeSend?.(method);
    return pinned(target, url, {
      method, headers: new Headers(init.headers), ...(init.body == null ? {} : { body: String(init.body) }),
      signal: init.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  };
}
