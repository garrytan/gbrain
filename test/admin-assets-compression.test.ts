/**
 * Admin SPA asset delivery: content-hashed assets under /admin/assets/ are
 * served brotli (preferred) or gzip per Accept-Encoding, with an immutable
 * Cache-Control, in BOTH the dev express.static branch and the embedded
 * manifest branch. /admin/ and /admin/index.html stay uncached.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import express from 'express';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import {
  ADMIN_ASSET_IMMUTABLE_CACHE,
  isImmutableAdminAsset,
  mountSpa,
  pickAdminAssetEncoding,
} from '../src/commands/serve-http-spa.ts';

// Resolve the currently built entry assets from admin/dist/index.html so the
// tests track Vite rebuilds (hashed filenames/sizes change).
const DIST_INDEX = readFileSync(new URL('../admin/dist/index.html', import.meta.url), 'utf8');
const JS_PATH = /src="(\/admin\/assets\/[^"]+\.js)"/.exec(DIST_INDEX)![1]!;
const CSS_PATH = /href="(\/admin\/assets\/[^"]+\.css)"/.exec(DIST_INDEX)![1]!;
function rawAsset(requestPath: string): Buffer {
  return readFileSync(fileURLToPath(new URL('../admin/dist/' + requestPath.slice('/admin/'.length), import.meta.url)));
}
const JS_RAW = rawAsset(JS_PATH);
const CSS_RAW = rawAsset(CSS_PATH);

type RawResponse = { status: number; headers: http.IncomingHttpHeaders; body: Buffer };

function request(port: number, path: string, opts: { method?: string; headers?: Record<string, string> } = {}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method: opts.method ?? 'GET', headers: opts.headers ?? {} },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function startApp(app: express.Express): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        port: addr.port,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

// Mirrors the production global /admin header middleware in serve-http.ts.
function makeApp(): express.Express {
  const app = express();
  app.use((req, res, next) => {
    if (req.path === '/admin' || req.path.startsWith('/admin/')) {
      res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' });
    }
    next();
  });
  return app;
}

const ctx = { oauthProvider: { grants: { hasPending: () => false } } } as never;

describe('admin asset encoding negotiation helpers', () => {
  test('picks br over gzip, honors q=0 and wildcards', () => {
    expect(pickAdminAssetEncoding('gzip, deflate, br')).toBe('br');
    expect(pickAdminAssetEncoding('gzip, br;q=0.1')).toBe('gzip');
    expect(pickAdminAssetEncoding('br;q=0, gzip')).toBe('gzip');
    expect(pickAdminAssetEncoding('br;q=0, *')).toBe('gzip');
    expect(pickAdminAssetEncoding('deflate')).toBeNull();
    expect(pickAdminAssetEncoding('identity')).toBeNull();
    expect(pickAdminAssetEncoding('*')).toBe('br');
    expect(pickAdminAssetEncoding(undefined)).toBeNull();
  });

  test('only content-hashed /admin/assets files are immutable', () => {
    expect(isImmutableAdminAsset(JS_PATH)).toBe(true);
    expect(isImmutableAdminAsset(CSS_PATH)).toBe(true);
    expect(isImmutableAdminAsset('/admin/index.html')).toBe(false);
    expect(isImmutableAdminAsset('/admin/')).toBe(false);
    expect(isImmutableAdminAsset('/admin/assets/unhashed.js')).toBe(false);
  });
});

describe('admin assets — dev express.static branch', () => {
  let server: { port: number; close: () => Promise<void> };

  beforeAll(async () => {
    // Repo root has admin/dist, so mountSpa selects the dev branch.
    const app = makeApp();
    await mountSpa(app, ctx);
    server = await startApp(app);
  });

  afterAll(async () => { await server?.close(); });

  test('JS: br response carries immutable cache, Content-Encoding and valid compressed bytes', async () => {
    const res = await request(server.port, JS_PATH, { headers: { 'Accept-Encoding': 'gzip, br' } });
    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe('br');
    expect(res.headers['cache-control']).toBe(ADMIN_ASSET_IMMUTABLE_CACHE);
    expect(res.headers['vary']).toMatch(/Accept-Encoding/i);
    expect(res.headers['content-type']).toMatch(/javascript/);
    expect(Number(res.headers['content-length'])).toBe(res.body.length);
    const raw = JS_RAW;
    expect(brotliDecompressSync(res.body).equals(raw)).toBe(true);
    expect(res.body.length).toBeLessThan(raw.length);
  });

  test('JS: gzip fallback when br is refused', async () => {
    const res = await request(server.port, JS_PATH, { headers: { 'Accept-Encoding': 'br;q=0, gzip' } });
    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(res.headers['cache-control']).toBe(ADMIN_ASSET_IMMUTABLE_CACHE);
    const raw = JS_RAW;
    expect(gunzipSync(res.body).equals(raw)).toBe(true);
    expect(res.body.length).toBeLessThan(raw.length);
  });

  test('CSS: compressed + immutable; no Accept-Encoding -> raw + immutable', async () => {
    const compressed = await request(server.port, CSS_PATH, { headers: { 'Accept-Encoding': 'br' } });
    expect(compressed.status).toBe(200);
    expect(compressed.headers['content-encoding']).toBe('br');
    expect(compressed.headers['cache-control']).toBe(ADMIN_ASSET_IMMUTABLE_CACHE);
    const raw = CSS_RAW;
    expect(brotliDecompressSync(compressed.body).equals(raw)).toBe(true);

    const plain = await request(server.port, CSS_PATH);
    expect(plain.status).toBe(200);
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.headers['cache-control']).toBe(ADMIN_ASSET_IMMUTABLE_CACHE);
    expect(plain.body.equals(raw)).toBe(true);
  });

  test('HEAD returns headers without body', async () => {
    const res = await request(server.port, JS_PATH, { method: 'HEAD', headers: { 'Accept-Encoding': 'br' } });
    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe('br');
    expect(res.headers['cache-control']).toBe(ADMIN_ASSET_IMMUTABLE_CACHE);
    expect(res.body.length).toBe(0);
    expect(Number(res.headers['content-length'])).toBeGreaterThan(0);
  });

  test('/admin/ and /admin/index.html stay non-immutable (no-store)', async () => {
    for (const p of ['/admin/', '/admin/index.html']) {
      const res = await request(server.port, p, { headers: { 'Accept-Encoding': 'gzip, br' } });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.body.toString('utf8')).toContain('GBrain Admin');
    }
  });
});

describe('admin assets — embedded manifest branch', () => {
  let server: { port: number; close: () => Promise<void> };
  let prevCwd: string;

  beforeAll(async () => {
    prevCwd = process.cwd();
    // No admin/dist next to cwd -> mountSpa falls back to ADMIN_ASSETS.
    const empty = mkdtempSync(join(tmpdir(), 'gbrain-admin-embedded-'));
    process.chdir(empty);
    try {
      const app = makeApp();
      await mountSpa(app, ctx);
      server = await startApp(app);
    } finally {
      process.chdir(prevCwd);
    }
    rmSync(empty, { recursive: true, force: true });
  });

  afterAll(async () => { await server?.close(); });

  test('JS: br response carries immutable cache, Content-Encoding and valid compressed bytes', async () => {
    const res = await request(server.port, JS_PATH, { headers: { 'Accept-Encoding': 'gzip, br' } });
    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe('br');
    expect(res.headers['cache-control']).toBe(ADMIN_ASSET_IMMUTABLE_CACHE);
    expect(res.headers['vary']).toMatch(/Accept-Encoding/i);
    expect(res.headers['content-type']).toMatch(/javascript/);
    expect(Number(res.headers['content-length'])).toBe(res.body.length);
    const raw = JS_RAW;
    expect(brotliDecompressSync(res.body).equals(raw)).toBe(true);
    expect(res.body.length).toBeLessThan(raw.length);
  });

  test('JS: gzip fallback; CSS: br; no Accept-Encoding -> raw', async () => {
    const gz = await request(server.port, JS_PATH, { headers: { 'Accept-Encoding': 'gzip' } });
    expect(gz.status).toBe(200);
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(gz.headers['cache-control']).toBe(ADMIN_ASSET_IMMUTABLE_CACHE);
    expect(gunzipSync(gz.body).equals(JS_RAW)).toBe(true);

    const css = await request(server.port, CSS_PATH, { headers: { 'Accept-Encoding': 'br' } });
    expect(css.status).toBe(200);
    expect(css.headers['content-encoding']).toBe('br');
    expect(css.headers['cache-control']).toBe(ADMIN_ASSET_IMMUTABLE_CACHE);
    expect(brotliDecompressSync(css.body).equals(CSS_RAW)).toBe(true);

    const plain = await request(server.port, JS_PATH);
    expect(plain.status).toBe(200);
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.headers['cache-control']).toBe(ADMIN_ASSET_IMMUTABLE_CACHE);
    expect(plain.body.equals(JS_RAW)).toBe(true);
  });

  test('HEAD + Range fall back cleanly (no Content-Encoding on Range)', async () => {
    const head = await request(server.port, JS_PATH, { method: 'HEAD', headers: { 'Accept-Encoding': 'br' } });
    expect(head.status).toBe(200);
    expect(head.headers['content-encoding']).toBe('br');
    expect(head.headers['cache-control']).toBe(ADMIN_ASSET_IMMUTABLE_CACHE);
    expect(head.body.length).toBe(0);

    const range = await request(server.port, JS_PATH, { headers: { 'Accept-Encoding': 'br', Range: 'bytes=0-9' } });
    expect(range.status).toBe(200);
    expect(range.headers['content-encoding']).toBeUndefined();
    expect(range.headers['cache-control']).toBe(ADMIN_ASSET_IMMUTABLE_CACHE);
    expect(range.body.length).toBe(JS_RAW.length);
  });

  test('/admin/ and SPA fallback stay non-immutable (no-store)', async () => {
    for (const p of ['/admin/', '/admin/index.html', '/admin/agents']) {
      const res = await request(server.port, p, { headers: { 'Accept-Encoding': 'gzip, br' } });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.body.toString('utf8')).toContain('GBrain Admin');
    }
  });
});
