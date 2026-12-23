/**
 * `fetch` for GBrain Helper: connects straight to the address in the URL and returns a redirect instead of following it.
 * Every call to the helper goes through here, never through the global `fetch`.
 */
import { request } from 'node:http';
import { Readable } from 'node:stream';

export const directFetch = (url: string, init: RequestInit): Promise<Response> => new Promise((resolve, reject) => {
  const signal = init.signal ?? undefined;
  if (signal?.aborted) return reject(signal.reason);
  const req = request(url, { method: init.method ?? 'GET', headers: Object.fromEntries(new Headers(init.headers)), agent: false }, res => {
    signal?.addEventListener('abort', () => res.destroy(signal.reason), { once: true });
    const headers = new Headers();
    for (const [name, value] of Object.entries(res.headers)) if (value !== undefined) headers.set(name, String(value));
    const status = res.statusCode ?? 502;
    const empty = status === 204 || status === 205 || status === 304;
    if (empty) res.resume();
    resolve(new Response(empty ? null : Readable.toWeb(res) as unknown as ReadableStream, { status, headers }));
  });
  signal?.addEventListener('abort', () => req.destroy(signal.reason), { once: true });
  req.on('error', reject);
  req.end(init.body as string | Uint8Array | undefined);
});
