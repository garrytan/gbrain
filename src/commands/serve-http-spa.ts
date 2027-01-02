/**
 * Admin SPA serving for `gbrain serve --http` (v0.36.x #1090): admin/dist
 * from disk when started in gbrain's own checkout, otherwise the embedded
 * asset manifest compiled into the binary.
 */
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import path from 'node:path';
import fs from 'node:fs';
import express, { type Express, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import type { ServeHttpContext } from './serve-http.ts';

/** One built page of admin/dist by its file name, from the same place the dashboard is served from. */
export async function builtPage(name: string): Promise<Buffer | null> {
  const path = await import('path'), fs = await import('fs');
  const own = path.join(process.cwd(), 'src', 'commands', 'serve-http-spa.ts'), dev = path.join(process.cwd(), 'admin', 'dist', name);
  if (fileURLToPath(import.meta.url) === own && fs.existsSync(dev)) return fs.readFileSync(dev);
  const { ADMIN_ASSETS } = await import('../admin-embedded.ts'), asset = ADMIN_ASSETS[`/admin/${name}`];
  return asset ? fs.readFileSync(asset.path) : null;
}

/** Content-hashed Vite assets never change for a given filename. */
export const ADMIN_ASSET_IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';

// Vite emits `<name>-<8-char hash>.<ext>` under assets/. Only those are safe
// to pin forever; anything else under /admin (index.html, SPA routes) stays
// revalidated (the global admin middleware keeps `Cache-Control: no-store`).
const HASHED_ASSET_RE = /^\/admin\/assets\/.+-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$/;

export function isImmutableAdminAsset(requestPath: string): boolean {
  return HASHED_ASSET_RE.test(requestPath);
}

export type AdminAssetEncoding = 'br' | 'gzip';

/** Parse Accept-Encoding and pick br (preferred) or gzip, honoring q-values. */
export function pickAdminAssetEncoding(header: string | string[] | undefined): AdminAssetEncoding | null {
  if (!header) return null;
  const value = Array.isArray(header) ? header.join(',') : header;
  let brQ: number | undefined;
  let gzipQ: number | undefined;
  let starQ: number | undefined;
  for (const part of value.split(',')) {
    const [rawName, ...params] = part.trim().split(';');
    const name = rawName?.trim().toLowerCase();
    if (!name) continue;
    let q = 1;
    for (const param of params) {
      const m = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(param);
      if (m) {
        const parsed = Number(m[1]);
        q = Number.isFinite(parsed) ? Math.min(1, Math.max(0, parsed)) : 0;
      }
    }
    if (name === 'br') brQ = q;
    else if (name === 'gzip' || name === 'x-gzip') gzipQ = q;
    else if (name === '*') starQ = q;
  }
  const qBr = brQ ?? starQ ?? 0;
  const qGzip = gzipQ ?? starQ ?? 0;
  if (qBr > 0 && qBr >= qGzip) return 'br';
  if (qGzip > 0) return 'gzip';
  return null;
}

/** Compress once; callers cache the result per (content, encoding). */
export function encodeAdminAsset(raw: Buffer, encoding: AdminAssetEncoding): Buffer {
  if (encoding === 'br') {
    // q9 is ~8ms on the current 269KB bundle vs ~420ms for q11; the size
    // difference is ~5KB, not worth blocking the event loop on first hit.
    return brotliCompressSync(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 9,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    });
  }
  return gzipSync(raw, { level: 9 });
}

/**
 * Send one asset, applying the immutable cache policy and negotiating
 * br/gzip for content-hashed assets. Range requests and non-GET/HEAD fall
 * back to the raw bytes so byte-range semantics stay intact.
 */
export function sendAdminAsset(
  req: Request,
  res: Response,
  mime: string,
  raw: Buffer,
  encoded: (encoding: AdminAssetEncoding) => Buffer,
): void {
  res.setHeader('Content-Type', mime);
  const requestPath = req.baseUrl + req.path;
  if (isImmutableAdminAsset(requestPath)) {
    res.setHeader('Cache-Control', ADMIN_ASSET_IMMUTABLE_CACHE);
    res.setHeader('Vary', 'Accept-Encoding');
    if ((req.method === 'GET' || req.method === 'HEAD') && !req.headers.range) {
      const encoding = pickAdminAssetEncoding(req.headers['accept-encoding']);
      if (encoding) {
        const body = encoded(encoding);
        res.setHeader('Content-Encoding', encoding);
        res.setHeader('Content-Length', String(body.length));
        res.send(body);
        return;
      }
    }
  }
  res.send(raw);
}

