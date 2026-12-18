/**
 * #7738 on pages over 1 MiB: a body whose own dated `## Timeline` section stays in its text (an explicit empty
 * `<!-- timeline -->` after it, or an append) must keep that section in its text through export and re-import.
 *
 * 1. Protects: export writes the same file for the same page whether it is stored inline or segmented, including the
 *    empty `<!-- timeline -->` serializeMarkdown ends such a body with, so importing that file back leaves the dated
 *    section in the page's text and the timeline empty.
 * 2. Fails when: the streamed serializer (segmentedExportMarkdown, also behind a segmented page's canonical file)
 *    ends the body without the empty sentinel: the re-import's bare-section fallback moves the section to the timeline,
 *    and on a managed brain a write that renders the page's file that way (a tag) leaves a file the next write's
 *    canonical-file check parses differently, so every later write refuses with source_changed.
 * 3. Runs on PGLite, and on Postgres when DATABASE_URL is set. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { runExport } from '../../src/commands/export.ts';
import { operationsByName } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { managedBrain } from '../helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from '../helpers/test-backends.ts';

const WITH_SECTION = 'notes/log-with-section-example';
const PLAIN = 'notes/log-plain-example';
const SECTION = '## Timeline\n\n- **2024-01-01** | board — Acme Example founded\n- **2024-06-01** | board — Series A closed';

/** About 1.2 MiB of prose, so the page is stored segmented when segmented storage is on. */
function prose(): string {
  return Array.from({ length: 16_000 }, (_, i) => `Paragraph ${i} of the meeting log with acme-example about the widget plan.`).join('\n\n');
}
const withSection = () => `---\ntitle: Log with section\ntype: note\n---\n\n${prose()}\n\n${SECTION}\n\n<!-- timeline -->\n`;
const plain = () => `---\ntitle: Plain log\ntype: note\n---\n\n${prose()}\n`;

async function quietExport(engine: BrainEngine, out: string): Promise<Record<string, string>> {
  const { log, error } = console;
  const exit = process.exit;
  const messages: string[] = [];
  console.log = console.error = (...args: unknown[]) => { messages.push(args.join(' ')); };
  process.exit = ((code: number) => { throw new Error('EXIT:' + code + ' ' + messages.join('\n')); }) as never;
  try { await runExport(engine, ['--dir', out]); } finally { console.log = log; console.error = error; process.exit = exit; }
  const files: Record<string, string> = {};
  for (const slug of [WITH_SECTION, PLAIN]) {
    const file = readdirSync(out, { recursive: true }).map(String).find(f => f === slug + '.md');
    expect(file).toBeDefined();
    files[slug] = readFileSync(join(out, file!), 'utf8');
  }
  return files;
}

async function regions(engine: BrainEngine, slug: string): Promise<{ storage: string; truth: number; timeline: number }> {
  const [row] = await engine.executeRaw<{ body_storage: string; body_bytes: unknown; truth_bytes: unknown; ct: unknown; tl: unknown }>(
    `SELECT body_storage, body_bytes, truth_bytes, octet_length(compiled_truth) AS ct, octet_length(timeline) AS tl FROM pages WHERE slug=$1`, [slug]);
  return row!.body_storage === 'segmented'
    ? { storage: 'segmented', truth: Number(row!.truth_bytes), timeline: Number(row!.body_bytes) - Number(row!.truth_bytes) }
    : { storage: 'inline', truth: Number(row!.ct), timeline: Number(row!.tl) };
}

