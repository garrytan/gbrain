import type { Request, Response } from 'express';

export const CACHE_CONTROL_NO_STORE = 'no-store';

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

export async function readBoundedStreamBody(
  req: Request,
  bodyCap: number,
  timeoutMs: number,
): Promise<{ status: 'ok'; buffer: Buffer } | { status: 'too_large'; bytes: number } | { status: 'timeout' } | { status: 'error' }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (outcome: { status: 'ok'; buffer: Buffer } | { status: 'too_large'; bytes: number } | { status: 'timeout' } | { status: 'error' }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onError);
      resolve(outcome);
    };
    const abortStream = () => {
      req.on('error', () => {});
      req.destroy();
    };
    const timer = setTimeout(() => {
      abortStream();
      finish({ status: 'timeout' });
    }, Math.max(1, timeoutMs));
    timer.unref?.();
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.byteLength;
      if (total > bodyCap) {
        abortStream();
        finish({ status: 'too_large', bytes: total });
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => finish({ status: 'ok', buffer: Buffer.concat(chunks, total) });
    const onError = () => finish({ status: 'error' });
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onError);
  });
}
