/**
 * The settings a detached source keeps through `gbrain backup create` and `gbrain backup restore` (backup/restored-sources.ts).
 *
 * 1. Protects: after a restore each owner-only source, however it became one, still answers page_not_found to another
 *    member and its page to the owner, its extract_atoms opt-out holds, and its connector stays off.
 * 2. Fails when: another member reads a page of such a source, or one derived from it, after a restore.
 * 3. Real seams: the CLI in child processes, a real archive, tokens verified by the serve --http verifier and dispatched
 *    with remote: true. The Postgres arm runs the restore's own database step. The Rust arm needs the addon.
 *
 * `gbrain sources set-owner-only` is tested here too, on a brain in the state an earlier release's restore left: `on`
 * closes the source's pages and the ones made from them to another member, `off` asks first and never opens an iMessage
 * source, and a preview, a repeat or a stale --expect changes nothing.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { bindCredential } from '../src/core/access/members.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { quarantineRestoredExecution } from '../src/core/backup/quarantine.ts';
import { runSources } from '../src/commands/sources.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { settingsKeptOnRestore } from '../src/core/backup/restored-sources.ts';
import { createBackup, restoreBackup } from '../src/core/backup/rust-snapshot.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustStore } from '../src/core/rust-engine/store.ts';
import { testBackends } from './helpers/test-backends.ts';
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

    await withPglite(into, dropOwnerOnly);
    await commandAsPrinted(into);
    await withPglite(into, async engine => { expect(await readers(engine)).toEqual(PRIVATE_TO_OWNER); });
  }, 180_000);
});

/** The commands the release text prints, in a brain an earlier release restored: which sources were owner-only, then each set again. */
async function commandAsPrinted(home: string, extra: Record<string, string> = {}): Promise<void> {
  const { restore_id } = JSON.parse(readFileSync(join(home, '.gbrain', 'restore-detached.json'), 'utf8')) as { restore_id: string };
  const shown = await cli(home, ['config', 'get', `restore.${restore_id}.detached_execution`], extra);
  for (const id of Object.keys(GUARDED)) {
    expect(shown.out).toContain(id);
    const preview = await cli(home, ['sources', 'set-owner-only', id, 'on', '--dry-run', '--json'], extra);
    expect(JSON.parse(preview.out)).toMatchObject({ dry_run: true, current: 'off', changed: true });
    const on = await cli(home, ['sources', 'set-owner-only', id, 'on'], extra);
    expect({ code: on.code, out: on.out }).toMatchObject({ code: 0, out: expect.stringContaining('owner-only is now on') });
  }
  expect((await cli(home, ['sources', 'set-owner-only', 'src-imessage', 'off', '--yes', '--json'], extra)).code).toBe(2);
  expect((await cli(home, ['sources', 'set-owner-only', 'src-url', 'off', '--json'], extra)).code).toBe(3);
}

async function openBackend(kind: 'pglite' | 'postgres'): Promise<{ engine: BrainEngine; close: () => Promise<void> }> {
  if (kind === 'postgres') return isolatedPersistencePostgres(process.env.DATABASE_URL!);
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' });
  await engine.initSchema();
  return { engine, close: () => engine.disconnect() };
}
async function detachAll(engine: BrainEngine): Promise<void> {
  const rows = await engine.executeRaw<{ id: string; local_path: string | null }>('SELECT id, local_path FROM sources ORDER BY id');
  await engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
    await quarantineRestoredExecution(tx, { sources: rows.map(r => ({ ...r, managed_relative_path: null })), originalRoot: '/old', root: '/new', managedPaths: [], restoreId: 'restore-1' });
  });
}
/** What an earlier release's restore left: the detached sources without owner_only. */
async function dropOwnerOnly(engine: BrainEngine): Promise<void> {
  for (const id of Object.keys(GUARDED)) await engine.updateSourceConfig(id, { owner_only: null });
}
/** `gbrain sources set-owner-only … --json` in this process: its document and its exit code. */
async function setOwnerOnly(engine: BrainEngine, ...args: string[]): Promise<{ code: number; doc: any }> {
  const out: string[] = [];
  _resetCliExitVerdictForTests();
  const log = spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { out.push(parts.map(String).join(' ')); });
  try { await runSources(engine, ['set-owner-only', ...args, '--json']); } finally { log.mockRestore(); }
  const code = currentExitCode();
  _resetCliExitVerdictForTests();
  process.exitCode = 0;
  return { code, doc: JSON.parse(out.join('\n')) };
}