for (const kind of testBackends()) {
  describe('a dated timeline section in the text of a page over 1 MiB (' + kind + ')', () => {
    const engines: Record<'inline' | 'segmented', BrainEngine> = {} as never;
    const closers: Array<() => Promise<void>> = [];
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-segmented-sentinel-'));
    const exported: Record<'inline' | 'segmented', Record<string, string>> = {} as never;

    beforeAll(async () => {
      for (const storage of ['inline', 'segmented'] as const) {
        let engine: BrainEngine;
        if (kind === 'postgres') {
          const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
          engine = pg.engine;
          closers.push(pg.close);
        } else {
          engine = new PGLiteEngine();
          await engine.connect({});
          await engine.initSchema();
          closers.push(() => engine.disconnect());
        }
        await engine.setConfig('pages.segmented_storage', storage === 'segmented' ? 'on' : 'off');
        for (const [slug, content] of [[WITH_SECTION, withSection()], [PLAIN, plain()]] as const) {
          expect((await importFromContent(engine, slug, content, { sourceId: 'default', noEmbed: true })).status).toBe('imported');
          expect((await regions(engine, slug)).storage).toBe(storage);
        }
        engines[storage] = engine;
        exported[storage] = await quietExport(engine, join(dir, storage + '-' + kind));
      }
    }, 300_000);

    afterAll(async () => {
      for (const close of closers) await close();
      rmSync(dir, { recursive: true, force: true });
    });

    test('the section is stored in the text, with no timeline, on both storages', async () => {
      for (const storage of ['inline', 'segmented'] as const) {
        const r = await regions(engines[storage], WITH_SECTION);
        expect(r.timeline).toBe(0);
        expect(r.truth).toBe((await regions(engines.inline, WITH_SECTION)).truth);
      }
    });

    test('export writes the same file for the segmented page as for the inline one', () => {
      expect(exported.inline[WITH_SECTION]!.endsWith(SECTION + '\n\n<!-- timeline -->\n')).toBe(true);
      expect(exported.segmented[WITH_SECTION] === exported.inline[WITH_SECTION]).toBe(true);
    });

    test('importing the segmented export back keeps the section in the text', async () => {
      const again = 'notes/log-reimported-example';
      expect((await importFromContent(engines.segmented, again, exported.segmented[WITH_SECTION]!.replace('title: Log with section', 'title: Log reimported'), { sourceId: 'default', noEmbed: true })).status).toBe('imported');
      const r = await regions(engines.segmented, again);
      expect(r.storage).toBe('segmented');
      expect(r.timeline).toBe(0);
      expect(r.truth).toBe((await regions(engines.segmented, WITH_SECTION)).truth);
    }, 120_000);

    test('a page with no such section exports without a sentinel, as inline does', () => {
      expect(exported.segmented[PLAIN]!.includes('<!-- timeline -->')).toBe(false);
      expect(exported.segmented[PLAIN] === exported.inline[PLAIN]).toBe(true);
    });
  });
}

const op = (ctx: OperationContext, name: string, params: Record<string, unknown>) =>
  operationsByName[name]!.handler(ctx, { request_id: randomUUID(), ...params }) as Promise<Record<string, unknown>>;
async function codeOf(p: Promise<unknown>): Promise<string> {
  try { await p; return 'ok'; } catch (error) { return String((error as { code?: unknown }).code ?? (error as Error).message); }
}

for (const kind of testBackends()) {
  const databaseUrl = kind === 'postgres' ? requirePostgresTestDatabase() : undefined;
  describe('a dated timeline section appended to a page over 1 MiB of a managed brain (' + kind + ')', () => {
    test('a tag keeps the page file the next writes accept', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await op(ctx, 'put_page', { slug: PLAIN, content: plain() });
        const [page] = await engine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE slug=$1', [PLAIN]);
        expect(page?.body_storage).toBe('segmented');
        expect(await codeOf(op(ctx, 'append_page', { slug: PLAIN, text: '\n' + SECTION }))).toBe('ok');
        expect(await codeOf(op(ctx, 'add_tag', { slug: PLAIN, tag: 'reviewed' }))).toBe('ok');
        expect(await codeOf(op(ctx, 'add_tag', { slug: PLAIN, tag: 'second' }))).toBe('ok');
        expect(await codeOf(op(ctx, 'append_page', { slug: PLAIN, text: 'More notes.' }))).toBe('ok');
      }, { databaseUrl });
    }, 300_000);
  });
}
