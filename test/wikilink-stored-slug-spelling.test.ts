/**
 * A slash-shaped wikilink outside the DIR_PATTERN directories (`[[notes/Crème]]`, pass 2c, #2576) names the page whose
 * stored slug is that text in normal form: validateSlug keeps every slug lowercase and NFC, so `put_page notes/Crème`
 * writes `notes/crème`. The candidate the wikilink makes must be tried in that form too. Before, it was tried as written
 * and as slugifyPath gives it (`notes/creme`, accent dropped), so a capital letter or a decomposed accent next to a
 * letter slugifyPath strips left the link unmade, and the reference was recorded as wanted under the spelling as
 * written, which the page never matches.
 *
 * The file walk's resolver (`resolveSlug`, `gbrain extract --source fs`) has the same two spellings and gets the third.
 *
 * put_page on a database-only source, PGLite; Postgres too when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { extractStaleFromDB, resolveSlug } from '../src/commands/extract.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-wikilink-spelling-'));
const engines: Array<[string, BrainEngine]> = [];
let closePostgres: (() => Promise<void>) | undefined;
const putPage = operations.find(op => op.name === 'put_page')!;

beforeAll(async () => {
  const lite = new PGLiteEngine();
  await lite.connect({});
  await lite.initSchema();
  engines.push(['pglite', lite]);
  if (process.env.DATABASE_URL) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
    engines.push(['postgres', pg.engine]);
    closePostgres = pg.close;
  }
}, 120_000);

afterAll(async () => {
  await withEnv({ GBRAIN_HOME: home }, async () => {
    for (const [kind, engine] of engines) {
      await disposePersistenceConsumer(engine);
      if (kind === 'pglite') await engine.disconnect();
    }
  });
  await closePostgres?.();
  rmSync(home, { recursive: true, force: true });
});

function ctxOf(engine: BrainEngine, sourceId: string): OperationContext {
  return {
    engine, config: { engine: engine.kind } as OperationContext['config'],
    logger: { info: () => {}, warn: () => {}, error: () => {} }, dryRun: false, remote: false, sourceId,
  };
}

async function source(engine: BrainEngine): Promise<string> {
  const id = `w${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  await engine.executeRaw('INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, NULL, \'{}\')', [id]);
  return id;
}

const put = (engine: BrainEngine, sourceId: string, slug: string, body: string) =>
  putPage.handler(ctxOf(engine, sourceId), { slug, content: `---\ntitle: ${slug}\n---\n${body}\n` });

async function targets(engine: BrainEngine, sourceId: string, from: string): Promise<string[]> {
  const rows = await engine.executeRaw<{ slug: string }>(
    `SELECT DISTINCT t.slug FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id
      WHERE f.source_id = $1 AND f.slug = $2 ORDER BY 1`, [sourceId, from]);
  return rows.map(r => r.slug);
}

async function wanted(engine: BrainEngine, sourceId: string): Promise<string[]> {
  const rows = await engine.executeRaw<{ target_ref: string }>(
    'SELECT target_ref FROM wanted_links WHERE target_source_id = $1 ORDER BY 1', [sourceId]);
  return rows.map(r => r.target_ref);
}

describe('a slash wikilink outside DIR_PATTERN reaches the slug as stored', () => {
  test('capitals or a decomposed accent link the page put_page wrote', async () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const [kind, engine] of engines) {
      const id = await source(engine);
      await put(engine, id, 'notes/crème', 'Creme body.');
      await put(engine, id, 'notes/plain', 'Plain body.');
      const forms: Record<string, string> = {
        'src/exact': '[[notes/crème]]',
        'src/capital': '[[notes/Crème]]',
        'src/upper': '[[NOTES/CRÈME]]',
        'src/decomposed': '[[notes/cre\u0300me]]',
        'src/display': '[[notes/Crème|Creme]]',
        'src/ascii': '[[notes/Plain]]',
      };
      for (const [from, link] of Object.entries(forms)) await put(engine, id, from, `See ${link} here.`);
      const got: Record<string, string[]> = {};
      for (const from of Object.keys(forms)) got[from] = await targets(engine, id, from);
      expect(got, kind).toEqual({
        'src/exact': ['notes/crème'],
        'src/capital': ['notes/crème'],
        'src/upper': ['notes/crème'],
        'src/decomposed': ['notes/crème'],
        'src/display': ['notes/crème'],
        'src/ascii': ['notes/plain'],
      });
      expect(await wanted(engine, id), kind).toEqual([]);
    }
  }), 180_000);

  test('a reference to a page not written yet is wanted under the stored spelling, and links once it is', async () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const [kind, engine] of engines) {
      const id = await source(engine);
      await put(engine, id, 'src/early', 'Waiting for [[notes/Ärger-Later]].');
      expect(await wanted(engine, id), kind).toEqual(['notes/ärger-later']);
      await put(engine, id, 'notes/ärger-later', 'Now it exists.');
      await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true, sourceIdFilter: id });
      expect(await targets(engine, id, 'src/early'), kind).toEqual(['notes/ärger-later']);
      expect(await wanted(engine, id), kind).toEqual([]);
    }
  }), 180_000);

  test('the file walk resolves a target to the slug as stored', () => {
    const slugs = new Set(['notes/crème', 'notes/plain', 'wiki/ai-3.0']);
    expect(resolveSlug('src', 'notes/Crème.md', slugs)).toBe('notes/crème');
    expect(resolveSlug('src', 'NOTES/CRÈME', slugs)).toBe('notes/crème');
    expect(resolveSlug('src', 'notes/cre\u0300me', slugs)).toBe('notes/crème');
    expect(resolveSlug('src', 'notes/crème', slugs)).toBe('notes/crème');
    expect(resolveSlug('src', 'notes/Plain', slugs)).toBe('notes/plain');
    expect(resolveSlug('src', 'wiki/AI 3.0', slugs)).toBe('wiki/ai-3.0');
    expect(resolveSlug('src', 'notes/creme', slugs)).toBeNull();
  });
});