for (const kind of testBackends()) {
  test(`the restore step keeps the settings of every detached source (${kind})`, async () => {
    const { engine, close } = await openBackend(kind);
    try {
      __resetPrivateVisibilityCacheForTests();
      await seed(engine);
      const before = await sourceState(engine);
      await detachAll(engine);
      const after = await sourceState(engine);
      expectDetached(after);
      for (const id of Object.keys(GUARDED)) expect({ id, ...settingsKeptOnRestore(after[id]!.config) }).toEqual({ id, ...settingsKeptOnRestore(before[id]!.config) });
      expect(await readers(engine)).toEqual(PRIVATE_TO_OWNER);
      expect(JSON.parse((await engine.getConfig('restore.restore-1.detached_execution'))!).settings_kept).toBe(true);
    } finally { await close(); }
  }, 240_000);

  test(`set-owner-only on closes the source and what was made from it; off asks first and refuses an iMessage source (${kind})`, async () => {
    const { engine, close } = await openBackend(kind);
    try {
      await seed(engine);
      await engine.putPage('notes/both', { type: 'note', title: 'both', compiled_truth: 'Made from two sources.', timeline: '' }, { sourceId: OPEN });
      await engine.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
        SELECT 'pages', d.id::text, 'pages', i.id::text, d.source_id FROM pages d, pages i WHERE d.slug = 'notes/both' AND i.slug IN ('notes/src-checkout', 'notes/src-url')`);
      await detachAll(engine);
      await dropOwnerOnly(engine);
      __resetPrivateVisibilityCacheForTests();
      const everything = [...SOURCES, DERIVED];
      expect((await readers(engine))[MEMBER]).toEqual(everything);

      const start = await sourceState(engine);
      expect((await setOwnerOnly(engine, 'src-imessage', 'on', '--dry-run')).doc).toMatchObject({ dry_run: true, current: 'off', changed: true, pages: 2, derived_pages: 1,
        apply: ['gbrain', 'sources', 'set-owner-only', 'src-imessage', 'on', '--expect', 'off'] });
      expect(await setOwnerOnly(engine, 'src-imessage', 'on', '--expect', 'on')).toMatchObject({ code: 1, doc: { code: 'preview_changed' } });
      expect(await setOwnerOnly(engine, 'no-such-source', 'on')).toMatchObject({ code: 2 });
      expect(await setOwnerOnly(engine, 'src-imessage')).toMatchObject({ code: 2 });
      expect(await sourceState(engine)).toEqual(start);

      const vector = `[${[1, ...Array(Number((await engine.executeRaw<{ n: number }>("SELECT atttypmod AS n FROM pg_attribute WHERE attrelid='query_cache'::regclass AND attname='embedding'"))[0]!.n) - 1).fill(0)].join(',')}]`;
      await engine.executeRaw("INSERT INTO query_cache (id, query_text, source_id, embedding, results) VALUES ('stored-before', 'planning', $1, $2::vector, '[]'::jsonb)", [OPEN, vector]);
      const on = await setOwnerOnly(engine, 'src-imessage', 'on', '--expect', 'off');
      expect(on).toMatchObject({ code: 0, doc: { dry_run: false, changed: true, pages: 2, derived_pages: 1, note: expect.stringContaining('may still be open') } });
      expect(await engine.executeRaw('SELECT id FROM query_cache')).toEqual([]);
      expect(await readers(engine)).toEqual({ [OWNER]: everything, [MEMBER]: [OPEN, 'src-contacts', 'src-checkout', 'src-url'] });
      expect(await setOwnerOnly(engine, 'src-imessage', 'on')).toMatchObject({ code: 0, doc: { changed: false, pages: 0 } });
      for (const id of Object.keys(GUARDED)) await setOwnerOnly(engine, id, 'on');
      expect(await readers(engine)).toEqual(PRIVATE_TO_OWNER);

      const closed = await sourceState(engine);
      const asked = await setOwnerOnly(engine, 'src-checkout', 'off');
      expect(asked).toMatchObject({ code: 3, doc: { code: 'confirmation_required', fix: { next: 'ask_user', argv: ['gbrain', 'sources', 'set-owner-only', 'src-checkout', 'off', '--expect', 'on', '--yes'] } } });
      expect(asked.doc.message).toContain('src-checkout:notes/src-checkout');
      expect(await setOwnerOnly(engine, 'src-imessage', 'off', '--yes')).toMatchObject({ code: 2 });
      expect(await setOwnerOnly(engine, 'src-imessage', 'off', '--dry-run')).toMatchObject({ code: 2 });
      expect(await sourceState(engine)).toEqual(closed);
      expect((await setOwnerOnly(engine, 'src-checkout', 'off', '--dry-run')).doc).toMatchObject({ pages: 2, derived_pages: 1 });
      expect(await setOwnerOnly(engine, 'src-checkout', 'off', '--yes')).toMatchObject({ code: 0, doc: { pages: 1, derived_pages: 0, opened: ['src-checkout:notes/src-checkout'] } });
      expect((await readers(engine))[MEMBER]).toEqual([OPEN, 'src-checkout']);

      await engine.executeRaw('DROP TRIGGER gbrain_owner_only_row_deleted_trg ON pages');
      await setOwnerOnly(engine, 'src-checkout', 'on');
      expect((await engine.ownerOnlyMarkTriggers({ ensure: false })).missing).toEqual([]);
      expect(await readers(engine)).toEqual(PRIVATE_TO_OWNER);
      await engine.executeRaw("DELETE FROM config WHERE key = 'restore.restore-1.detached_execution'");
      expect(await setOwnerOnly(engine, 'src-url', 'off', '--yes')).toMatchObject({ code: 2 });
    } finally { await close(); }
  }, 240_000);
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
    await dropOwnerOnly(store.brain as unknown as BrainEngine);
  } finally { await store.close(); }
  await commandAsPrinted(into, { GBRAIN_RUST_ENGINE_ADDON: BUILT });
  const again = await openRustStore(addon, brainDir(into));
  try {
    const state = await sourceState(again.brain as unknown as BrainEngine);
    for (const id of Object.keys(GUARDED)) expect({ id, owner_only: state[id]!.config.owner_only }).toEqual({ id, owner_only: true });
  } finally { await again.close(); }
  expect(JSON.parse(readFileSync(join(into, 'restore-receipt.json'), 'utf8')).state).toBe('ready');
}, 120_000);
