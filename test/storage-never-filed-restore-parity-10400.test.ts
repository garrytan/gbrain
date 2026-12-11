import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { getStorageStatus } from '../src/commands/storage.ts';
import { runExport } from '../src/commands/export.ts';

let engine: PGLiteEngine;
let root: string;
let repo: string;
let restoreOut: string;
let fullOut: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-storage-parity-10400-'));
  repo = join(root, 'repo');
  restoreOut = join(root, 'restore-out');
  fullOut = join(root, 'full-out');
  mkdirSync(repo, { recursive: true });
  for (const t of ['content_chunks', 'links', 'tags', 'raw_data', 'timeline_entries', 'page_versions', 'ingest_log', 'pages', 'sources']) {
    await (engine as unknown as { db: { exec(sql: string): Promise<unknown> } }).db.exec(`DELETE FROM ${t}`);
  }
  await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ('default', 'Default', $1)`, [repo]);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('storage status and export --restore-only parity for never-filed derived pages (#10400)', () => {
  test('never-filed synthesized concepts are omitted from both storage status missingFiles and export --restore-only, while lost recorded files and regular db_only pages stay in both', async () => {
    writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only: [concepts/, atoms/, media/]\n');

    await engine.putPage('concepts/never-filed', { type: 'concept', title: 'Synthesized Concept', compiled_truth: 'derived body', timeline: '' });
    await engine.putPage('concepts/with-uri', { type: 'concept', title: 'URI Concept', compiled_truth: 'uri body', timeline: '' });
    await engine.executeRaw(`UPDATE pages SET source_uri = 'https://example.com/c' WHERE slug = 'concepts/with-uri'`);
    await engine.putPage('atoms/lost', { type: 'atom', title: 'Lost Atom', compiled_truth: 'lost body', timeline: '' });
    await engine.executeRaw(`UPDATE pages SET source_path = 'atoms/2026-11-10/lost.md' WHERE slug = 'atoms/lost'`);
    await engine.putPage('media/unfiled-media', { type: 'note', title: 'Media Page', compiled_truth: 'media body', timeline: '' });

    const status = await getStorageStatus(engine, repo);
    expect(status.pagesByTier.db_only).toBe(4);
    expect(status.missingFiles.map((m) => m.slug).sort()).toEqual([
      'atoms/lost',
      'concepts/with-uri',
      'media/unfiled-media',
    ]);

    let getPageCalls = 0;
    const origTransaction = engine.transaction.bind(engine);
    const instrumented = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return (fn: (tx: Parameters<Parameters<typeof engine.transaction>[0]>[0]) => Promise<unknown>, opts?: unknown) =>
            origTransaction(async (tx) => {
              const wrappedTx = new Proxy(tx, {
                get(t, p, r) {
                  if (p === 'getPage') {
                    return (...a: unknown[]) => {
                      getPageCalls++;
                      return (t.getPage as (...args: unknown[]) => unknown)(...a);
                    };
                  }
                  const v = Reflect.get(t, p, r);
                  return typeof v === 'function' ? v.bind(t) : v;
                },
              });
              return fn(wrappedTx);
            }, opts as never);
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const restored = await runExport(instrumented, ['--dir', restoreOut, '--repo', repo, '--restore-only']);
    expect(getPageCalls).toBe(0);
    expect(restored!.pages).toBe(3);
    expect(existsSync(join(restoreOut, 'concepts/never-filed.md'))).toBe(false);
    expect(existsSync(join(restoreOut, 'concepts/with-uri.md'))).toBe(true);
    expect(existsSync(join(restoreOut, 'atoms/lost.md'))).toBe(true);
    expect(existsSync(join(restoreOut, 'media/unfiled-media.md'))).toBe(true);

    // Full export (without --restore-only) still exports never-filed concepts.
    const full = await runExport(engine, ['--dir', fullOut, '--source', 'default']);
    expect(full!.pages).toBe(4);
    expect(existsSync(join(fullOut, 'concepts/never-filed.md'))).toBe(true);
  });
});
