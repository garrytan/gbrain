/**
 * The only way GBrain Connect reaches the network. A request goes to HTTPS on
 * a public address, checked and pinned after DNS, and never follows a
 * redirect. A service the owner put on this computer (http on loopback) may
 * use loopback too; a public service can't point GBrain at it. A service that
 * answers slowly, endlessly or compressed can't tie GBrain up or fill its memory.
 */
import { createPinnedHttpFetch, HttpBodyError, HttpProxyError, type PinnedHttpTarget } from '../core/guarded-http.ts';
import { assertSecureEndpoint } from '../core/harness/credentials.ts';
import { SSRFError, validateAndResolveUrl } from '../core/ssrf-validate.ts';

/** The whole request, with its answer. */
const REQUEST_TIMEOUT_MS = 60_000;
export const MAX_ANSWER_BYTES = 10 * 1024 * 1024;

/** An MCP answer can be a stream, so its bytes are counted while they pass. */
function bounded(res: Response): Response {
  const encoding = res.headers.get('content-encoding')?.trim().toLowerCase();
  if (encoding && encoding !== 'identity') {
    void res.body?.cancel();
    throw new HttpBodyError('UNSUPPORTED_ENCODING', 'The service sent a compressed answer, although it was asked not to');
  }
  if (!res.body || res.status === 204 || res.status === 304) return res;
  let left = MAX_ANSWER_BYTES;
  const body = res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, out) {
      left -= chunk.byteLength;
      if (left < 0) throw new HttpBodyError('BODY_TOO_LARGE', 'The answer is too large');
      out.enqueue(chunk);
    },
  }));
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

const pinned = createPinnedHttpFetch((async (url: string, init: RequestInit) => {
  const headers = new Headers(init.headers);
  headers.set('accept-encoding', 'identity');
  return bounded(await fetch(url, { ...init, headers, redirect: 'error' }));
}) as typeof fetch);

/** The request was stopped here and never left this computer. */
export const neverSent = (e: unknown) => e instanceof SSRFError || e instanceof HttpProxyError;

const onLoopback = (url: URL) => url.protocol === 'http:';

/** Throws unless `address` is one GBrain may contact on behalf of the service at `serviceUrl`. */
export function assertServiceAddress(address: string, serviceUrl: string): void {
  assertSecureEndpoint(address);
  if (onLoopback(new URL(address)) && !onLoopback(new URL(serviceUrl))) throw new Error('A public service may not send GBrain to an address on this computer');
}

/** Where a request to `address` really goes. Throws unless the owner's service may send GBrain, or the owner's browser, there. */
export async function resolveServiceAddress(address: string, serviceUrl: string): Promise<PinnedHttpTarget> {
  assertServiceAddress(address, serviceUrl);
  const url = new URL(address);
  return onLoopback(url) ? { resolvedUrl: url.href, resolvedIp: url.hostname, originalHost: '', ipv6: false } : validateAndResolveUrl(url.href);
}

/** `beforeSend` runs after DNS, with nothing in between it and the request, and stops the request by throwing. */
export function serviceFetch(serviceUrl: string, beforeSend?: (method: string) => void): (input: string | URL, init?: RequestInit) => Promise<Response> {
  return async (input, init = {}) => {
    const url = new URL(input);
    const target = await resolveServiceAddress(url.href, serviceUrl);
    const method = init.method ?? 'GET';
    beforeSend?.(method);
    return pinned(target, url, {
      method, headers: new Headers(init.headers), ...(init.body == null ? {} : { body: String(init.body) }),
      signal: AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...(init.signal ? [init.signal] : [])]),
    });
  };
}
