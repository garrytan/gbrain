/** A file storage (a folder or an S3 stand-in) beside a brain with kept copies, for the tests of what a purge deletes from it. */
import { spyOn } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runFiles } from '../../src/commands/files.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../../src/core/cli-force-exit.ts';
import { purgeCompletion } from '../../src/core/facts/purge-verify.ts';
import { createStorage } from '../../src/core/storage.ts';
import type { KeptBrain } from './kept-brain.ts';

export const PLAN = 'notes/plan', BYTES = 'the only copy';

/** An S3 bucket in memory: what the backend's PUT, HEAD, GET and DELETE need. */
export const objects = new Map<string, { body: Buffer; meta: Record<string, string> }>();
const startBucket = () => Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
  const key = decodeURIComponent(new URL(req.url).pathname).replace(/^\/bucket\//, ''), found = objects.get(key);
  if (req.method === 'DELETE') { objects.delete(key); return new Response(null, { status: 204 }); }
  if (req.method === 'PUT') {
    if (found && req.headers.get('if-none-match') === '*') return new Response('<Error><Code>PreconditionFailed</Code></Error>', { status: 412, headers: { 'content-type': 'application/xml' } });
    objects.set(key, { body: Buffer.from(await req.arrayBuffer()), meta: Object.fromEntries([...req.headers].filter(([name]) => name.startsWith('x-amz-meta-'))) });
    return new Response(null, { headers: { etag: '"etag"' } });
  }
  const headers = { ...found?.meta, etag: '"etag"', 'content-length': String(found?.body.length ?? 0) };
  if (req.method === 'HEAD') return new Response(null, { status: found ? 200 : 404, headers });
  return found ? new Response(new Uint8Array(found.body), { headers }) : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
} });

export interface Desk {
  at: KeptBrain; folder: string;
  /** Writes a file into a folder outside the brain and returns its path. */
  file(name: string, body?: string): string;
  /** `gbrain files ...` as before the change to managed writes; returns what it printed and its exit code. */
  files(...args: string[]): Promise<{ out: string; exit: number }>;
  stored(path: string): Promise<boolean>;
  purge(slug?: string): Promise<Record<string, any>>;
  status(): Promise<Record<string, any>>;
  /** Deletes the page and lets the nightly cleanup erase it, which leaves a kept copy. */
  erase(slug?: string): Promise<void>;
}

export async function desk(at: KeptBrain, kind: 'local' | 's3', run: (desk: Desk) => Promise<void>) {
  const home = process.env.GBRAIN_HOME!, folder = join(home, 'folder');
  objects.clear();
  await using bucket = kind === 's3' ? startBucket() : null;
  const storage = kind === 'local' ? { backend: 'local' as const, bucket: 'files', localPath: join(home, 'store') }
    : { backend: 's3' as const, bucket: 'bucket', endpoint: `http://127.0.0.1:${bucket!.port}`, region: 'us-east-1', accessKeyId: 'test-key', secretAccessKey: 'test-secret' };
  mkdirSync(join(home, '.gbrain'), { recursive: true }); mkdirSync(folder, { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', embedding_disabled: true, storage }));
  Object.assign(at.ctx.config, { storage });
  let last = '';
  await run({ at, folder,
    file: (name, body = BYTES) => { const path = join(folder, name); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); return path; },
    files: async (...args) => {
      const lines: string[] = [], take = (...parts: unknown[]) => { lines.push(parts.join(' ')); };
      const spies = [spyOn(console, 'log').mockImplementation(take), spyOn(console, 'error').mockImplementation(take)];
      _resetCliExitVerdictForTests();
      try { await at.raw(() => runFiles(at.engine, args)); return { out: lines.join('\n'), exit: currentExitCode() }; }
      finally { spies.forEach(spy => spy.mockRestore()); _resetCliExitVerdictForTests(); process.exitCode = 0; }
    },
    stored: async path => (await createStorage(storage)).exists(path),
    purge: async (slug = PLAN) => { last = randomUUID(); return at.call('delete_page', { slug, purge: true, request_id: last }); },
    status: async () => purgeCompletion(at.engine, (await at.engine.readDeletePageRequest('default', last))!),
    erase: async (slug = PLAN) => { await at.remove(slug); await at.night(); },
  });
}