// Minimal map for the dev-branch compressed responses (express.static handles
// the raw/fallback path's Content-Type itself).
const DEV_MIME: Record<string, string> = {
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * Wrap express.static (dev admin/dist branch) with br/gzip + immutable cache
 * for content-hashed assets. Non-asset paths, range requests and clients
 * without a supported encoding fall through to express.static unchanged.
 */
export function withAdminAssetCompression(distPath: string, staticHandler: RequestHandler): RequestHandler {
  const cache = new Map<string, { mtimeMs: number; size: number; br?: Buffer; gzip?: Buffer }>();
  return function adminStaticWithCompression(req: Request, res: Response, next: NextFunction) {
    const reqPath = req.baseUrl + req.path;
    if (req.method !== 'GET' && req.method !== 'HEAD') return staticHandler(req, res, next);
    if (!isImmutableAdminAsset(reqPath)) return staticHandler(req, res, next);
    if (req.headers.range) return staticHandler(req, res, next);
    const encoding = pickAdminAssetEncoding(req.headers['accept-encoding']);
    if (!encoding) return staticHandler(req, res, next);
    let rel: string;
    try {
      rel = decodeURIComponent(reqPath.slice('/admin/'.length));
    } catch {
      return staticHandler(req, res, next);
    }
    const filePath = path.resolve(distPath, rel);
    if (filePath !== distPath && !filePath.startsWith(distPath + path.sep)) {
      return staticHandler(req, res, next);
    }
    let stat: import('node:fs').Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return staticHandler(req, res, next);
    }
    if (!stat.isFile()) return staticHandler(req, res, next);
    let raw: Buffer;
    try {
      raw = fs.readFileSync(filePath);
    } catch {
      return staticHandler(req, res, next);
    }
    const key = `${filePath}:${stat.mtimeMs}:${stat.size}`;
    let slot = cache.get(key);
    if (!slot) {
      // Drop stale variants for the same file (dev rebuild with same name).
      for (const old of cache.keys()) if (old.startsWith(filePath + ':')) cache.delete(old);
      slot = { mtimeMs: stat.mtimeMs, size: stat.size };
      cache.set(key, slot);
    }
    const entry = slot;
    const mime = DEV_MIME[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
    sendAdminAsset(req, res, mime, raw, (enc) => {
      if (!entry[enc]) entry[enc] = encodeAdminAsset(raw, enc);
      return entry[enc]!;
    });
  };
}

export async function mountSpa(app: Express, ctx: ServeHttpContext): Promise<void> {
  const { oauthProvider } = ctx;
  // ---------------------------------------------------------------------------
  // Admin SPA static files (v0.36.x #1090)
  // ---------------------------------------------------------------------------
  // Two-tier resolution:
  //   1. Dev path — admin/dist of the checkout this file is in, when gbrain
  //      is started there. Vite rebuilds land here first, so devs hacking on
  //      the SPA see changes without re-running build-admin-embedded.
  //   2. Binary path — `src/admin-embedded.ts` exports `ADMIN_ASSETS`, a
  //      manifest of request-path → resolved-path keyed by every file in
  //      admin/dist at generation time. Bun's `with { type: 'file' }` ESM
  //      imports resolve correctly inside the compiled binary, so a
  //      globally-installed `gbrain serve --http` actually serves /admin
  //      instead of 404. Pre-fix the cwd-relative path was the ONLY
  //      resolution path, and every fresh install of the compiled binary
  //      hit 404 on /admin (issue #1090).
  const path = await import('path');
  const fs = await import('fs');
  const adminDistPath = path.join(process.cwd(), 'admin', 'dist');
  const ownFile = path.join(process.cwd(), 'src', 'commands', 'serve-http-spa.ts');
  const useDevPath = fileURLToPath(import.meta.url) === ownFile && fs.existsSync(adminDistPath);
  if (useDevPath) {
    app.use('/admin', withAdminAssetCompression(adminDistPath, express.static(adminDistPath, {
      setHeaders(res, filePath) {
        const rel = '/' + path.relative(adminDistPath, filePath).split(path.sep).join('/');
        if (isImmutableAdminAsset('/admin' + rel)) {
          res.setHeader('Cache-Control', ADMIN_ASSET_IMMUTABLE_CACHE);
          res.setHeader('Vary', 'Accept-Encoding');
        }
      },
    })));
    app.get('/admin/{*path}', (req: Request, res: Response, next: NextFunction) => {
      if (req.path.startsWith('/admin/api/') || req.path === '/admin/events' || req.path === '/admin/login' || req.path === '/admin/grants' || req.path.startsWith('/admin/grants/') || req.path === '/admin/handoff' || req.path.startsWith('/admin/handoff/')) {
        return next();
      }
      res.sendFile('index.html', { root: adminDistPath }); // Exclude hidden checkout ancestors from dotfile checks.
    });
  } else {
    // Embedded path. Read assets from the generated manifest. Cache the
    // bytes per asset on first request — these never change for a given
    // binary, so subsequent requests skip the fs read. Compressed variants
    // are cached lazily per asset + encoding as well.
    const { ADMIN_ASSETS, ADMIN_INDEX_HTML } = await import('../admin-embedded.ts');
    const cache = new Map<string, Buffer>();
    const encodedCache = new Map<string, { br?: Buffer; gzip?: Buffer }>();
    function loadAsset(asset: { path: string }): Buffer {
      const hit = cache.get(asset.path);
      if (hit) return hit;
      const buf = fs.readFileSync(asset.path);
      cache.set(asset.path, buf);
      return buf;
    }
    // Bare /admin (no trailing slash) never matches the '/admin/{*path}'
    // pattern below — path-to-regexp requires the literal '/' that
    // precedes the wildcard segment. The dev-path branch above doesn't need
    // this: express.static() issues its own redirect-to-trailing-slash for
    // a directory index request. Mirror that behavior explicitly here.
    // Express route matching is non-strict by default, so the '/admin'
    // pattern below also matches '/admin/' — guard on the exact path so
    // it doesn't shadow the '/admin/{*path}' handler and redirect-loop.
    app.get('/admin', (req: Request, res: Response, next: NextFunction) => {
      if (req.path !== '/admin') {
        return next();
      }
      const pendingId = req.query.oauth_request;
    if (pendingId !== undefined && !oauthProvider.grants.hasPending(pendingId)) {
      res.status(410).send('This OAuth request expired, completed, or the server restarted. Restart authorization in the native client and ask the server administrator for a new login link with the new pending-request ID.');
      return;
    }
    res.redirect(oauthProvider.grants.hasPending(pendingId)
      ? `/admin/?oauth_request=${pendingId}#oauth-consent` : '/admin/');
    });
    app.get('/admin/{*path}', (req: Request, res: Response, next: NextFunction) => {
      if (req.path.startsWith('/admin/api/') || req.path === '/admin/events' || req.path === '/admin/login' || req.path === '/admin/grants' || req.path.startsWith('/admin/grants/') || req.path === '/admin/handoff' || req.path.startsWith('/admin/handoff/')) {
        return next();
      }
      const hit = ADMIN_ASSETS[req.path];
      if (hit) {
        const raw = loadAsset(hit);
        sendAdminAsset(req, res, hit.mime, raw, (encoding) => {
          let slot = encodedCache.get(hit.path);
          if (!slot) {
            slot = {};
            encodedCache.set(hit.path, slot);
          }
          if (!slot[encoding]) slot[encoding] = encodeAdminAsset(raw, encoding);
          return slot[encoding]!;
        });
        return;
      }
      // SPA fallback — every unmatched /admin/* route resolves to index.html
      // so client-side routing takes over (login, dashboard, agents, ...).
      if (ADMIN_INDEX_HTML) {
        res.setHeader('Content-Type', ADMIN_INDEX_HTML.mime);
        res.send(loadAsset(ADMIN_INDEX_HTML));
        return;
      }
      res.status(404).send('admin SPA not available');
    });
  }
}
