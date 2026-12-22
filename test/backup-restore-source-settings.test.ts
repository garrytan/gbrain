/**
 * The settings a source keeps through `gbrain backup create` and `gbrain backup restore`, and `gbrain sources
 * check-restored` / `repair-restored` for a brain an earlier release restored without them (backup/restored-sources.ts).
 *
 * 1. Protects: after a restore each owner-only source, however it became one, still answers page_not_found to another
 *    member and its page to the owner, its extract_atoms opt-out holds, and its connector stays off. On a brain restored
 *    without the settings the check names the sources and counts the rows, prints no page content and changes no row; the
 *    repair previews, puts the settings back, reconnects nothing, and leaves a setting or a source changed since alone.
 * 2. Fails when: another member reads a page of such a source, or one derived from it, after a restore or a repair.
 * 3. Real seams: the CLI in child processes, a real archive, tokens verified by the serve --http verifier and dispatched
 *    with remote: true. The Postgres arm holds the restored state a migrated brain carries. The Rust arm needs the addon.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo, OperationError } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { bindCredential } from '../src/core/access/members.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { quarantineRestoredExecution } from '../src/core/backup/quarantine.ts';
import { assertUntracedSupported, checkRestoredSources, planRestoredSources, repairRestoredSources, settingsKeptOnRestore } from '../src/core/backup/restored-sources.ts';
import { createBackup, restoreBackup } from '../src/core/backup/rust-snapshot.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustStore } from '../src/core/rust-engine/store.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { brainDir, makeHome, seedBrain } from './helpers/rust-backup-fixture.ts';

const REPO = resolve(import.meta.dir, '..');
const OWNER = 'owner-example', MEMBER = 'bob-example';
const OPEN = 'open-src';
/** Every way a source is owner-only, by the config it is added with; `path` is a checkout outside the backup. */
const GUARDED: Record<string, { config: Record<string, unknown>; path?: string }> = {
  'src-imessage': { config: { kind: 'imessage', federated: true } },
  'src-contacts': { config: { kind: 'apple-contacts', owner_only: true, federated: true, ac_token_file: '/srv/example/token.json' } },
  'src-checkout': { config: { owner_only: true, federated: true, extract_atoms: false }, path: '/srv/example-outside' },
  'src-url': { config: { owner_only: true, federated: true, remote_url: 'https://example.invalid/r.git' } },
};
const SOURCES = [OPEN, ...Object.keys(GUARDED)];
const canary = (id: string) => `canary${id.replace(/-/g, '')}`;
const DERIVED = 'derived-note';

let temporary: string;
beforeAll(() => { temporary = mkdtempSync(join(tmpdir(), 'gbrain-restored-sources-')); });
afterAll(() => { rmSync(temporary, { recursive: true, force: true }); });

