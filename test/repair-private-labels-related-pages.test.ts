/**
 * GBRA-2096: the pages a `gbrain repair private-labels` window exposes besides its own, on PGLite and Postgres.
 *
 * 1. Protects: the preview counts exactly the pages a non-owner's remote reads gain when the window applies, whichever
 *    way the remote privacy rules reach a listed page; the preview hash binds them, so a page that starts to qualify
 *    after the preview refuses the apply; and a login that cannot read every row the count depends on gets a refusal
 *    instead of a count.
 * 2. Fails when: the dependents statement follows fewer ties than privacyPartSql does, counts a page that stays closed,
 *    or runs with rows hidden from it.
 * 3. Existing coverage: repair-private-labels (direct ties inside one source, PGLite) and
 *    repair-private-labels-dependents (the statement against the pre-GST-2374 one, which follows the same ties).
 * 4. Real seams: the gbrain repair command entry, the sync rename primitive, get_page through MCP dispatch (remote: true).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { runRepairCommand } from '../src/commands/repair.ts';
import { renamePageOntoSlug } from '../src/commands/sync/rename-collision.ts';
import { _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import { dependentsSql, windowDependents } from '../src/core/repair/private-labels.ts';
import { __resetPrivateVisibilityCacheForTests, privacyPartSql, readHonorAliases } from '../src/core/search/private-visibility.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const LABELS = { access: 'private', visibility: 'private' };
const ORIGIN = 'notes/origin';
const MOVED = 'archive/origin';
const NONE = { derived_from: 0, atom: 0, concept: 0, life_chronicle: 0 };
const canary = (slug: string) => `canary${slug.replace(/[^a-z0-9]/g, '')}x`;

for (const kind of testBackends()) {
  describe(`repair private-labels counts every page a window exposes (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const home = mkdtempSync(join(tmpdir(), 'gbrain-private-labels-related-'));

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      __resetPrivateVisibilityCacheForTests();
    }, 120_000);

    afterAll(async () => {
      if (engine) await disposePersistenceConsumer(engine);
      await close?.();
      rmSync(home, { recursive: true, force: true });
    });

    const addSource = (id: string) => engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [id]);
    async function seed(source: string, slug: string, type: string, frontmatter: Record<string, unknown>): Promise<void> {
      const markdown = serializeMarkdown(frontmatter, `${canary(slug)} body text.`, '', { type: type as never, title: slug, tags: [] });
      expect((await importFromContent(engine, slug, markdown, { noEmbed: true, sourceId: source })).status).toBe('imported');
    }
    const summarize = (source: string, slug: string, inputSource: string, input: string) =>
      engine.addLink(slug, input, 'input', 'synthesized_from', 'concept-provenance', undefined, undefined, { fromSourceId: source, toSourceId: inputSource });
    async function rename(source: string, oldSlug: string, newSlug: string): Promise<void> {
      expect(await renamePageOntoSlug(engine, { sourceId: source, oldSlug, newSlug, to: `${newSlug}.md` })).toBe('renamed');
    }
    /** The origin moves away and another page takes its old name, which leaves the move in the rename history alone. */
    async function renameAndReuse(source: string): Promise<void> {
      await seed(source, 'notes/other', 'note', {});
      await rename(source, ORIGIN, MOVED);
      await rename(source, 'notes/other', ORIGIN);
      expect(await engine.executeRaw(`SELECT 1 FROM slug_aliases WHERE source_id = $1 AND alias_slug = $2`, [source, ORIGIN])).toEqual([]);
    }
    async function remoteReads(source: string, slug: string): Promise<boolean> {
      __resetPrivateVisibilityCacheForTests();
      const result = await dispatchToolCall(engine, 'get_page', { slug }, { remote: true, transport: 'stdio', sourceId: source, takesHoldersAllowList: ['world'] });
      return result.content.map(c => c.text).join('\n').includes(canary(slug));
    }
    async function repair(argv: string[]) {
      let printed = '';
      const original = console.log;
      console.log = (...parts: unknown[]) => { printed += parts.map(String).join(' ') + '\n'; };
      try {
        await withEnv({ GBRAIN_HOME: home, GBRAIN_INTERACTIVE: '0', CI: '1' }, () => runRepairCommand(engine, ['private-labels', ...argv, '--json']));
      } finally {
        console.log = original;
        _resetCliExitVerdictForTests();
      }
      return JSON.parse(printed).results[0];
    }
    async function refusal(fn: () => Promise<unknown>): Promise<OperationError> {
      try { await fn(); } catch (error) { if (error instanceof OperationError) return error; throw error; }
      throw new Error('expected a refusal');
    }

    /** Previews `source`, checks the count and the warning, applies, and checks that each named page went from closed to open. */
    async function expectExposed(source: string, pages: Array<[string, string]>, dependents: Record<string, number>): Promise<void> {
      for (const [src, slug] of pages) expect([src, slug, await remoteReads(src, slug)]).toEqual([src, slug, false]);
      const preview = await repair(['--source', source]);
      expect(preview.listing).toHaveLength(1);
      const applied = await repair(['--source', source, '--apply', '--expect', preview.preview_hash]);
      expect(applied.applied).toBe(1);
      for (const [src, slug] of pages) expect([src, slug, await remoteReads(src, slug)]).toEqual([src, slug, true]);
      expect(preview.details.dependents).toEqual({ ...NONE, ...dependents });
      expect(preview.warnings.find((w: string) => w.includes('page(s) whose only privacy'))).toContain(`exposes ${pages.length} page(s)`);
    }

    test('an atom of a renamed origin', async () => {
      const source = 'moved-atom';
      await addSource(source);
      await seed(source, ORIGIN, 'note', LABELS);
      await seed(source, 'atoms/a', 'atom', { visibility: 'world', source_slug: ORIGIN });
      await rename(source, ORIGIN, MOVED);
      await expectExposed(source, [[source, 'atoms/a']], { atom: 1 });
    }, 60_000);

    test('a synthesized concept built from an atom of a renamed origin', async () => {
      const source = 'moved-concept';
      await addSource(source);
      await seed(source, ORIGIN, 'note', LABELS);
      await seed(source, 'atoms/a', 'atom', { visibility: 'world', source_slug: ORIGIN });
      await seed(source, 'concepts/c', 'concept', { visibility: 'world', synthesized_by: 'test' });
      await summarize(source, 'concepts/c', source, 'atoms/a');
      await rename(source, ORIGIN, MOVED);
      await expectExposed(source, [[source, 'atoms/a'], [source, 'concepts/c']], { atom: 1, concept: 1 });
    }, 60_000);

    test('an atom of a renamed origin whose old name another page took', async () => {
      const source = 'reused-atom';
      await addSource(source);
      await seed(source, ORIGIN, 'note', LABELS);
      await seed(source, 'atoms/a', 'atom', { visibility: 'world', source_slug: ORIGIN });
      await renameAndReuse(source);
      await expectExposed(source, [[source, 'atoms/a']], { atom: 1 });
    }, 60_000);

    test('a synthesized concept built from an atom of a renamed origin whose old name another page took', async () => {
      const source = 'reused-concept';
      await addSource(source);
      await seed(source, ORIGIN, 'note', LABELS);
      await seed(source, 'atoms/a', 'atom', { visibility: 'world', source_slug: ORIGIN });
      await seed(source, 'concepts/c', 'concept', { visibility: 'world', synthesized_by: 'test' });
      await summarize(source, 'concepts/c', source, 'atoms/a');
      await renameAndReuse(source);
      await expectExposed(source, [[source, 'atoms/a'], [source, 'concepts/c']], { atom: 1, concept: 1 });
    }, 60_000);

    test('a synthesized concept in another source built from the listed page', async () => {
      const [source, other] = ['near-direct', 'far-direct'];
      for (const id of [source, other]) await addSource(id);
      await seed(source, ORIGIN, 'note', LABELS);
      await seed(other, 'concepts/c', 'concept', { visibility: 'world', synthesized_by: 'test' });
      await summarize(other, 'concepts/c', source, ORIGIN);
      await expectExposed(source, [[other, 'concepts/c']], { concept: 1 });
    }, 60_000);

    test('a synthesized concept in another source built from an atom of the listed page', async () => {
      const [source, other] = ['near-atom', 'far-atom'];
      for (const id of [source, other]) await addSource(id);
      await seed(source, ORIGIN, 'note', LABELS);
      await seed(source, 'atoms/a', 'atom', { visibility: 'world', source_slug: ORIGIN });
      await seed(other, 'concepts/c', 'concept', { visibility: 'world', synthesized_by: 'test' });
      await summarize(other, 'concepts/c', source, 'atoms/a');
      await expectExposed(source, [[source, 'atoms/a'], [other, 'concepts/c']], { atom: 1, concept: 1 });
    }, 60_000);

    test('a page that starts to qualify after the preview refuses the apply, and a new preview counts it', async () => {
      const [source, other] = ['near-late', 'far-late'];
      for (const id of [source, other]) await addSource(id);
      await seed(source, ORIGIN, 'note', LABELS);
      await rename(source, ORIGIN, MOVED);
      const empty = await repair(['--source', source]);
      expect(empty.details.dependents).toEqual(NONE);
      await seed(source, 'atoms/a', 'atom', { visibility: 'world', source_slug: ORIGIN });
      expect((await refusal(() => repair(['--source', source, '--apply', '--expect', empty.preview_hash]))).code).toBe('preview_changed');
      const one = await repair(['--source', source]);
      expect(one.details.dependents).toEqual({ ...NONE, atom: 1 });
      await seed(other, 'concepts/c', 'concept', { visibility: 'world', synthesized_by: 'test' });
      await summarize(other, 'concepts/c', source, 'atoms/a');
      expect((await refusal(() => repair(['--source', source, '--apply', '--expect', one.preview_hash]))).code).toBe('preview_changed');
      expect(await remoteReads(source, 'atoms/a')).toBe(false);
      expect(await remoteReads(other, 'concepts/c')).toBe(false);
      await expectExposed(source, [[source, 'atoms/a'], [other, 'concepts/c']], { atom: 1, concept: 1 });
    }, 60_000);

    test('a listed page edited after the preview into one another listed page keeps closed refuses the apply', async () => {
      const source = 'edited-listed';
      await addSource(source);
      await seed(source, 'notes/a', 'note', LABELS);
      await seed(source, 'notes/b', 'note', LABELS);
      const preview = await repair(['--source', source]);
      expect(preview.listing).toHaveLength(2);
      expect(preview.details.dependents).toEqual(NONE);
      await seed(source, 'notes/b', 'note', { derived_from: 'notes/a' });
      const refused = await refusal(() => repair(['--source', source, '--apply', '--expect', preview.preview_hash])).catch(() => null);
      expect(await remoteReads(source, 'notes/b')).toBe(false);
      expect(refused?.code).toBe('preview_changed');
      await expectExposed(source, [[source, 'notes/b']], { derived_from: 1 });
    }, 60_000);

    test('a page tied to a listed page only through another one edited after the preview refuses the apply', async () => {
      const source = 'edited-between';
      await addSource(source);
      await seed(source, 'notes/a', 'note', LABELS);
      await seed(source, 'notes/b', 'note', LABELS);
      const preview = await repair(['--source', source]);
      expect(preview.details.dependents).toEqual(NONE);
      await seed(source, 'notes/b', 'atom', { visibility: 'world', source_slug: 'notes/a' });
      await seed(source, 'concepts/c', 'concept', { visibility: 'world', synthesized_by: 'test' });
      await summarize(source, 'concepts/c', source, 'notes/b');
      const refused = await refusal(() => repair(['--source', source, '--apply', '--expect', preview.preview_hash])).catch(() => null);
      expect(await remoteReads(source, 'concepts/c')).toBe(false);
      expect(refused?.code).toBe('preview_changed');
      await expectExposed(source, [[source, 'notes/b'], [source, 'concepts/c']], { atom: 1, concept: 1 });
    }, 60_000);

    test('a listed page edited after the preview into one nothing keeps closed is skipped, and the rest applies', async () => {
      const source = 'edited-plain';
      await addSource(source);
      await seed(source, 'notes/a', 'note', LABELS);
      await seed(source, 'notes/b', 'note', LABELS);
      const preview = await repair(['--source', source]);
      await seed(source, 'notes/b', 'note', { ...LABELS, topic: 'edited' });
      expect((await repair(['--source', source, '--apply', '--expect', preview.preview_hash])).applied).toBe(1);
      expect(await remoteReads(source, 'notes/a')).toBe(true);
      expect(await remoteReads(source, 'notes/b')).toBe(false);
    }, 60_000);

    test('a page another rule keeps closed, and one tied by an alias that is not a rename, are not counted', async () => {
      const [source, other] = ['near-kept', 'far-kept'];
      for (const id of [source, other]) await addSource(id);
      await seed(source, ORIGIN, 'note', LABELS);
      await seed(source, 'notes/kept', 'note', { visibility: 'private' });
      await rename(source, ORIGIN, MOVED);
      await seed(source, 'atoms/own', 'atom', { visibility: 'private', source_slug: ORIGIN });
      await seed(source, 'atoms/alias', 'atom', { visibility: 'world', source_slug: 'notes/nickname' });
      await engine.executeRaw(`INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, 'notes/nickname', $2, 'page-to-alias')`, [source, MOVED]);
      await seed(source, 'notes/names-old', 'note', { derived_from: ORIGIN });
      await seed(other, 'concepts/two-inputs', 'concept', { visibility: 'world', synthesized_by: 'test' });
      await summarize(other, 'concepts/two-inputs', source, MOVED);
      await summarize(other, 'concepts/two-inputs', source, 'notes/kept');
      const open = [await remoteReads(source, 'atoms/alias'), await remoteReads(source, 'notes/names-old')];
      expect(open).toEqual([true, true]);
      const preview = await repair(['--source', source]);
      expect(preview.details.dependents).toEqual(NONE);
      expect((await repair(['--source', source, '--apply', '--expect', preview.preview_hash])).applied).toBe(1);
      expect(await remoteReads(source, 'atoms/own')).toBe(false);
      expect(await remoteReads(other, 'concepts/two-inputs')).toBe(false);
    }, 60_000);

    test('on a generated brain the statement returns exactly the pages that open when the labels go', async () => {
      const [a, b] = ['gen-a', 'gen-b'];
      for (const id of [a, b]) await addSource(id);
      let state = 20961224;
      const below = (n: number) => { state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff; return (state >> 8) % n; };
      const pick = <T>(list: readonly T[]): T => list[below(list.length)]!;
      const pages: Array<{ source: string; slug: string; type: string; frontmatter: Record<string, unknown> }> = [];
      for (const source of [a, b]) {
        for (let i = 0; i < 40; i++) pages.push({ source, slug: `notes/n${i}`, type: 'note', frontmatter: pick([LABELS, LABELS, { access: 'private' }, { visibility: 'private' }, {}]) });
        for (let i = 40; i < 60; i++) pages.push({ source, slug: `notes/n${i}`, type: 'note', frontmatter: { derived_from: pick([`notes/n${below(40)}`, [`notes/n${below(40)}.md`, `notes/n${below(40)}`]]) } });
        for (let i = 0; i < 60; i++) pages.push({ source, slug: `atoms/a${i}`, type: 'atom', frontmatter: { visibility: pick(['world', 'world', 'world', 'private']), source_slug: pick([`notes/n${below(40)}`, `old/n${below(40)}`, `past/n${below(40)}`]) } });
        for (let i = 0; i < 60; i++) pages.push({ source, slug: `concepts/c${i}`, type: 'concept', frontmatter: { visibility: 'world', synthesized_by: 'test' } });
        for (let i = 0; i < 30; i++) pages.push({ source, slug: `events/e${i}`, type: 'event', frontmatter: { captured_via: 'life-chronicle:test', event: { depth: `notes/n${below(60)}` } } });
      }
      for (const page of pages) {
        await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, deleted_at)
          VALUES ($1, $2, $3, $1, 'body', $4::text::jsonb, CASE WHEN $5 THEN now() END)`, [page.slug, page.source, page.type, JSON.stringify(page.frontmatter), below(12) === 0]);
      }
      for (const source of [a, b]) {
        for (let i = 0; i < 40; i++) {
          await engine.executeRaw(`INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, $2, $3, $4)`,
            [source, `old/n${i}`, `notes/n${below(40)}`, pick(['rename', 'rename', 'rename', 'page-to-alias'])]);
          for (const target of new Set([below(40), below(40)])) {
            await engine.executeRaw('INSERT INTO slug_rename_history (source_id, old_slug, new_slug) VALUES ($1, $2, $3)', [source, `past/n${i}`, `notes/n${target}`]);
          }
        }
      }
      const rows = await engine.executeRaw<{ id: number; source_id: string; slug: string; frontmatter: unknown }>('SELECT id, source_id, slug, frontmatter FROM pages WHERE source_id IN ($1, $2) ORDER BY id', [a, b]);
      const inputs = rows.filter(row => /^(notes|atoms)\//.test(row.slug));
      for (const row of rows.filter(r => r.slug.startsWith('concepts/'))) {
        for (const input of new Set([pick(inputs), ...(below(3) ? [] : [pick(inputs)])])) {
          await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'synthesized_from', 'concept-provenance')`, [row.id, input.id]);
        }
      }
      await readHonorAliases(engine);
      const parsed = (fm: unknown) => (typeof fm === 'string' ? JSON.parse(fm) : fm) as Record<string, unknown>;
      const labelled = rows.filter(row => row.slug.startsWith('notes/') && parsed(row.frontmatter).access === 'private');
      const openNow = async (tx: BrainEngine) => new Set((await tx.executeRaw<{ id: number }>(
        `SELECT p.id FROM pages p WHERE p.source_id IN ('${a}', '${b}') AND p.deleted_at IS NULL AND ${privacyPartSql('p')}`)).map(row => Number(row.id)));
      const before = await openNow(engine);
      const undo = new Error('undo');
      let exposed = 0;
      for (const window of [labelled, labelled.filter(row => row.source_id === a), ...labelled.slice(0, 12).map(row => [row])]) {
        const keys = window.map(row => Object.keys(parsed(row.frontmatter)).sort().join(','));
        const found = await engine.executeRaw<{ id: number }>(dependentsSql(), [window.map(row => Number(row.id)), window.map(row => row.source_id), window.map(row => row.slug), keys]);
        const own = new Set(window.map(row => Number(row.id)));
        let opened: number[] = [];
        await engine.transaction(async tx => {
          await tx.executeRaw(`UPDATE pages SET frontmatter = frontmatter - 'access' - 'visibility' WHERE id = ANY($1::integer[])`, [[...own]]);
          opened = [...await openNow(tx)].filter(id => !before.has(id) && !own.has(id));
          throw undo;
        }).catch(error => { if (error !== undo) throw error; });
        const label = (ids: number[]) => [...new Set(ids)].map(id => { const row = rows.find(r => Number(r.id) === id)!; return `${row.source_id}:${row.slug}`; }).sort();
        expect(label(found.map(row => Number(row.id)))).toEqual(label(opened));
        exposed += opened.length;
      }
      expect(exposed).toBeGreaterThan(60);
    }, 120_000);

    test('a login that cannot read every row the count depends on is refused, and one that can gets the count', async () => {
      const source = 'scoped-role';
      const role = `gbrain_scoped_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
      await addSource(source);
      await seed(source, ORIGIN, 'note', LABELS);
      await seed(source, 'atoms/a', 'atom', { visibility: 'world', source_slug: ORIGIN });
      await rename(source, ORIGIN, MOVED);
      const [origin] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [source, MOVED]);
      const window = [{ mode: 'clear', page_id: Number(origin!.id), source_id: source, slug: MOVED, labels: LABELS }] as never;
      const tables = ['pages', 'links', 'slug_aliases', 'slug_rename_history', 'config'];
      await engine.executeRaw(`CREATE ROLE ${role} NOLOGIN`);
      try {
        await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${role}`);
        await engine.executeRaw(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${role}`);
        for (const table of tables) {
          await engine.executeRaw(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
          await engine.executeRaw(`CREATE POLICY ${role}_read ON ${table} FOR SELECT TO ${role} USING (true)`);
        }
        const asRole = <T>(fn: (tx: BrainEngine) => Promise<T>) => engine.transaction(async tx => {
          await tx.executeRaw(`SET LOCAL ROLE ${role}`);
          try { return await fn(tx); } finally { await tx.executeRaw('RESET ROLE').catch(() => {}); }
        });
        expect((await asRole(tx => windowDependents(tx, window))).counts).toEqual({ ...NONE, atom: 1 });
        for (const table of tables) {
          for (const using of ['false', `current_user <> '${role}'`]) {
            await engine.executeRaw(`ALTER POLICY ${role}_read ON ${table} USING (${using})`);
            const refused = await refusal(() => asRole(tx => windowDependents(tx, window)));
            expect(refused.code).toBe('permission_denied');
            expect(refused.message).toContain(table);
          }
          await engine.executeRaw(`ALTER POLICY ${role}_read ON ${table} USING (true)`);
          await engine.executeRaw(`REVOKE SELECT ON ${table} FROM ${role}`);
          expect((await refusal(() => asRole(tx => windowDependents(tx, window)))).message).toContain(table);
          await engine.executeRaw(`GRANT SELECT ON ${table} TO ${role}`);
        }
        expect((await asRole(tx => windowDependents(tx, window))).counts).toEqual({ ...NONE, atom: 1 });
      } finally {
        await engine.executeRaw(`DROP OWNED BY ${role}`);
        await engine.executeRaw(`DROP ROLE ${role}`);
      }
    }, 60_000);
  });
}
