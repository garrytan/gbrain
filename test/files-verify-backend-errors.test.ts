/**
 * `gbrain files verify` asked the backend for each object with `storage.exists(path).catch(() => false)`, so a backend
 * that failed the check (S3 refusing the credentials, an endpoint that does not answer) made every object `MISSING (not
 * in storage backend)`, where the file_verify operation reports store_unavailable and never a missing file.
 *
 * Runs `runFiles` in process against the real S3 backend pointed at a loopback stand-in for an S3 endpoint: keys under
 * `denied/` get 403 AccessDenied, keys under `missing/` get 404, keys under `present/` are served.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { executeRawJsonb } from '../src/core/sql-query.ts';
import { runFiles } from '../src/commands/files.ts';
import { envForFile } from './helpers/with-env.ts';

const root = mkdtempSync(join(tmpdir(), 'gbrain-files-verify-backend-'));
mkdirSync(join(root, 'home', '.gbrain'), { recursive: true });
envForFile({ GBRAIN_HOME: join(root, 'home'), GBRAIN_SOURCE: undefined });

const BYTES = Buffer.from('stored scan bytes');
const xmlError = (code: string, status: number) =>
  new Response(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`,
    { status, headers: { 'content-type': 'application/xml' } });

const s3 = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(req) {
    const key = decodeURIComponent(new URL(req.url).pathname).replace(/^\/brain-files\//, '');
    if (key.startsWith('denied/')) return req.method === 'HEAD' ? new Response(null, { status: 403 }) : xmlError('AccessDenied', 403);
    if (!key.startsWith('present/')) return req.method === 'HEAD' ? new Response(null, { status: 404 }) : xmlError('NoSuchKey', 404);
    const headers = { 'content-length': String(BYTES.length), 'content-type': 'application/pdf', etag: '"e"' };
    return new Response(req.method === 'HEAD' ? null : new Uint8Array(BYTES), { status: 200, headers });
  },
});
// A port nothing listens on: an endpoint that does not answer.
const closed = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
const closedPort = closed.port;
closed.stop(true);

let engine: PGLiteEngine;

function useS3(port: number | undefined): void {
  if (port === undefined) throw new Error('the loopback server has no port');
  writeFileSync(join(root, 'home', '.gbrain', 'config.json'), JSON.stringify({
    engine: 'pglite',
    storage: { backend: 's3', bucket: 'brain-files', region: 'us-east-1', endpoint: `http://127.0.0.1:${port}`,
      accessKeyId: 'test-key-id', secretAccessKey: 'test-secret' },
  }));
}

/** A files row recorded by an S3 upload. */
async function s3Row(storagePath: string): Promise<void> {
  await executeRawJsonb(engine,
    `INSERT INTO files (source_id, page_slug, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
     VALUES ('default', 'notes/plan', 'scan.pdf', $1, 'application/pdf', $2, $3, $4::jsonb)`,
    [storagePath, BYTES.length, createHash('sha256').update(BYTES).digest('hex')], [{ storage: 's3' }]);
}

async function verify(): Promise<{ out: string; exit: number | undefined }> {
  const lines: string[] = [];
  let exit: number | undefined;
  const log = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
  const err = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
  const quit = spyOn(process, 'exit').mockImplementation(((c?: number) => { exit = c; throw new Error(`EXIT:${c}`); }) as never);
  try {
    await runFiles(engine, ['verify']);
  } catch (e) {
    if (exit === undefined) throw e;
  } finally {
    log.mockRestore(); err.mockRestore(); quit.mockRestore();
  }
  return { out: lines.join('\n'), exit };
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  s3.stop(true);
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  await engine.executeRaw('DELETE FROM files');
});

describe('files verify never reports a failing storage backend as missing files', () => {
  test('a backend that refuses the credentials (403) stops verify, with no file reported missing', async () => {
    useS3(s3.port);
    await s3Row('denied/notes/plan/scan.pdf');
    await s3Row('denied/notes/plan/cv.pdf');

    const { out, exit } = await verify();
    expect(out).not.toContain('MISSING');
    expect(out).toContain('files verify: the storage backend failed while checking denied/notes/plan/cv.pdf');
    expect(out).toContain('(HTTP 403)');
    expect(exit).toBe(1);
  });

  test('an endpoint that does not answer stops verify, with no file reported missing', async () => {
    useS3(closedPort);
    await s3Row('present/notes/plan/scan.pdf');

    const { out, exit } = await verify();
    expect(out).not.toContain('MISSING');
    expect(out).toContain('files verify: the storage backend failed while checking present/notes/plan/scan.pdf');
    expect(exit).toBe(1);
  });

  test('control: an object the backend reports absent (404) is still MISSING', async () => {
    useS3(s3.port);
    await s3Row('missing/notes/plan/scan.pdf');

    const { out, exit } = await verify();
    expect(out).toContain('MISSING: missing/notes/plan/scan.pdf (not in storage backend)');
    expect(exit).toBe(1);
  });

  test('control: an object the backend serves with the recorded bytes is verified', async () => {
    useS3(s3.port);
    await s3Row('present/notes/plan/scan.pdf');

    const { out, exit } = await verify();
    expect(out).toContain('1 files verified, 0 mismatches, 0 missing, 0 unverifiable');
    expect(exit).toBeUndefined();
  });
});
