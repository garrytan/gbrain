/**
 * `fetch` for GBrain Helper: connects straight to the address in the URL and returns a redirect instead of following it.
 * Every call to the helper goes through here, never through the global `fetch`.
 * On a Mac, a request to the Mac itself is sent only when a program of the current user is listening at that address.
 */
import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { request } from 'node:http';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';

const THIS_MAC = { platform: process.platform as string, lsof: '/usr/sbin/lsof' };

/** Nothing was sent: the helper isn't running for the current macOS user. */
export class HelperNotOursError extends Error {
  override name = 'HelperNotOursError';
}

/** `0.0.0.0`, `::` and IPv4-mapped addresses reach this Mac too. lsof never names one, so they are refused. */
const isThisMac = (address: string): boolean => /^(127\.|0\.0\.0\.0$|::1?$|::ffff:)/i.test(address)
  || Object.values(networkInterfaces()).some(list => list?.some(entry => entry.address === address));

/** GBrain Helper listens on IPv4 only. */
async function resolve(name: string): Promise<string> {
  const found = await lookup(name, { all: true });
  return (found.find(entry => entry.family === 4) ?? found[0]!).address;
}

export async function directFetch(url: string, init: RequestInit, mac = THIS_MAC): Promise<Response> {
  const target = new URL(url);
  if (mac.platform !== 'darwin') return send(target, init);
  const name = target.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const address = isIP(name) ? name : name === 'localhost' ? '127.0.0.1' : await resolve(name);
  if (isThisMac(address)) {
    init.signal?.throwIfAborted();
    const port = target.port || '80';
    const listener = `${isIP(address) === 6 ? `[${address}]` : address}:${port}`;
    const { stdout } = await promisify(execFile)(mac.lsof, ['-nP', '-a', '-u', String(process.getuid?.()), `-iTCP:${port}`, '-sTCP:LISTEN', '-Fn'],
      { timeout: 5_000, killSignal: 'SIGKILL', signal: init.signal ?? undefined }).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? '' }));
    init.signal?.throwIfAborted();
    if (!stdout.split('\n').includes(`n${listener}`)) throw new HelperNotOursError(`no program of the current macOS user is listening on ${listener}, so nothing was sent`);
  }
  return send(target, init, address);
}

const send = (url: URL, init: RequestInit, address?: string): Promise<Response> => new Promise((resolve, reject) => {
  const signal = init.signal ?? undefined;
  if (signal?.aborted) return reject(signal.reason);
  const req = request(url, { method: init.method ?? 'GET', headers: { ...Object.fromEntries(new Headers(init.headers)), host: url.host }, agent: false, ...(address ? { hostname: address } : {}) }, res => {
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