async function cli(home: string, args: string[], extra: Record<string, string> = {}): Promise<{ code: number; out: string }> {
  const { DATABASE_URL: _d, GBRAIN_DATABASE_URL: _g, ...env } = process.env;
  const child = Bun.spawn([process.execPath, '--no-env-file', join(REPO, 'src', 'cli.ts'), ...args], { cwd: home, env: { ...env, GBRAIN_HOME: home, ...extra }, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0 && !out) throw new Error(`gbrain ${args.join(' ')} exited ${code}: ${err}`);
  return { code, out };
}

async function withPglite<T>(home: string, fn: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') });
  __resetPrivateVisibilityCacheForTests();
  try { return await fn(engine); } finally { await engine.disconnect(); }
}

/** One page per source, and one open page derived from the imessage page. */
async function seed(engine: BrainEngine): Promise<void> {
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated":true}'::jsonb)`, [OPEN]);
  for (const [id, { config, path }] of Object.entries(GUARDED)) {
    await engine.executeRaw('INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)', [id, path ?? null, JSON.stringify(config)]);
  }
  for (const id of SOURCES) await engine.putPage(`notes/${id}`, { type: 'note', title: id, compiled_truth: `Planning notes ${canary(id)}.`, timeline: '' }, { sourceId: id });
  await engine.putPage(`notes/${DERIVED}`, { type: 'note', title: DERIVED, compiled_truth: `Planning notes ${canary(DERIVED)}.`, timeline: '' }, { sourceId: OPEN });
  await engine.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
    SELECT 'pages', d.id::text, 'pages', i.id::text, d.source_id FROM pages d, pages i WHERE d.slug = $1 AND i.slug = 'notes/src-imessage'`, [`notes/${DERIVED}`]);
}

/** What `member` gets for a page over MCP, for the owner and another member. */
async function pageReader(engine: BrainEngine): Promise<(member: string, slug: string, sourceId: string) => Promise<string>> {
  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  for (const id of [OWNER, MEMBER]) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
  await setOwner(engine, OWNER);
  const auths: Record<string, AuthInfo> = {};
  for (const member of [OWNER, MEMBER]) {
    const minted = await mintLegacyToken(engine, { name: `${member}-${crypto.randomUUID()}`, scopes: ['read'], takesHolders: ['world'], sourceGrant: SOURCES });
    await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
    auths[member] = await provider.verifyAccessToken(minted.token) as unknown as AuthInfo;
  }
  return async (member, slug, sourceId) => (await dispatchToolCall(engine, 'get_page', { slug: `notes/${slug}`, source_id: sourceId },
    { remote: true, transport: 'http', auth: auths[member]!, sourceId, takesHoldersAllowList: ['world'] })).content.map(c => c.text).join('');
}

/** The sources whose page each caller reads over MCP, plus the derived page. */
async function readers(engine: BrainEngine): Promise<Record<string, string[]>> {
  const reads = await pageReader(engine);
  const out: Record<string, string[]> = {};
  for (const member of [OWNER, MEMBER]) {
    out[member] = [];
    for (const [slug, sourceId] of [...SOURCES.map(id => [id, id]), [DERIVED, OPEN]] as Array<[string, string]>) {
      const text = await reads(member, slug, sourceId);
      if (text.includes(canary(slug))) out[member].push(slug); else expect(text).toContain('page_not_found');
    }
  }
  return out;
}
const PRIVATE_TO_OWNER = { [OWNER]: [...SOURCES, DERIVED], [MEMBER]: [OPEN] };

type SourceState = Record<string, { local_path: string | null; config: Record<string, unknown> }>;
const sourceState = async (engine: BrainEngine): Promise<SourceState> => Object.fromEntries((await engine.listAllSources({ includeArchived: true })).map(s => [s.id, { local_path: s.local_path, config: s.config }]));
function expectDetached(state: SourceState): void {
  for (const id of Object.keys(GUARDED)) {
    expect(state[id]!.local_path).toBeNull();
    expect(Object.keys(state[id]!.config).filter(k => !['federated', 'owner_only', 'extract_atoms', 'syncEnabled', 'restore_detached'].includes(k))).toEqual([]);
    expect(state[id]!.config.syncEnabled).toBe(false);
  }
}

/** Every row of every table the commands could touch, as one digest. */
const digest = async (engine: BrainEngine): Promise<unknown> => engine.executeRaw(`SELECT
  (SELECT md5(string_agg(s::text, '|' ORDER BY s.id)) FROM sources s) AS sources, (SELECT md5(string_agg(c::text, '|' ORDER BY c.key)) FROM config c) AS config,
  (SELECT md5(string_agg(p::text, '|' ORDER BY p.id)) FROM pages p) AS pages, (SELECT count(*)::int FROM owner_only_marks) AS marks,
  (SELECT md5(string_agg(d::text, '|' ORDER BY d.derived_table, d.derived_id, d.input_id)) FROM derivation_inputs d) AS derivations`);

/** What v0.60.738.0 to v0.60.881.0 left behind: the detached config without the two settings. */
const dropSettings = async (engine: BrainEngine) => {
  await engine.executeRaw(`UPDATE sources SET config = config - 'owner_only' - 'extract_atoms' WHERE config ? 'restore_detached'`);
  await engine.executeRaw(`UPDATE config SET value = (value::jsonb - 'settings_kept')::text WHERE key LIKE 'restore.%.detached_execution'`);
};

describe('a restore through the CLI keeps the settings of a detached source', () => {
  test('another member still reads none of the owner-only pages, the owner reads all, and every connector stays off', async () => {
    const home = join(temporary, 'original'), into = join(temporary, 'restored'), archive = join(temporary, 'brain.gbrain-backup');
    mkdirSync(home);
    await cli(home, ['init', '--pglite', '--no-embedding']);
    await withPglite(home, async engine => { await seed(engine); });
    expect((await cli(home, ['backup', 'create', '--output', archive, '--json'])).code).toBe(0);
    expect(await withPglite(home, readers)).toEqual(PRIVATE_TO_OWNER);
    expect((await cli(home, ['backup', 'restore', archive, '--into', into, '--json'])).code).toBe(0);

    await withPglite(into, async engine => {
      expect(await readers(engine)).toEqual(PRIVATE_TO_OWNER);
      const state = await sourceState(engine);
      expectDetached(state);
      for (const [id, { config }] of Object.entries(GUARDED)) expect({ id, ...settingsKeptOnRestore(state[id]!.config) }).toEqual({ id, ...settingsKeptOnRestore(config) });
      expect(state[OPEN]!.config).toEqual({ federated: true });
    });
    const check = JSON.parse((await cli(into, ['sources', 'check-restored', '--json'])).out);
    expect(check).toMatchObject({ restored: true, restores: 1, needs_repair: false, pages_affected: 0, untraced_rows: 0, next: null });
    expect(check.sources.map((s: { status: string }) => s.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(JSON.parse((await cli(home, ['sources', 'check-restored', '--json'])).out)).toMatchObject({ restored: false, needs_repair: false, sources: [] });
  }, 180_000);
});

for (const kind of testBackends()) {
  describe(`a brain restored without the settings (${kind})`, () => {
    let home: string;
    let url = '';
    let close: () => Promise<void> = async () => {};

    async function withBrain<T>(fn: (engine: BrainEngine) => Promise<T>): Promise<T> {
      if (kind === 'pglite') return withPglite(home, fn);
      const engine = new PostgresEngine();
      await engine.connect({ database_url: url, poolSize: 4 });
      __resetPrivateVisibilityCacheForTests();
      try { return await fn(engine); } finally { await engine.disconnect(); }
    }
    async function brain(backend: TestBackend, name: string, dropped = true): Promise<void> {
      await close();
      close = async () => {};
      home = join(temporary, `${backend}-${name}`);
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      if (backend === 'postgres') {
        const made = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        ({ close } = made); url = made.databaseUrl;
        writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: url, embedding_disabled: true }), { mode: 0o600 });
      } else await cli(home, ['init', '--pglite', '--no-embedding']);
      await withBrain(async engine => {
        await seed(engine);
        await restoreAs(engine, 'restore-1');
        if (dropped) await dropSettings(engine);
      });
    }
    async function restoreAs(engine: BrainEngine, restoreId: string): Promise<void> {
      const rows = await engine.executeRaw<{ id: string; local_path: string | null }>('SELECT id, local_path FROM sources ORDER BY id');
      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
        await quarantineRestoredExecution(tx, { sources: rows.map(r => ({ ...r, managed_relative_path: null })), originalRoot: '/old', root: '/new', managedPaths: [], restoreId });
      });
    }
    const run = async (...args: string[]) => JSON.parse((await cli(home, ['sources', ...args, '--json'])).out);
    afterAll(async () => { await close(); });

    test('the check names each source and counts its rows, prints no content and changes nothing; the repair previews, then closes every page', async () => {
      await brain(kind, 'affected');
      const before = await withBrain(async engine => {
        expect((await readers(engine))[MEMBER]).toEqual([...SOURCES, DERIVED]);
        return digest(engine);
      });
      const report = await run('check-restored');
      expect(report).toMatchObject({ restored: true, needs_repair: true, pages_affected: 5, derived_pages: 1, untraced_rows: 0, next: ['gbrain', '--brain', 'host', 'sources', 'repair-restored'] });
      expect(report.notice).toContain('checked independently');
      expect(report.sources.map((s: Record<string, unknown>) => [s.source_id, s.status, s.missing, s.pages])).toEqual([
        ['src-checkout', 'needs_repair', { owner_only: true, extract_atoms: false }, 1], ['src-contacts', 'needs_repair', { owner_only: true }, 1],
        ['src-imessage', 'needs_repair', { owner_only: true }, 1], ['src-url', 'needs_repair', { owner_only: true }, 1]]);
      const text = (await cli(home, ['sources', 'check-restored'])).out;
      expect(text).toContain('src-imessage: lost owner_only: true (1 pages, 0 facts)');
      expect(text).toContain('Give nobody more access to this brain');
      for (const word of ['canary', 'Planning', 'notes/', 'token.json', 'example.invalid']) expect(text + JSON.stringify(report)).not.toContain(word);
      expect((await cli(home, ['sources', 'check-restored', 'src-imessage'])).code).toBe(2);
      expect((await cli(home, ['sources', 'repair-restored', '--dry-run'])).code).toBe(2);
      expect((await run('repair-restored')).applied).toBe(false);
      expect(await withBrain(digest)).toEqual(before);

      const applied = await run('repair-restored', '--apply');
      expect(applied.repaired.map((r: { source_id: string }) => r.source_id)).toEqual(Object.keys(GUARDED).sort());
      await withBrain(async engine => {
        expect(await readers(engine)).toEqual(PRIVATE_TO_OWNER);
        expectDetached(await sourceState(engine));
      });
      expect(await run('repair-restored', '--apply')).toMatchObject({ applied: true, repaired: [], marked_rows: 0 });
      expect(await run('check-restored')).toMatchObject({ needs_repair: false, pages_affected: 0, next: null });
    }, 240_000);

    test('a setting or a source changed since the restore is left alone, and named ids limit the repair', async () => {
      await brain(kind, 'changed');
      await withBrain(async engine => {
        await engine.updateSourceConfig('src-url', { owner_only: false });
        await engine.updateSourceConfig('src-checkout', { extract_atoms: true });
        await engine.executeRaw(`UPDATE sources SET config = '{"federated":true}'::jsonb WHERE id = 'src-contacts'`);
      });
      const before = await withBrain(sourceState);
      expect(Object.fromEntries((await run('check-restored')).sources.map((s: { source_id: string; status: string }) => [s.source_id, s.status]))).toEqual({
        'src-checkout': 'needs_repair', 'src-contacts': 'replaced', 'src-imessage': 'needs_repair', 'src-url': 'changed_since' });
      expect((await cli(home, ['sources', 'check-restored'])).out).toContain('src-contacts: had owner_only: true; added again since the restore without owner_only, left alone');
      const mistyped = await cli(home, ['sources', 'repair-restored', 'open-src', '--apply', '--json']);
      expect(mistyped.code).toBe(2);
      expect(mistyped.out).toContain('gbrain --brain host sources check-restored');
      const both = await cli(home, ['sources', 'repair-restored', 'src-imessage', '--include-untraced', '--apply', '--json']);
      expect(both.code).toBe(2);
      expect(both.out).toContain('cannot be combined with source ids');
      expect(await withBrain(sourceState)).toEqual(before);
      expect((await run('repair-restored', 'src-imessage', '--apply')).repaired).toEqual([{ source_id: 'src-imessage', set: { owner_only: true } }]);
      expect(await run('repair-restored', 'src-imessage')).toMatchObject({ applied: false, needs_repair: true, next: ['gbrain', '--brain', 'host', 'sources', 'repair-restored'] });
      expect((await run('repair-restored', 'src-checkout')).next).toEqual(['gbrain', '--brain', 'host', 'sources', 'repair-restored', 'src-checkout', '--apply']);
      expect((await run('repair-restored', '--apply')).repaired).toEqual([{ source_id: 'src-checkout', set: { owner_only: true } }]);
      const after = await withBrain(sourceState);
      for (const id of ['src-url', 'src-contacts', OPEN]) expect(after[id]).toEqual(before[id]!);
      expect(after['src-checkout']!.config).toMatchObject({ owner_only: true, extract_atoms: true });
      expect(await run('check-restored')).toMatchObject({ needs_repair: false, notice: expect.stringContaining('checked independently') });
    }, 240_000);

    test('a page deleted after the restore: the check counts the rows derived from it and --include-untraced closes them', async () => {
      await brain(kind, 'deleted');
      await withBrain(engine => engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/src-imessage'`));
      expect(await run('check-restored')).toMatchObject({ derived_pages: 0, untraced_rows: 1 });
      expect(await run('repair-restored', '--include-untraced', '--apply')).toMatchObject({ marked_rows: 1 });
      const seen = await withBrain(readers);
      expect(seen[MEMBER]).toEqual([OPEN]);
      expect(seen[OWNER]).toContain(DERIVED);
      expect((await run('check-restored')).untraced_rows).toBe(0);
    }, 240_000);

    test('a page deleted after the restore and a repair without --include-untraced: the check still counts the rows, warns and names the next step', async () => {
      await brain(kind, 'deleted-two-step');
      await withBrain(engine => engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/src-imessage'`));
      expect((await run('repair-restored', '--apply')).repaired).toHaveLength(4);
      expect(await run('repair-restored', '--apply')).toMatchObject({ applied: true, repaired: [], notice: expect.stringContaining('checked independently') });
      expect((await cli(home, ['sources', 'repair-restored', '--apply'])).out).toContain('No source or row was changed; the check lists what is still open.');
      expect(await run('check-restored')).toMatchObject({ needs_repair: false, untraced_rows: 1, notice: expect.stringContaining('checked independently'), next: ['gbrain', '--brain', 'host', 'sources', 'repair-restored', '--include-untraced'] });
      expect((await run('repair-restored', '--include-untraced')).next).toEqual(['gbrain', '--brain', 'host', 'sources', 'repair-restored', '--apply', '--include-untraced']);
      expect(await run('repair-restored', '--include-untraced', '--apply')).toMatchObject({ marked_rows: 1, repaired: [] });
      expect((await withBrain(readers))[MEMBER]).toEqual([OPEN]);
      const settled = await run('check-restored');
      expect(settled).toMatchObject({ needs_repair: false, untraced_rows: 0, next: null });
      expect(settled.notice).toBeUndefined();
    }, 240_000);

    /** Concepts in the open source, each synthesized from the pages named, and the ones each caller reads. */
    const addConcepts = async (engine: BrainEngine, concepts: Record<string, string[]>) => {
      for (const [slug, inputs] of Object.entries(concepts)) {
        await engine.putPage(`notes/${slug}`, { type: 'concept', title: slug, compiled_truth: `Planning notes ${canary(slug)}.`, timeline: '' }, { sourceId: OPEN });
        for (const input of inputs) await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source)
          SELECT c.id, i.id, 'synthesized_from', 'concept-provenance' FROM pages c, pages i WHERE c.slug = $1 AND i.slug = $2`, [`notes/${slug}`, `notes/${input}`]);
      }
    };
    const conceptsReadBy = async (member: string, slugs: string[]) => withBrain(async engine => {
      const reads = await pageReader(engine), seen: string[] = [];
      for (const slug of slugs) if ((await reads(member, slug, OPEN)).includes(canary(slug))) seen.push(slug);
      return seen;
    });
    const content = (engine: BrainEngine) => engine.executeRaw(`SELECT (SELECT md5(string_agg(p::text, '|' ORDER BY p.id)) FROM pages p) AS pages, (SELECT md5(string_agg(f::text, '|' ORDER BY f.id)) FROM facts f) AS facts,
      (SELECT md5(string_agg(l::text, '|' ORDER BY l.id)) FROM links l) AS links, (SELECT count(*)::int FROM owner_only_marks) AS marks, (SELECT count(*)::int FROM derivation_inputs) AS derivations`);

    test('concepts with no input on record: counted and listed, open until --include-untraced closes them, and --reopen gives one back unchanged', async () => {
      const slugs = ['lost-concept', 'ordinary-concept', 'linked-concept'];
      await brain(kind, 'concepts');
      await withBrain(async engine => {
        await addConcepts(engine, { 'lost-concept': ['src-imessage'], 'ordinary-concept': [], 'linked-concept': [OPEN] });
        await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source) VALUES ($1, 'notes/ordinary-concept', 'An ordinary fact.', 'fact', 'world', 'fixture')`, [OPEN]);
        await engine.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) SELECT 'facts', f.id::text, 'pages', p.id::text, $1 FROM facts f, pages p WHERE p.slug = 'notes/ordinary-concept'`, [OPEN]);
        await engine.executeRaw(`DELETE FROM pages WHERE slug IN ('notes/src-imessage', 'notes/${DERIVED}')`);
      });
      // Not the deleted derived page: only the two concepts, and the fact extracted from one.
      expect(await run('check-restored')).toMatchObject({ untraced_rows: 3, unsure_concepts: 1 });
      expect((await run('repair-restored', '--apply')).repaired).toHaveLength(4);
      expect(await conceptsReadBy(MEMBER, slugs)).toEqual(slugs);
      const check = await run('check-restored');
      expect(check).toMatchObject({ needs_repair: false, untraced_rows: 3, notice: expect.stringContaining('checked independently'), next: ['gbrain', '--brain', 'host', 'sources', 'repair-restored', '--include-untraced'] });
      expect(JSON.stringify(check)).not.toContain('notes/');

      const before = await withBrain(content);
      expect((await run('repair-restored', '--include-untraced')).untraced_pages).toEqual([{ source_id: OPEN, slug: 'notes/lost-concept' }, { source_id: OPEN, slug: 'notes/ordinary-concept' }]);
      const preview = (await cli(home, ['sources', 'repair-restored', '--include-untraced'])).out;
      for (const part of ['2 page(s) with no input to trace', 'Some may be ordinary pages', `  ${OPEN}:notes/ordinary-concept`, '1 other row(s), such as facts', 'To open one again: gbrain --brain host sources repair-restored --reopen <source>:<slug> --apply']) expect(preview).toContain(part);
      expect(await withBrain(content)).toEqual(before);
      expect(await run('repair-restored', '--include-untraced', '--apply')).toMatchObject({ marked_rows: 3 });
      expect(await conceptsReadBy(MEMBER, slugs)).toEqual(['linked-concept']);
      expect(await conceptsReadBy(OWNER, slugs)).toEqual(slugs);

      const reopen = ['repair-restored', '--reopen', `${OPEN}:notes/ordinary-concept`];
      expect(await run(...reopen)).toMatchObject({ applied: false, reopened_rows: 0, next: ['gbrain', '--brain', 'host', 'sources', ...reopen, '--apply'] });
      expect(await conceptsReadBy(MEMBER, slugs)).toEqual(['linked-concept']);
      expect(await run(...reopen, '--apply')).toMatchObject({ applied: true, reopened_rows: 2 });
      expect(await conceptsReadBy(MEMBER, slugs)).toEqual(['ordinary-concept', 'linked-concept']);
      expect(await withBrain(content)).toEqual([{ ...before[0]!, marks: Number(before[0]!.marks) + 1 }]);
      expect(await run('check-restored')).toMatchObject({ untraced_rows: 0 });
      expect(await run('repair-restored', '--include-untraced', '--apply')).toMatchObject({ marked_rows: 0 });
      expect(await conceptsReadBy(MEMBER, slugs)).toEqual(['ordinary-concept', 'linked-concept']);
      expect((await cli(home, ['sources', ...reopen, '--apply', '--json'])).code).toBe(2);
    }, 240_000);

    test('a concept that lost one of two inputs: the check says it cannot tell and keeps the warning, and the repair leaves it open', async () => {
      await brain(kind, 'concept-partial');
      await withBrain(async engine => {
        await addConcepts(engine, { 'mixed-concept': ['src-imessage', OPEN] });
        await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/src-imessage'`);
      });
      await run('repair-restored', '--include-untraced', '--apply');
      expect(await run('check-restored')).toMatchObject({ needs_repair: false, untraced_rows: 0, unsure_concepts: 1, next: null, notice: expect.stringContaining('checked independently') });
      const text = (await cli(home, ['sources', 'check-restored'])).out;
      expect(text).toContain('1 concept or question page(s) have an input on record. gbrain cannot tell');
      expect(text).not.toContain('No source needs a repair.');
      expect(await conceptsReadBy(MEMBER, ['mixed-concept'])).toEqual(['mixed-concept']);
    }, 240_000);

    test('--reopen refuses a page a delete trigger marked, one that also comes from another closed page, and a malformed name; nothing opens', async () => {
      await brain(kind, 'reopen-refused');
      await withBrain(async engine => {
        await addConcepts(engine, { 'lone-concept': [], 'later-concept': ['src-url'] });
        await engine.putPage('notes/from-lone', { type: 'note', title: 'from-lone', compiled_truth: `Planning notes ${canary('from-lone')}.`, timeline: '' }, { sourceId: OPEN });
        await engine.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) SELECT 'pages', d.id::text, 'pages', i.id::text, $1 FROM pages d, pages i WHERE d.slug = 'notes/from-lone' AND i.slug = 'notes/lone-concept'`, [OPEN]);
      });
      expect(await run('repair-restored', '--include-untraced', '--apply')).toMatchObject({ marked_rows: 2 });
      await withBrain(engine => engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/src-url'`));
      const refused = async (...pages: string[]) => { const r = await cli(home, ['sources', 'repair-restored', '--reopen', ...pages, '--apply', '--json']); expect(r.code).toBe(2); return r.out; };
      expect(await refused(`${OPEN}:notes/later-concept`)).toContain('is not a page that --include-untraced made owner-only');
      expect(await refused(`${OPEN}:notes/from-lone`)).toContain('also comes from another owner-only page');
      expect(await refused('notes/lone-concept')).toContain('<source>:<slug>');
      const slugs = ['lone-concept', 'later-concept', 'from-lone'];
      expect(await conceptsReadBy(MEMBER, slugs)).toEqual([]);
      expect(await run('repair-restored', '--reopen', `${OPEN}:notes/lone-concept`, '--apply')).toMatchObject({ reopened_rows: 2 });
      expect(await conceptsReadBy(MEMBER, slugs)).toEqual(['lone-concept', 'from-lone']);
    }, 240_000);

    test('a source added again and restored once more: the earlier restore still counts, and its settings are not put on the new source', async () => {
      await brain(kind, 'added-again');
      await withBrain(async engine => {
        await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/src-imessage'`);
        await engine.executeRaw(`UPDATE sources SET local_path = '/srv/example-again', config = '{"federated":true}'::jsonb WHERE id = 'src-imessage'`);
        await engine.executeRaw(`UPDATE sources SET local_path = '/srv/example-url', config = '{"federated":true,"extract_atoms":false}'::jsonb WHERE id = 'src-url'`);
        await restoreAs(engine, 'restore-2');
      });
      const report = await run('check-restored');
      expect(report.untraced_rows).toBe(1);
      const of = (id: string) => report.sources.filter((s: { source_id: string }) => s.source_id === id);
      expect(of('src-imessage')).toEqual([expect.objectContaining({ status: 'replaced', not_in_force: ['owner_only'], missing: {} })]);
      expect(of('src-url')).toEqual([expect.objectContaining({ status: 'ok', had: { extract_atoms: false } }), expect.objectContaining({ status: 'replaced', not_in_force: ['owner_only'], missing: {} })]);
      const applied = await run('repair-restored', '--include-untraced', '--apply');
      expect(applied.marked_rows).toBe(1);
      expect(applied.repaired.map((r: { source_id: string }) => r.source_id)).not.toContain('src-imessage');
    }, 240_000);

    test('a schema without marks: the check says the rows are not counted, keeps the warning, and --include-untraced is refused', async () => {
      await brain(kind, 'old-schema');
      await run('repair-restored', '--apply');
      await withBrain(async engine => {
        await engine.setConfig('version', '321');
        expect((await checkRestoredSources(engine)).untraced_rows).toBeNull();
      });
      expect(await run('check-restored')).toMatchObject({ needs_repair: false, untraced_rows: null, notice: expect.stringContaining('checked independently'), next: ['gbrain', 'init', '--migrate-only'] });
      expect(JSON.stringify(await run('repair-restored', '--include-untraced'))).toContain('needs database schema v322');
    }, 240_000);

    test('the repair re-creates a missing delete trigger; after a restore that kept the settings no row is suspect', async () => {
      await brain(kind, 'triggers');
      const missing = () => withBrain(async engine => (await engine.ownerOnlyMarkTriggers()).missing.length);
      await withBrain(async engine => {
        const [{ tgname }] = await engine.executeRaw<{ tgname: string }>(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'pages'::regclass AND NOT tgisinternal AND tgfoid IN (SELECT oid FROM pg_proc WHERE proname LIKE 'gbrain_owner_only%')`);
        await engine.executeRaw(`DROP TRIGGER ${tgname} ON pages`);
      });
      expect(await missing()).toBe(1);
      await run('repair-restored', '--apply');
      expect(await missing()).toBe(0);

      await brain(kind, 'kept', false);
      await withBrain(async engine => {
        await engine.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) SELECT 'pages', id::text, 'pages', '999999', source_id FROM pages WHERE slug = 'notes/${OPEN}'`);
      });
      expect(await run('check-restored')).toMatchObject({ needs_repair: false, untraced_rows: 0, next: null });
    }, 240_000);

    test.skipIf(kind !== 'postgres')('a database role that row-level security hides rows from is refused, and nothing changes', async () => {
      await brain(kind, 'rls');
      const role = `gbrain_restored_${crypto.randomUUID().slice(0, 8)}`;
      await withBrain(async engine => {
        await engine.executeRaw(`CREATE ROLE ${role} LOGIN PASSWORD 'example' NOSUPERUSER NOBYPASSRLS`);
        try {
          await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${role}`);
          await engine.executeRaw(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
          const before = await digest(engine);
          const limited = await engine.transaction(async tx => {
            await tx.executeRaw(`SET LOCAL ROLE ${role}`);
            const refusal = (run: Promise<unknown>) => run.then(() => 'reported', e => `${(e as OperationError).code}: ${(e as OperationError).message}`);
            return [await refusal(checkRestoredSources(tx)), await refusal(assertUntracedSupported(tx)), await refusal(repairRestoredSources(tx, { includeUntraced: true }))];
          });
          for (const refused of limited) expect(refused).toMatch(/^writer_coordinator_required: .*\bconfig, .*\bsources, /);
          expect(await digest(engine)).toEqual(before);
        } finally {
          await engine.executeRaw(`DROP OWNED BY ${role}`);
          await engine.executeRaw(`DROP ROLE ${role}`);
        }
      });
    }, 240_000);

    test('a restore record that holds no settings for a source: the source and the record are reported, with the warning', async () => {
      await brain(kind, 'damaged');
      await withBrain(async engine => {
        await engine.executeRaw(`UPDATE config SET value = jsonb_set(value::jsonb, '{sources}', (SELECT jsonb_agg(CASE WHEN s->>'id' = 'src-url' THEN jsonb_set(s, '{config}', 'null') ELSE s END) FROM jsonb_array_elements(value::jsonb->'sources') s))::text WHERE key = 'restore.restore-1.detached_execution'`);
      });
      const report = await run('check-restored');
      expect(report).toMatchObject({ no_record: ['src-url'], unreadable_records: ['restore.restore-1.detached_execution'], notice: expect.stringContaining('checked independently') });
      expect(report.sources.map((s: { source_id: string }) => s.source_id)).toEqual(['src-checkout', 'src-contacts', 'src-imessage']);
    }, 240_000);

    test('a mounted brain: every printed command names it, and following them repairs it and leaves the host brain alone', async () => {
      await brain(kind, 'mounted');
      const team = home, host = join(temporary, `${kind}-mount-host`);
      mkdirSync(host);
      await cli(host, ['init', '--pglite', '--no-embedding']);
      await withPglite(host, async engine => { await seed(engine); await restoreAs(engine, 'restore-1'); await dropSettings(engine); });
      const hostBefore = await withPglite(host, digest);
      writeFileSync(join(host, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: [{ id: 'team', path: team, enabled: true,
        ...(kind === 'pglite' ? { engine: 'pglite', database_path: join(team, '.gbrain', 'brain.pglite') } : { engine: 'postgres', database_url: url }) }] }), { mode: 0o600 });
      const follow = async (argv: string[]) => JSON.parse((await cli(host, [...argv.slice(1), '--json'])).out);
      let step = await follow(['gbrain', '--brain', 'team', 'sources', 'check-restored']);
      const printed: string[][] = [];
      while (step.next && printed.length < 5) { printed.push(step.next); step = await follow(step.next); }
      expect(printed.map(argv => argv.slice(1, 3))).toEqual(printed.map(() => ['--brain', 'team']));
      expect(printed.map(argv => argv.slice(4))).toEqual([['repair-restored'], ['repair-restored', '--apply'], ['check-restored']]);
      expect(step).toMatchObject({ needs_repair: false });
      expect((await withBrain(readers))[MEMBER]).toEqual([OPEN]);
      expect(await withPglite(host, digest)).toEqual(hostBefore);
      await withBrain(engine => engine.setConfig('version', '321'));
      const old = (await cli(host, ['--brain', 'team', 'sources', 'check-restored'])).out;
      expect(old).toContain('Upgrade the schema of brain "team" from its own gbrain home, not from here');
      expect(JSON.parse((await cli(host, ['--brain', 'team', 'sources', 'check-restored', '--json'])).out)).toMatchObject({ next: null, upgrade: expect.stringContaining('its own gbrain home') });
      expect((await cli(host, ['--brain', 'team', 'sources', 'repair-restored', '--dry-run'])).out).toContain('gbrain --brain team sources repair-restored [');
      const refused = (await cli(host, ['--brain', 'team', 'sources', 'repair-restored', '--include-untraced', '--apply', '--json'])).out;
      expect(refused).toContain('needs database schema v322');
      for (const text of [old, refused]) expect(text).not.toContain('gbrain init');
      expect(await withPglite(host, digest)).toEqual(hostBefore);
    }, 240_000);

    test('a second restore of an affected brain still leads back to the first one\'s settings; a broken record is reported', async () => {
      await brain(kind, 'twice');
      await withBrain(async engine => {
        await engine.executeRaw(`UPDATE sources SET local_path = '/srv/example-again' WHERE id = 'src-imessage'`);
        await restoreAs(engine, 'restore-2');
        const plan = await planRestoredSources(engine);
        expect(plan.restores).toBe(2);
        expect(plan.sources.find(s => s.source_id === 'src-imessage')).toMatchObject({ status: 'needs_repair', missing: { owner_only: true } });
        await engine.executeRaw(`UPDATE config SET value = 'not json' WHERE key = 'restore.restore-1.detached_execution'`);
      });
      const report = await run('check-restored');
      expect(report).toMatchObject({ needs_repair: false, unreadable_records: ['restore.restore-1.detached_execution'] });
      expect(report.no_record).toEqual(expect.arrayContaining(Object.keys(GUARDED)));
      expect(report.notice).toContain('checked independently');
    }, 240_000);
  });
}

const TARGET = detectAddonTarget();
const BUILT = join(REPO, 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);

test.skipIf(!HAVE_ADDON)('a Rust brain: the restore keeps the same settings on a detached source, connector off', async () => {
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  const root = join(temporary, 'rust-home'), into = join(temporary, 'rust-restored');
  makeHome(root);
  await seedBrain(addon, root, async b => { for (const [id, { config, path }] of Object.entries(GUARDED)) await b.upsertSource({ id, name: id, local_path: path ?? null, config }); });
  await createBackup({ output: `${root}.gbrain-backup`, root, addon });
  await restoreBackup({ archive: `${root}.gbrain-backup`, into, addon });
  const store = await openRustStore(addon, brainDir(into));
  try {
    const state = await sourceState(store.brain as unknown as BrainEngine);
    expectDetached(state);
    for (const [id, { config }] of Object.entries(GUARDED)) expect({ id, ...settingsKeptOnRestore(state[id]!.config) }).toEqual({ id, ...settingsKeptOnRestore(config) });
    expect(settingsKeptOnRestore(state.ext!.config)).toEqual({});
  } finally { await store.close(); }
  expect(JSON.parse(readFileSync(join(into, 'restore-receipt.json'), 'utf8')).state).toBe('ready');
  const check = JSON.parse((await cli(into, ['sources', 'check-restored', '--json'], { GBRAIN_RUST_ENGINE_ADDON: BUILT })).out);
  expect(check).toMatchObject({ restores: 1, needs_repair: false, untraced_rows: 0, no_record: [], unreadable_records: [], next: null });
  expect(check.notice).toBeUndefined();
}, 120_000);

test.skipIf(!HAVE_ADDON)('a Rust brain restored without the settings: the check finds it through the CLI, the repair puts them back, --include-untraced is refused', async () => {
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  const root = join(temporary, 'rust-affected');
  makeHome(root);
  await seedBrain(addon, root, async b => {
    await b.setConfig('restore.restore-1.detached_execution', JSON.stringify({ sources: Object.entries(GUARDED).map(([id, { config }]) => ({ id, config })) }));
    for (const id of Object.keys(GUARDED)) await b.upsertSource({ id, name: id, local_path: null, config: { federated: true, syncEnabled: false, restore_detached: 'restore-1' } });
  });
  const run = async (...args: string[]) => JSON.parse((await cli(root, ['sources', ...args, '--json'], { GBRAIN_RUST_ENGINE_ADDON: BUILT })).out);
  expect(await run('check-restored')).toMatchObject({ restored: true, needs_repair: true, pages_affected: null, untraced_rows: null, next: ['gbrain', '--brain', 'host', 'sources', 'repair-restored'] });
  expect(JSON.stringify(await run('repair-restored', '--include-untraced', '--apply'))).toContain('not available on the Rust engine');
  expect((await run('repair-restored', '--apply')).repaired).toHaveLength(4);
  // Rows whose owner-only input was deleted are not counted here, so the warning stays.
  expect(await run('check-restored')).toMatchObject({ needs_repair: false, untraced_rows: null, next: null, notice: expect.stringContaining('checked independently') });
}, 120_000);
