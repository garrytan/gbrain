/**
 * `fetch` for GBrain Helper: connects straight to the address in the URL and returns a redirect instead of following it.
 * Every call to the helper goes through here, never through the global `fetch`.
 * On a Mac, a request to the Mac itself is sent only when the current user's own program is listening there.
 */
import { execFile } from 'node:child_process';
import { request } from 'node:http';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';

const THIS_MAC = { platform: process.platform as string, lsof: '/usr/sbin/lsof' };

export async function directFetch(url: string, init: RequestInit, mac = THIS_MAC): Promise<Response> {
  const target = new URL(url);
  if (target.hostname === 'localhost') target.hostname = '127.0.0.1';
  if (mac.platform === 'darwin' && /^(127\.[\d.]+|\[::1\])$/.test(target.hostname)) {
    init.signal?.throwIfAborted();
    const address = `${target.hostname}:${target.port || 80}`;
    const { stdout } = await promisify(execFile)(mac.lsof, ['-nP', '-a', '-u', String(process.getuid?.()), `-iTCP:${target.port || 80}`, '-sTCP:LISTEN', '-Fn'], { timeout: 5_000 })
      .catch(() => ({ stdout: '' }));
    if (!stdout.split('\n').includes(`n${address}`)) throw new Error(`no program of the current macOS user is listening on ${address}`);
  }
  return send(target, init);
}

const send = (url: URL, init: RequestInit): Promise<Response> => new Promise((resolve, reject) => {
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
