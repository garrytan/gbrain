/**
 * SupabaseStorage's legacy object methods put the object path into the request URL as is. In a URL, `#` starts the
 * fragment and `?` the query, so `fetch` sends only the part before them: `notes/doc/Invoice #1041.pdf` and
 * `notes/doc/Invoice #1042.pdf` were both stored as `notes/doc/Invoice ` (and `%41` decoded into another name), the
 * second upload replacing the first. Every read of the first then returned the second's bytes.
 *
 * A loopback HTTP server stands in for the Supabase Storage object API and records the request paths, so the real
 * `fetch` does the URL parsing.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SupabaseStorage } from '../src/core/storage/supabase.ts';

const BUCKET = 'brain-files';
const objects = new Map<string, Buffer>();
const requests: string[] = [];
let server: ReturnType<typeof Bun.serve>;
let storage: SupabaseStorage;
let dir: string;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      requests.push(`${req.method} ${url.pathname}${url.search}`);
      const prefix = `/storage/v1/object/${BUCKET}/`;
      if (!url.pathname.startsWith(prefix)) return new Response('not found', { status: 404 });
      const key = decodeURIComponent(url.pathname.slice(prefix.length));
      if (req.method === 'POST') {
        objects.set(key, Buffer.from(await req.arrayBuffer()));
        return Response.json({ Key: `${BUCKET}/${key}` });
      }
      const stored = objects.get(key);
      if (!stored) return Response.json({ statusCode: '404', error: 'not_found', message: 'Object not found' }, { status: 400 });
      return new Response(req.method === 'HEAD' ? null : new Uint8Array(stored), { status: 200 });
    },
  });
  storage = new SupabaseStorage({ backend: 'supabase', bucket: BUCKET, projectUrl: `http://127.0.0.1:${server.port}`, serviceRoleKey: 'sr-test-key' });
  dir = mkdtempSync(join(tmpdir(), 'gbrain-supabase-metachars-'));
});

afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => { objects.clear(); requests.length = 0; });

/** Upload `bytes` under `path` from a file; returns false when the backend refuses the path. */
async function tryUpload(path: string, bytes: string): Promise<boolean> {
  const file = join(dir, 'upload.bin');
  writeFileSync(file, bytes);
  try {
    await storage.uploadFile(path, file);
    return true;
  } catch {
    return false;
  }
}

describe('SupabaseStorage: an object path with #, ? or % is never stored under another name', () => {
  for (const [first, second] of [
    ['notes/doc/Invoice #1041.pdf', 'notes/doc/Invoice #1042.pdf'],
    ['notes/doc/What?.png', 'notes/doc/What?v=2.png'],
    ['notes/doc/x%41.png', 'notes/doc/xA.png'],
  ] as const) {
    test(`${first} and ${second} keep their own bytes`, async () => {
      const stored = [await tryUpload(first, 'first file'), await tryUpload(second, 'second file')];
      if (stored[0]) expect((await storage.download(first)).toString()).toBe('first file');
      if (stored[1]) expect((await storage.download(second)).toString()).toBe('second file');
      // Whatever reached the server names the whole path: no object under a cut or decoded name, and a refused
      // path sends no upload at all.
      for (const key of objects.keys()) expect([first, second] as string[]).toContain(key);
      if (!stored[0] && !stored[1]) expect(requests.filter(r => r.startsWith('POST'))).toEqual([]);
    });
  }

  test('upload() refuses or keeps the whole path the same way as uploadFile()', async () => {
    let refused = false;
    try {
      await storage.upload('notes/doc/Invoice #1041.pdf', Buffer.from('first file'));
    } catch {
      refused = true;
    }
    if (!refused) expect((await storage.download('notes/doc/Invoice #1041.pdf')).toString()).toBe('first file');
    else expect(requests).toEqual([]);
    for (const key of objects.keys()) expect(key).toBe('notes/doc/Invoice #1041.pdf');
  });

  test('control: spaces, accents and other punctuation round-trip under their own name, as before', async () => {
    const names = ['notes/doc/Invoice 1041.pdf', 'notes/doc/café & co (draft).png', 'notes/doc/a+b,c;d=e@f!.txt'];
    for (const [i, name] of names.entries()) expect(await tryUpload(name, `bytes ${i}`)).toBe(true);
    for (const [i, name] of names.entries()) {
      expect(await storage.exists(name)).toBe(true);
      expect((await storage.download(name)).toString()).toBe(`bytes ${i}`);
    }
    expect([...objects.keys()].sort()).toEqual([...names].sort());
  });
});
