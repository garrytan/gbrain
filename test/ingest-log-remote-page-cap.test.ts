/**
 * `gbrain import` and a classic full sync write one ingest_log row that names every page they imported, and a remote
 * get_ingest_log returned that list whole: after importing 3,000 notes the answer was one 81 KB row, about 20,000
 * tokens, and it grows with every note imported. A remote row now lists the first 50 slugs and counts them all in
 * `pages_updated_total`; a trusted local read still returns the whole list. PGLite, and Postgres when DATABASE_URL is
 * set. Synthetic data only.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a remote get_ingest_log row lists at most 50 of the pages it names and says how many it names.
 *  - Regression: a remote read that returns `pages_updated` as stored.
 *  - Why existing coverage misses it: the ingest-log tests write rows that name one to three pages.
 *  - Seam: none; the row is the one `gbrain import` (runImport) writes for a folder of notes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { runImport } from '../src/commands/import.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const MCP = { remote: true, transport: 'stdio' as const, sourceId: 'default' };
type Row = { source_type: string; pages_updated: string[]; pages_updated_total?: number };
const rows = (out: { isError?: boolean; content: Array<{ text?: unknown }> }): Row[] => {
  expect(out.isError).toBeFalsy();
  return JSON.parse(out.content[0]!.text as string) as Row[];
};
const NOTES = 120;
const slugs = Array.from({ length: NOTES }, (_, i) => `notes/meeting-note-${String(i).padStart(3, '0')}`);

for (const kind of testBackends()) describe(`remote get_ingest_log caps the pages a row lists (${kind})`, () => {
  let engine: BrainEngine;
  let close: (() => Promise<void>) | null = null;
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-ingest-cap-'));
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    mkdirSync(join(dir, 'notes'), { recursive: true });
    for (const slug of slugs) writeFileSync(join(dir, `${slug}.md`), `---\ntitle: ${slug}\n---\n\nBody.\n`);
    const result = await runImport(engine, [dir, '--no-embed'], {});
    expect(result).toMatchObject({ imported: NOTES, errors: 0 });
    await engine.logIngest({ source_type: 'meeting', source_ref: 'meeting-1', pages_updated: slugs.slice(0, 3), summary: 'three pages' });
  }, 300_000);
  afterAll(async () => {
    if (close) await close(); else if (engine) await engine.disconnect();
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  const localImportRow = async () => rows(await dispatchToolCall(engine, 'get_ingest_log', {}, { remote: false })).find(r => r.source_type === 'directory')!;

  test('the import row lists its first 50 pages and counts all of them', async () => {
    const [meeting, imported] = rows(await dispatchToolCall(engine, 'get_ingest_log', {}, MCP));
    expect(imported!.source_type).toBe('directory');
    expect(imported!.pages_updated).toEqual((await localImportRow()).pages_updated.slice(0, 50));
    expect(imported!.pages_updated_total).toBe(NOTES);
    // A row under the cap is unchanged.
    expect(meeting!.pages_updated).toEqual(slugs.slice(0, 3));
    expect(meeting).not.toHaveProperty('pages_updated_total');
  });

  test('a trusted local read still returns every page the row names', async () => {
    const imported = await localImportRow();
    expect([...imported.pages_updated].sort()).toEqual(slugs);
    expect(imported).not.toHaveProperty('pages_updated_total');
  });
});
