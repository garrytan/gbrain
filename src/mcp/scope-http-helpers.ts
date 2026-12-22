import type { Request, Response } from 'express';

export const CACHE_CONTROL_NO_STORE = 'no-store';
const swallowError = () => {};

export function enforceNoStoreHeader(res: Response): void {
  const origSetHeader = res.setHeader.bind(res);
  origSetHeader('Cache-Control', CACHE_CONTROL_NO_STORE);
  res.setHeader = ((name: string, value: number | string | readonly string[]) => {
    if (name.toLowerCase() === 'cache-control') {
      return origSetHeader('Cache-Control', CACHE_CONTROL_NO_STORE);
    }
    return origSetHeader(name, value);
  }) as typeof res.setHeader;
  const origWriteHead = res.writeHead.bind(res);
  res.writeHead = ((statusCode: number, ...rest: unknown[]) => {
    const rewriteHeaders = (hdrs: unknown): unknown => {
      if (Array.isArray(hdrs)) {
        const out = [...hdrs];
        let found = false;
        for (let i = 0; i < out.length - 1; i += 2) {
          if (typeof out[i] === 'string' && out[i].toLowerCase() === 'cache-control') {
            out[i + 1] = CACHE_CONTROL_NO_STORE;
            found = true;
          }
        }
        if (!found) out.push('Cache-Control', CACHE_CONTROL_NO_STORE);
        return out;
      }
      if (hdrs && typeof hdrs === 'object') {
        const copy: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(hdrs as Record<string, unknown>)) {
          if (k.toLowerCase() !== 'cache-control') copy[k] = v;
        }
        copy['Cache-Control'] = CACHE_CONTROL_NO_STORE;
        return copy;
      }
      return hdrs;
    };
    if (rest.length === 1 && rest[0] && typeof rest[0] === 'object') {
      rest[0] = rewriteHeaders(rest[0]);
    } else if (rest.length >= 2 && rest[1] && typeof rest[1] === 'object') {
      rest[1] = rewriteHeaders(rest[1]);
    } else {
      origSetHeader('Cache-Control', CACHE_CONTROL_NO_STORE);
    }
    return (origWriteHead as (...a: unknown[]) => Response)(statusCode, ...rest);
  }) as typeof res.writeHead;
}

/**
 * Send a sanitized scoped HTTP error with Connection: close and Cache-Control: no-store,
 * closing the socket cleanly ONLY after the response finishes flushing (never calling
 * req.destroy() prematurely, which would drop TCP before 413/504 reaches the client).
 */
export function sendClosedScopedHttpError(
  req: Request,
  res: Response,
  err: { readonly http_status: number; readonly code: string; readonly message: string },
): void {
  enforceNoStoreHeader(res);
  res.setHeader('Connection', 'close');
  if (req.listenerCount('error') === 0) req.on('error', swallowError);
  res.once('finish', () => {
    const sock = req.socket;
    if (sock && !sock.destroyed) sock.end();
  });
  res.status(err.http_status).json(err);
}

/**
 * Read a bounded HTTP request body stream without ever calling req.destroy() before finish().
 * Keeps an error listener attached during non-ok teardown so a socket reset in the microtask
 * before sendClosedScopedHttpError never triggers an uncaught 'error' event.
 */
export async function readBoundedStreamBody(
  req: Request,
  bodyCap: number,
  timeoutMs: number,
): Promise<{ status: 'ok'; buffer: Buffer } | { status: 'too_large'; bytes: number } | { status: 'timeout' } | { status: 'error' }> {
  if (req.destroyed) return { status: 'error' };
  if (req.readableEnded) return { status: 'ok', buffer: Buffer.alloc(0) };
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (outcome: { status: 'ok'; buffer: Buffer } | { status: 'too_large'; bytes: number } | { status: 'timeout' } | { status: 'error' }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (outcome.status !== 'ok' && req.listenerCount('error') <= 1) {
        req.on('error', swallowError);
      }
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onError);
      req.removeListener('close', onClose);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      req.pause();
      finish({ status: 'timeout' });
    }, Math.max(1, timeoutMs));
    timer.unref?.();
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.byteLength;
      if (total > bodyCap) {
        req.pause();
        finish({ status: 'too_large', bytes: total });
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => finish({ status: 'ok', buffer: Buffer.concat(chunks, total) });
    const onError = () => finish({ status: 'error' });
    const onClose = () => {
      if (!req.readableEnded) finish({ status: 'error' });
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onError);
    req.on('close', onClose);
  });
}
