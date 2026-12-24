/**
 * Regression & concurrency suite for #13009 / #12737 (superseding #12752):
 * phantom redirect must never automatically soft-delete or unlink a stub page
 * that holds unaccounted-for data (attachments incl. slug-only & NULL-source
 * rows, raw_data, entity_identities, takes, non-empty tags, timeline event
 * references, dated link transitions, aliases, open loops, holds, etc.), while
 * still redirecting genuinely empty stubs (including empty tags: []).
 *
 * Dual-engine (PGLite + PostgreSQL 16) coverage pins all four guarantees:
 *  1. Already-soft-deleted phantom tombstones with unmoved residue remain
 *     recoverable past retention under automatic: true purge (unmanaged + managed).
 *  2. Bare phantom redirects and intentional user deletes retain existing behavior.
 *  3. Safety checks apply at every destructive boundary (unmanaged soft-delete tx,
 *     managed preparePhantomDelete validate(tx), unmanaged purgeExpired FOR UPDATE tx,
 *     and managed prepareDeletePageMutation validate(tx)), including concurrent writers
 *     and true concurrent PostgreSQL 16 FOR KEY SHARE vs FOR UPDATE transactions.
 *  4. Read-only detection/output (gbrain pages purge-deleted --dry-run) distinguishes
 *     recoverable tombstones from already-purged records requiring backup restoration.
 *  5. Schema-coverage guard pins every live table referencing pages(id) or page_slug.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { linkEntityIdentity } from '../src/core/entity-identity.ts';
import { deletePagePurgeHooks } from '../src/core/persistence/page-purge.ts';
import {
  FILTER_PHANTOM_RESIDUE_PAGE_IDS_SQL,
  IS_PHANTOM_RESIDUE_TOMBSTONE_SQL,
  PHANTOM_PAGE_REF_TABLES,
  PHANTOM_RESIDUE_TOMBSTONES_SQL,
  PHANTOM_UNMOVED_ROWS_SQL,
  isPhantomResidueTombstone,
  phantomHasUnmovedRows,
  preservePhantomTombstoneMarkersForCanonicalSlugs,
  readPhantomResidueTombstones,
  readPhantomUnrepointableDerivedTargets,
} from '../src/core/engine-sql/phantom-residue.ts';
import { isFactWithdrawn } from '../src/core/facts/withdrawal.ts';
import { assertPurgeParams } from '../src/core/persistence/purge-params.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { phantomHasResidue, tryRedirectPhantom } from '../src/core/cycle/phantom-redirect.ts';
import { requestPrincipalForContext, submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { maintenancePreflight, submitMaintenanceIntent } from '../src/core/persistence/prepared-maintenance.ts';
import {
  purgeConsentRequest,
  purgeDeletedPagesCoordinated,
  purgePhaseNote,
  purgePhaseStatus,
  selectPurgeCandidates,
} from '../src/core/persistence/purge-deleted.ts';
import { deferDreamWrite } from '../src/core/cycle/dream-write-deferral.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { compactReceipt } from '../src/core/persistence/journal.ts';
import { purgeStaleCheckpoints } from '../src/core/op-checkpoint.ts';
import { recordRenameAlias, recordSlugLineAlias } from '../src/core/page-state/rename-alias.ts';
import { aliasesRepair } from '../src/core/repair/aliases.ts';
import { resolveRepairScope, runRepair } from '../src/core/repair/core.ts';
import { runPages } from '../src/commands/pages.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'gbrain-phantom-residue-'));
const auditDir = join(root, 'audit');
const storeDir = join(root, 'store');
mkdirSync(auditDir, { recursive: true });
mkdirSync(storeDir, { recursive: true });

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitAll(dir: string, msg: string): void {
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', msg);
}

function makeCtx(engine: BrainEngine, sourceId: string, remote = false) {
  return {
    engine,
    sourceId,
    remote,
    dryRun: false,
    logger: { info() {}, warn() {}, error() {} },
    config: { engine: engine.kind, embedding_disabled: true, storage: { backend: 'local', bucket: 'brain-files', localPath: storeDir } },
  };
}

async function runPagesCli(engine: BrainEngine, args: string[]): Promise<string> {
  const out: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { out.push(parts.map(String).join(' ')); });
  const err = spyOn(console, 'error').mockImplementation(() => {});
  try { await withEnv({ GBRAIN_CONSENT: undefined }, () => runPages(engine, args)); }
  finally { log.mockRestore(); err.mockRestore(); }
  return out.join('\n');
}

interface UnmanagedTarget {
  label: 'pglite' | 'postgres';
  engine: BrainEngine;
  databaseUrl?: string;
  close: () => Promise<void>;
}

const unmanagedTargets: UnmanagedTarget[] = [];
const neverOwnerOnlyTargets: UnmanagedTarget[] = [];
let legacyEngine: PGLiteEngine | undefined;
let oldBackupEngine: PGLiteEngine | undefined;
const backends = testBackends();

beforeAll(async () => {
  if (backends.includes('pglite')) {
    const lite = new PGLiteEngine();
    await lite.connect({});
    await lite.initSchema();
    unmanagedTargets.push({ label: 'pglite', engine: lite, close: () => lite.disconnect() });
    const cleanLite = new PGLiteEngine();
    await cleanLite.connect({});
    await cleanLite.initSchema();
    neverOwnerOnlyTargets.push({ label: 'pglite', engine: cleanLite, close: () => cleanLite.disconnect() });
  }
  legacyEngine = new PGLiteEngine();
  await legacyEngine.connect({});
  await legacyEngine.initSchema();
  oldBackupEngine = new PGLiteEngine();
  await oldBackupEngine.connect({});
  await oldBackupEngine.initSchema();
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(requirePostgresTestDatabase());
    unmanagedTargets.push({ label: 'postgres', engine: pg.engine, databaseUrl: pg.databaseUrl, close: async () => { await pg.engine.disconnect(); await pg.close(); } });
    const cleanPg = await isolatedPersistencePostgres(requirePostgresTestDatabase());
    neverOwnerOnlyTargets.push({ label: 'postgres', engine: cleanPg.engine, databaseUrl: cleanPg.databaseUrl, close: async () => { await cleanPg.engine.disconnect(); await cleanPg.close(); } });
  }
}, 120_000);

afterAll(async () => {
  await legacyEngine?.disconnect();
  await oldBackupEngine?.disconnect();
  for (const t of unmanagedTargets) await t.close();
  for (const t of neverOwnerOnlyTargets) await t.close();
  rmSync(root, { recursive: true, force: true });
});

describe('schema-coverage guard for phantom residue queries', () => {
  test('every live table referencing pages(id) or page_slug is classified in PHANTOM_PAGE_REF_TABLES and queried by all three static residue SQL statements', async () => {
    for (const { engine } of unmanagedTargets) {
      const fks = await engine.executeRaw<{ table_name: string }>(
        `SELECT DISTINCT conrelid::regclass::text AS table_name
         FROM pg_constraint
         WHERE contype = 'f' AND confrelid = 'pages'::regclass`,
      );
      const pageCols = await engine.executeRaw<{ table_name: string }>(
        `SELECT DISTINCT c.table_name
         FROM information_schema.columns c
         JOIN information_schema.tables t
           ON t.table_schema = c.table_schema AND t.table_name = c.table_name
         WHERE c.table_schema = 'public'
           AND t.table_type = 'BASE TABLE'
           AND c.table_name <> 'pages'
           AND c.column_name IN (
             'page_id', 'page_ids', 'page_slug',
             'from_page_id', 'to_page_id', 'origin_page_id',
             'event_page_id', 'guest_page_id', 'synthesis_page_id',
             'take_page_id', 'a_to_page_id', 'b_to_page_id', 'ending_to_page_id'
           )`,
      );

      const discovered = new Set<string>([
        ...fks.map(r => r.table_name.replace(/^public\./, '')),
        ...pageCols.map(r => r.table_name),
      ]);

      const unclassified = [...discovered].filter(t => !(t in PHANTOM_PAGE_REF_TABLES)).sort();
      expect(unclassified).toEqual([]);

      for (const [table, disposition] of Object.entries(PHANTOM_PAGE_REF_TABLES)) {
        expect(['residue', 'migrated', 'derived']).toContain(disposition);
        if (disposition === 'residue') {
          const rx = new RegExp(`\\bFROM\\s+${table}\\b`);
          expect(PHANTOM_UNMOVED_ROWS_SQL).toMatch(rx);
          expect(PHANTOM_RESIDUE_TOMBSTONES_SQL).toMatch(rx);
          expect(IS_PHANTOM_RESIDUE_TOMBSTONE_SQL).toMatch(rx);
          expect(FILTER_PHANTOM_RESIDUE_PAGE_IDS_SQL).toMatch(rx);
        }
      }
      // links.from_page_id/to_page_id are migrated, while links.origin_page_id must remain blocked in all four SQL statements
      expect(PHANTOM_UNMOVED_ROWS_SQL).toContain('l.origin_page_id = $1::int');
      expect(PHANTOM_RESIDUE_TOMBSTONES_SQL).toContain('l.origin_page_id = p.id');
      expect(IS_PHANTOM_RESIDUE_TOMBSTONE_SQL).toContain('l.origin_page_id = p.id');
      expect(FILTER_PHANTOM_RESIDUE_PAGE_IDS_SQL).toContain('l.origin_page_id = p.id');
      // v322/v328 non-owner contract: never plan a static FROM owner_only_marks scan; always use PL/pgSQL gbrain_owner_only_lineage + gbrain_owner_only_marks_denied
      for (const sql of [PHANTOM_UNMOVED_ROWS_SQL, PHANTOM_RESIDUE_TOMBSTONES_SQL, IS_PHANTOM_RESIDUE_TOMBSTONE_SQL, FILTER_PHANTOM_RESIDUE_PAGE_IDS_SQL]) {
        expect(sql).not.toMatch(/\bFROM\s+owner_only_marks\b/);
        expect(sql).toContain('gbrain_owner_only_lineage');
        expect(sql).toContain("gbrain_owner_only_marks_denied('r')");
        expect(sql).toContain('gbrain_access_state_unreadable()');
      }
    }
  });
});

describe('unmanaged phantom redirect residue protection & purge-boundary holds (PGLite + Postgres 16)', () => {
  test('blocks deletion across all residue categories while still redirecting bare stubs, empty tags, and link_relationships', async () => {
    for (const { label, engine } of unmanagedTargets) {
      const brainDir = join(root, `unmanaged-${label}-${randomUUID().slice(0, 8)}`);
      mkdirSync(join(brainDir, 'people'), { recursive: true });
      mkdirSync(join(brainDir, 'companies'), { recursive: true });

      const seedPair = async (
        stub: string,
        canonical: string,
        opts?: { sourceId?: string; frontmatter?: Record<string, unknown>; tags?: string[] },
      ) => {
        const sourceId = opts?.sourceId ?? 'default';
        await engine.putPage(canonical, {
          title: canonical, type: 'person' as never, compiled_truth: `# ${canonical}\n`, frontmatter: {}, timeline: '',
        }, { sourceId });
        writeFileSync(join(brainDir, `${canonical}.md`), `---\ntype: person\ntitle: ${canonical}\n---\n\n# ${canonical}\n`);
        await engine.putPage(stub, {
          title: stub, type: 'person' as never, compiled_truth: `# ${stub}\n`,
          frontmatter: opts?.frontmatter ?? {}, timeline: '', tags: opts?.tags,
        }, { sourceId });
        writeFileSync(join(brainDir, `${stub}.md`), `# ${stub}\n`);
        return (await engine.getPage(stub, { sourceId }))!;
      };

      const redirect = (stub: string, sourceId = 'default') =>
        withEnv({ GBRAIN_AUDIT_DIR: auditDir }, async () =>
          tryRedirectPhantom(engine, (await engine.getPage(stub, { sourceId }))!, sourceId, brainDir, false));

      const assertKept = async (stub: string, sourceId = 'default') => {
        expect(await engine.getPage(stub, { sourceId })).not.toBeNull();
        expect(existsSync(join(brainDir, `${stub}.md`))).toBe(true);
      };

      // Controls: bare stub, empty tags: [], bare stub with links (populates link_relationships)
      await seedPair('anika', 'people/anika-example');
      expect((await redirect('anika')).outcome).toBe('redirected');
      expect(await engine.getPage('anika', { sourceId: 'default' })).toBeNull();
      expect(existsSync(join(brainDir, 'anika.md'))).toBe(false);

      await seedPair('bram', 'people/bram-example', { frontmatter: { title: 'bram', type: 'person', tags: [] }, tags: [] });
      expect((await redirect('bram')).outcome).toBe('redirected');

      await seedPair('cora', 'people/cora-example');
      await engine.putPage('companies/acme-example', {
        title: 'Acme', type: 'company' as never, compiled_truth: '# Acme\n', frontmatter: {}, timeline: '',
      });
      await engine.addLink('companies/acme-example', 'cora', 'mentions', 'mentions');
      expect((await redirect('cora')).outcome).toBe('redirected');

      // Source isolation control: slug-only file in another source must not block default bare stub
      const otherSource = `other_${randomUUID().slice(0, 6)}`;
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [otherSource]);
      await engine.executeRaw(
        "INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, metadata) VALUES ($1, 'devon', NULL, 'other.pdf', $2, 'h0', '{}'::jsonb)",
        [otherSource, `${otherSource}/devon/other.pdf`],
      );
      await seedPair('devon', 'people/devon-example');
      expect((await redirect('devon')).outcome).toBe('redirected');

      // 1a. files bound by page_id
      {
        const p = await seedPair('carla', 'people/carla-example');
        const f = join(root, `carla-${label}.pdf`);
        writeFileSync(f, 'signed-contract');
        expect(await operationsByName.file_upload!.handler(makeCtx(engine, 'default') as never, { path: f, page_slug: 'carla' }))
          .toMatchObject({ status: 'uploaded' });
        expect((await redirect('carla')).outcome).toBe('not_phantom');
        await assertKept('carla');
        await engine.purgeDeletedPages(0);
        expect((await engine.executeRaw('SELECT page_id FROM files WHERE page_id = $1', [p.id])).length).toBe(1);
      }

      // 1b. files slug-only (page_id IS NULL, matching source_id)
      {
        await seedPair('diego', 'people/diego-example');
        await engine.executeRaw(
          "INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, metadata) VALUES ('default', 'diego', NULL, 'slugonly.pdf', $1, 'h1', '{}'::jsonb)",
          [`diego/slugonly-${label}.pdf`],
        );
        expect((await redirect('diego')).outcome).toBe('not_phantom');
        await assertKept('diego');
      }

      // 2. raw_data
      {
        const p = await seedPair('elena', 'people/elena-example');
        await engine.putRawData('elena', 'enrich:example', { role: 'procurement' }, { sourceId: 'default' });
        expect((await redirect('elena')).outcome).toBe('not_phantom');
        await assertKept('elena');
        await engine.purgeDeletedPages(0);
        expect((await engine.executeRaw('SELECT 1 FROM raw_data WHERE page_id = $1', [p.id])).length).toBe(1);
      }

      // 3. entity_identities
      {
        const p = await seedPair('farid', 'people/farid-example');
        await linkEntityIdentity(engine, { entityId: 'person-farid-example', slug: 'farid', sourceId: 'default' });
        expect((await redirect('farid')).outcome).toBe('not_phantom');
        await assertKept('farid');
        await engine.purgeDeletedPages(0);
        expect((await engine.executeRaw('SELECT 1 FROM entity_identities WHERE page_id = $1', [p.id])).length).toBe(1);
      }

      // 4. takes (#12737) + remote=true read preservation
      {
        const p = await seedPair('greta', 'people/greta-example');
        await engine.addTakesBatch([{
          page_id: p.id, row_num: 1, claim: 'Greta prefers async written updates', kind: 'fact',
          holder: 'world', weight: 0.9, active: true,
        }]);
        expect((await redirect('greta')).outcome).toBe('not_phantom');
        await assertKept('greta');
        await engine.purgeDeletedPages(0);
        const takes = await operationsByName.takes_list!.handler(makeCtx(engine, 'default', true) as never, { page_slug: 'greta' }) as Array<{ claim: string }>;
        expect(takes.length).toBe(1);
        expect(takes[0]!.claim).toContain('Greta prefers async written updates');
      }

      // 5a & 5b. tags via frontmatter-only and DB-only addTag
      {
        await seedPair('hugo', 'people/hugo-example', { frontmatter: { title: 'hugo', type: 'person', tags: ['vip'] } });
        expect((await redirect('hugo')).outcome).toBe('not_phantom');
        await assertKept('hugo');
        expect((await engine.getPage('hugo', { sourceId: 'default' }))!.frontmatter?.tags).toEqual(['vip']);

        const p2 = await seedPair('iris', 'people/iris-example');
        await engine.addTag('iris', 'strategic', { sourceId: 'default' });
        expect((await redirect('iris')).outcome).toBe('not_phantom');
        await assertKept('iris');
        expect(await engine.getTags('iris', { sourceId: 'default' })).toEqual(['strategic']);
        expect((await engine.executeRaw('SELECT 1 FROM tags WHERE page_id = $1', [p2.id])).length).toBe(1);
      }

      // 6. timeline_entries.event_page_id
      {
        const p = await seedPair('jules', 'people/jules-example');
        const holder = (await engine.getPage('companies/acme-example', { sourceId: 'default' }))!;
        await engine.executeRaw(
          "INSERT INTO timeline_entries (page_id, date, source, summary, detail, event_page_id) VALUES ($1, '2026-04-01', 'chronicle', 'Jules summit', 'details', $2)",
          [holder.id, p.id],
        );
        expect((await redirect('jules')).outcome).toBe('not_phantom');
        await assertKept('jules');
      }

      // 7. link_transitions
      {
        const p = await seedPair('kiran', 'people/kiran-example');
        const org = (await engine.getPage('companies/acme-example', { sourceId: 'default' }))!;
        await engine.executeRaw(
          "INSERT INTO link_transitions (source_id, from_page_id, to_page_id, link_type, kind, occurred_on, date_precision, producer) VALUES ('default', $1, $2, 'works_at', 'start', '2025-01-15', 'day', 'explicit')",
          [p.id, org.id],
        );
        expect((await redirect('kiran')).outcome).toBe('not_phantom');
        await assertKept('kiran');
      }

      // 8-10. page_aliases, open_loops, page_label_guards, guest_marks, core_edit_notices, write_gate_holds, take_proposals, pinned_questions, link_edge_proposals, secret_store_occurrence
      {
        await seedPair('leila', 'people/leila-example');
        await engine.executeRaw("INSERT INTO page_aliases (source_id, alias_norm, slug, origin, alias_text) VALUES ('default', 'leila alias', 'leila', 'declared', 'Leila Alias')");
        expect((await redirect('leila')).outcome).toBe('not_phantom');

        await seedPair('mateo', 'people/mateo-example');
        await engine.executeRaw("INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, detector, page_slug) VALUES ('default', $1, 'decision_pending', 'Follow up with Mateo', 'manual', 'mateo')", [`loop-${label}`]);
        expect((await redirect('mateo')).outcome).toBe('not_phantom');

        const p1 = await seedPair('nadia', 'people/nadia-example');
        await engine.executeRaw("INSERT INTO page_label_guards (page_id, tier) VALUES ($1, 'user_confirmed')", [p1.id]);
        expect((await redirect('nadia')).outcome).toBe('not_phantom');

        const p2 = await seedPair('omar', 'people/omar-example');
        await engine.executeRaw("INSERT INTO guest_marks (page_id, source_id, slug_at_write, audience_member, group_slug, sender_label, saved_at, writer_kind, writer_id) VALUES ($1, 'default', 'omar', 'member-1', 'group-a', 'guest', now(), 'mcp', 'w1')", [p2.id]);
        expect((await redirect('omar')).outcome).toBe('not_phantom');

        await seedPair('priya', 'people/priya-example');
        await engine.executeRaw("INSERT INTO core_edit_notices (source_id, slug, actor) VALUES ('default', 'priya', 'owner')");
        expect((await redirect('priya')).outcome).toBe('not_phantom');

        const p4 = await seedPair('quinn', 'people/quinn-example');
        await engine.executeRaw("INSERT INTO write_gate_holds (kind, source_id, slug, page_id, fingerprint, detector_version, tier, payload) VALUES ('fact', 'default', 'quinn', $1, $2, 1, 'external_untrusted', '{}'::jsonb)", [p4.id, `fp-${label}`]);
        expect((await redirect('quinn')).outcome).toBe('not_phantom');

        await seedPair('ravi', 'people/ravi-example');
        await engine.executeRaw("INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, proposal_run_id, claim_text, kind, holder, weight, model_id) VALUES ('default', 'ravi', 'h', 'v1', 'r1', 'Ravi ships weekly', 'fact', 'default', 0.8, 'test')");
        expect((await redirect('ravi')).outcome).toBe('not_phantom');

        await seedPair('sana', 'people/sana-example');
        await engine.executeRaw("INSERT INTO pinned_questions (source_id, slug, question, created_by) VALUES ('default', 'sana', 'What is Sana working on?', 'owner')");
        expect((await redirect('sana')).outcome).toBe('not_phantom');

        const p7 = await seedPair('tomas', 'people/tomas-example');
        const org = (await engine.getPage('companies/acme-example', { sourceId: 'default' }))!;
        await engine.executeRaw("INSERT INTO link_edge_proposals (source_id, from_page_id, a_to_page_id, b_to_page_id, link_type, evidence_hash, status) VALUES ('default', $1, $2, $2, 'works_at', $3, 'rejected')", [p7.id, org.id, `ev-${label}`]);
        expect((await redirect('tomas')).outcome).toBe('not_phantom');

        const p8 = await seedPair('uma', 'people/uma-example');
        const ssId = `ss_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        await engine.executeRaw("INSERT INTO secret_store (id, source_id, rule, ciphertext, nonce, tag, key_id, value_mac) VALUES ($1, 'default', 'api_key', 'ct', 'nc', 'tg', '0123456789abcdef', $2)", [ssId, 'a'.repeat(64)]);
        await engine.executeRaw("INSERT INTO secret_store_occurrence (entry_id, source_id, page_id, slug, field, origin) VALUES ($1, 'default', $2, 'uma', 'body', 'capture')", [ssId, p8.id]);
        expect((await redirect('uma')).outcome).toBe('not_phantom');
      }
    }
  }, 180_000);

  test('legacy files row with page_id IS NULL and source_id IS NULL blocks redirect (parity with deletePurgedPageFiles)', async () => {
    const legacy = legacyEngine!;
    await legacy.executeRaw('ALTER TABLE files ALTER COLUMN source_id DROP NOT NULL');
    await legacy.putPage('people/vikram-example', { title: 'vikram-example', type: 'person' as never, compiled_truth: '# vikram-example\n', frontmatter: {}, timeline: '' });
    await legacy.putPage('vikram', { title: 'vikram', type: 'person' as never, compiled_truth: '# vikram\n', frontmatter: {}, timeline: '' });
    await legacy.executeRaw("INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, metadata) VALUES (NULL, 'vikram', NULL, 'legacy.pdf', 'vikram/legacy.pdf', 'hl', '{}'::jsonb)");
    const stub = (await legacy.getPage('vikram', { sourceId: 'default' }))!;
    expect(await phantomHasResidue(legacy, stub)).toBe(true);
  }, 60_000);

  test('destructive soft-delete boundary: concurrent attachment arriving right before soft-delete aborts deletion and preserves file', async () => {
    for (const { label, engine } of unmanagedTargets) {
      const brainDir = join(root, `unmanaged-race-${label}-${randomUUID().slice(0, 8)}`);
      mkdirSync(join(brainDir, 'people'), { recursive: true });
      const stub = `wren${label[0]}`;
      const canonical = `people/${stub}-example`;
      await engine.putPage(canonical, { title: canonical, type: 'person' as never, compiled_truth: `# ${canonical}\n`, frontmatter: {}, timeline: '' });
      writeFileSync(join(brainDir, `${canonical}.md`), `---\ntype: person\ntitle: ${canonical}\n---\n\n# ${canonical}\n`);
      const fenceStubBody = ['# ' + stub, '', '## Facts', '', '<!--- gbrain:facts:begin -->', '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |', '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|', '| 1 | Founded Wren Labs | fact | 1.0 | private | high | 2025-01-01 |  | note |  |', '<!--- gbrain:facts:end -->', ''].join('\n');
      await engine.putPage(stub, { title: stub, type: 'person' as never, compiled_truth: fenceStubBody, frontmatter: {}, timeline: '' });
      writeFileSync(join(brainDir, `${stub}.md`), fenceStubBody);
      const page = (await engine.getPage(stub, { sourceId: 'default' }))!;
      await engine.executeRaw("INSERT INTO facts (source_id, entity_slug, source_markdown_slug, row_num, fact, source) VALUES ('default', $1, $1, 1, 'Founded Wren Labs', 'fence:reconcile')", [stub]);
      await engine.executeRaw("INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ('default', 'private', $1, 'hash_wren_secret')", [stub]);

      const origTx = engine.transaction;
      let injected = false;
      engine.transaction = (async function <T>(this: BrainEngine, fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
        if (this === engine && !injected && new Error().stack?.includes('tryRedirectPhantom')) {
          injected = true;
          await engine.putRawData(stub, 'race:concurrent', { urgent: true }, { sourceId: 'default' });
        }
        return origTx.call(this, fn) as Promise<T>;
      }) as BrainEngine['transaction'];

      let res: Awaited<ReturnType<typeof tryRedirectPhantom>>;
      try {
        res = await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, () => tryRedirectPhantom(engine, page, 'default', brainDir, false));
      } finally {
        engine.transaction = origTx;
      }

      expect(injected).toBe(true);
      expect(res.outcome).toBe('drift');
      expect(await engine.getPage(stub, { sourceId: 'default' })).not.toBeNull();
      expect(existsSync(join(brainDir, `${stub}.md`))).toBe(true);
      expect((await engine.executeRaw('SELECT 1 FROM raw_data WHERE page_id = $1', [page.id])).length).toBe(1);
      // #13009 p1/red-team#2 + p2/adversarial-native#2 + p3/red-team#1: aborted redirect leaves ZERO canonical DB/disk writes, ZERO .tmp leftovers, and ZERO moved withdrawals, facts, or aliases!
      expect((await engine.getPage(canonical, { sourceId: 'default' }))?.compiled_truth).not.toContain('Founded Wren Labs');
      expect(readFileSync(join(brainDir, `${canonical}.md`), 'utf-8')).not.toContain('Founded Wren Labs');
      expect(existsSync(join(brainDir, `${canonical}.md.tmp`))).toBe(false);
      expect((await engine.executeRaw('SELECT 1 FROM slug_aliases WHERE source_id = $1 AND alias_slug = $2', ['default', stub])).length).toBe(0);
      expect((await engine.executeRaw('SELECT 1 FROM slug_rename_history WHERE source_id = $1 AND old_slug = $2', ['default', stub])).length).toBe(0);
      expect((await engine.executeRaw("SELECT 1 FROM fact_withdrawals WHERE source_id = 'default' AND subject = $1 AND fact_hash = 'hash_wren_secret'", [stub])).length).toBe(1);
      expect((await engine.executeRaw("SELECT 1 FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND expired_at IS NULL", [stub])).length).toBe(1);

      // p3/red-team#1 defense-in-depth: even on a clean redirect, an unstruck fence row backed by fact_withdrawals is overlaid as withdrawn before merging onto canonical
      const wStub = `viva${label[0]}`;
      const wCanon = `people/${wStub}-example`;
      await engine.putPage(wCanon, { title: wCanon, type: 'person' as never, compiled_truth: `# ${wCanon}\n`, frontmatter: {}, timeline: '' });
      writeFileSync(join(brainDir, `${wCanon}.md`), `---\ntype: person\ntitle: ${wCanon}\n---\n\n# ${wCanon}\n`);
      const wFenceBody = ['# ' + wStub, '', '## Facts', '', '<!--- gbrain:facts:begin -->', '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |', '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|', '| 1 | Withdrawn secret claim | fact | 1.0 | private | high | 2025-01-01 |  | note |  |', '<!--- gbrain:facts:end -->', ''].join('\n');
      await engine.putPage(wStub, { title: wStub, type: 'person' as never, compiled_truth: wFenceBody, frontmatter: {}, timeline: '' });
      writeFileSync(join(brainDir, `${wStub}.md`), wFenceBody);
      await engine.executeRaw("INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ('default', 'private', $1, gbrain_fact_fingerprint('Withdrawn secret claim'))", [wStub]);
      const wPage = (await engine.getPage(wStub, { sourceId: 'default' }))!;
      expect((await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, () => tryRedirectPhantom(engine, wPage, 'default', brainDir, false))).outcome).toBe('redirected');
      expect((await engine.getPage(wCanon, { sourceId: 'default' }))?.compiled_truth).toContain('withdrawn');

      // red-team#1: concurrent body prose edit arriving right before FOR UPDATE aborts soft-delete + preserves file + leaves no alias
      const proseStub = `milo${label[0]}`;
      await engine.putPage(`people/${proseStub}-example`, { title: `${proseStub}-example`, type: 'person' as never, compiled_truth: `# ${proseStub}-example\n`, frontmatter: {}, timeline: '' });
      writeFileSync(join(brainDir, `people/${proseStub}-example.md`), `---\ntype: person\ntitle: ${proseStub}-example\n---\n\n# ${proseStub}-example\n`);
      await engine.putPage(proseStub, { title: proseStub, type: 'person' as never, compiled_truth: `# ${proseStub}\n`, frontmatter: {}, timeline: '' });
      writeFileSync(join(brainDir, `${proseStub}.md`), `# ${proseStub}\n`);
      const prosePage = (await engine.getPage(proseStub, { sourceId: 'default' }))!;

      let injectedProse = false;
      engine.transaction = (async function <T>(this: BrainEngine, fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
        if (this === engine && !injectedProse && new Error().stack?.includes('tryRedirectPhantom')) {
          injectedProse = true;
          await engine.putPage(proseStub, { title: proseStub, type: 'person' as never, compiled_truth: `# ${proseStub}\n\nConcurrent user prose.\n`, frontmatter: { custom_key: 'keep' }, timeline: '' });
        }
        return origTx.call(this, fn) as Promise<T>;
      }) as BrainEngine['transaction'];
      let proseRes: Awaited<ReturnType<typeof tryRedirectPhantom>>;
      try {
        proseRes = await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, () => tryRedirectPhantom(engine, prosePage, 'default', brainDir, false));
      } finally {
        engine.transaction = origTx;
      }
      expect(injectedProse).toBe(true);
      expect(proseRes.outcome).toBe('drift');
      expect((await engine.getPage(proseStub, { sourceId: 'default' }))?.compiled_truth).toContain('Concurrent user prose');
      expect(existsSync(join(brainDir, `${proseStub}.md`))).toBe(true);
      expect((await engine.executeRaw('SELECT 1 FROM slug_aliases WHERE source_id = $1 AND alias_slug = $2', ['default', proseStub])).length).toBe(0);

      // red-team#1 ('gone' branch): page deleted right before FOR UPDATE aborts without unlinking file or adding alias
      const goneStub = `theo${label[0]}`;
      await engine.putPage(`people/${goneStub}-example`, { title: `${goneStub}-example`, type: 'person' as never, compiled_truth: `# ${goneStub}-example\n`, frontmatter: {}, timeline: '' });
      writeFileSync(join(brainDir, `people/${goneStub}-example.md`), `---\ntype: person\ntitle: ${goneStub}-example\n---\n\n# ${goneStub}-example\n`);
      await engine.putPage(goneStub, { title: goneStub, type: 'person' as never, compiled_truth: `# ${goneStub}\n`, frontmatter: {}, timeline: '' });
      writeFileSync(join(brainDir, `${goneStub}.md`), `# ${goneStub}\n`);
      const gonePage = (await engine.getPage(goneStub, { sourceId: 'default' }))!;

      let injectedGone = false;
      engine.transaction = (async function <T>(this: BrainEngine, fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
        if (this === engine && !injectedGone && new Error().stack?.includes('tryRedirectPhantom')) {
          injectedGone = true;
          await engine.softDeletePage(goneStub, { sourceId: 'default' });
        }
        return origTx.call(this, fn) as Promise<T>;
      }) as BrainEngine['transaction'];
      let goneRes: Awaited<ReturnType<typeof tryRedirectPhantom>>;
      try {
        goneRes = await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, () => tryRedirectPhantom(engine, gonePage, 'default', brainDir, false));
      } finally {
        engine.transaction = origTx;
      }
      expect(injectedGone).toBe(true);
      expect(goneRes.outcome).toBe('drift');
      expect(existsSync(join(brainDir, `${goneStub}.md`))).toBe(true);
      expect((await engine.executeRaw('SELECT 1 FROM slug_aliases WHERE source_id = $1 AND alias_slug = $2', ['default', goneStub])).length).toBe(0);

      // Capy R1 deadlock regression: canonical created BEFORE phantom (canonical.id < phantom.id,
      // while phantom.slug < canonical.slug). commitPhantomRedirectTx must acquire both page keys
      // through tx.lockPageKeys in canonical (sourceId, slug) order so concurrent lockPageKeys
      // writers (e.g. autoLinkWrittenPage) never AB-BA deadlock on PostgreSQL.
      const lockStub = `loki${label[0]}`;
      const lockCanonical = `people/${lockStub}-example`;
      await engine.putPage(lockCanonical, { title: `${lockStub}-example`, type: 'person' as never, compiled_truth: `# ${lockStub}-example\n`, frontmatter: {}, timeline: '' });
      writeFileSync(join(brainDir, `${lockCanonical}.md`), `---\ntype: person\ntitle: ${lockStub}-example\n---\n\n# ${lockStub}-example\n`);
      await engine.putPage(lockStub, { title: lockStub, type: 'person' as never, compiled_truth: `# ${lockStub}\n`, frontmatter: {}, timeline: '' });
      writeFileSync(join(brainDir, `${lockStub}.md`), `# ${lockStub}\n`);
      const lockCanPage = (await engine.getPage(lockCanonical, { sourceId: 'default' }))!;
      const lockStubPage = (await engine.getPage(lockStub, { sourceId: 'default' }))!;
      expect(lockCanPage.id).toBeLessThan(lockStubPage.id);
      expect(lockStub < lockCanonical).toBe(true);

      const lockedPairs: Array<Array<{ sourceId: string; slug: string }>> = [];
      engine.transaction = (async function <T>(this: BrainEngine, fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
        return origTx.call(this, async tx => {
          const origLock = tx.lockPageKeys.bind(tx);
          tx.lockPageKeys = async keys => {
            lockedPairs.push(keys.map(k => ({ sourceId: k.sourceId, slug: k.slug })));
            return origLock(keys);
          };
          return fn(tx);
        }) as Promise<T>;
      }) as BrainEngine['transaction'];

      let peer: PostgresEngine | null = null;
      let releasePeer!: () => void;
      const peerHeld = new Promise<void>(r => { releasePeer = r; });
      let peerReady!: () => void;
      const peerLocked = new Promise<void>(r => { peerReady = r; });
      let peerTx: Promise<void> | null = null;
      try {
        const target = unmanagedTargets.find(t => t.engine === engine)!;
        if (target.databaseUrl) {
          peer = new PostgresEngine();
          await peer.connect({ database_url: target.databaseUrl, poolSize: 2 });
          peerTx = peer.transaction(async ptx => {
            // Mimics runAutoLink/lockPageKeys locking lockStub ('loki*') first, then lockCanonical ('people/loki*').
            // Under the old ascending-id lock order (canonical.id < phantom.id), acquiring lockCanonical here
            // after redirect held lockCanonical and waited on lockStub caused a PostgreSQL 40P01 deadlock.
            await ptx.lockPageKeys([{ sourceId: 'default', slug: lockStub }]);
            peerReady();
            await peerHeld;
            await ptx.lockPageKeys([{ sourceId: 'default', slug: lockCanonical }]);
          });
          await peerLocked;
        }
        const redirectPromise = withEnv({ GBRAIN_AUDIT_DIR: auditDir }, () => tryRedirectPhantom(engine, lockStubPage, 'default', brainDir, false));
        if (peerTx && peer) {
          const deadline = Date.now() + 10_000;
          let contended = false;
          while (Date.now() < deadline) {
            const blocked = await peer.executeRaw<{ n: number }>(
              `SELECT 1 AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'active' AND wait_event_type = 'Lock' AND query ILIKE '%FOR UPDATE%'`,
            );
            if (blocked.length > 0) { contended = true; break; }
            await Bun.sleep(10); // gstack-timing-ok: yields event loop while polling pg_stat_activity for lock contention
          }
          expect(contended).toBe(true);
          releasePeer();
          await peerTx;
        }
        const lockRes = await redirectPromise;
        expect(lockRes.outcome).toBe('redirected');
      } finally {
        engine.transaction = origTx;
        releasePeer();
        if (peer) await peer.disconnect();
      }
      expect(lockedPairs.some(pair =>
        pair.some(k => k.sourceId === 'default' && k.slug === lockStub)
        && pair.some(k => k.sourceId === 'default' && k.slug === lockCanonical),
      )).toBe(true);
    }
  }, 120_000);

  test('unmoved active facts and scalar string frontmatter.tags block redirect and hold tombstones without falsely blocking other-page facts', async () => {
    for (const { label, engine } of unmanagedTargets) {
      const sourceId = `uf_${label[0]}_${randomUUID().slice(0, 6)}`;
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [sourceId]);

      const seedPair = async (slug: string, frontmatter: Record<string, unknown> = {}) => {
        await engine.putPage(`people/${slug}-example`, { title: `${slug}-example`, type: 'person' as never, compiled_truth: `# ${slug}-example\n`, frontmatter: {}, timeline: '' }, { sourceId });
        await engine.putPage(slug, { title: slug, type: 'person' as never, compiled_truth: `# ${slug}\n`, frontmatter, timeline: '' }, { sourceId });
        return (await engine.getPage(slug, { sourceId }))!;
      };

      // 1. Active fact with entity_slug = stub and source_markdown_slug IS NULL
      const fEntity = await seedPair('fentity');
      await engine.executeRaw("INSERT INTO facts (source_id, entity_slug, fact, source) VALUES ($1, 'fentity', 'Founded Unfenced Co', 'manual')", [sourceId]);
      expect(await phantomHasResidue(engine, fEntity)).toBe(true);

      // 2. Active unfenced fact with source_markdown_slug = stub and row_num IS NULL
      const fUnfenced = await seedPair('funfenced');
      await engine.executeRaw("INSERT INTO facts (source_id, entity_slug, source_markdown_slug, row_num, fact, source) VALUES ($1, 'people/other', 'funfenced', NULL, 'Unfenced row', 'manual')", [sourceId]);
      expect(await phantomHasResidue(engine, fUnfenced)).toBe(true);

      // 3. Active extractedFromPageSql fact (source_markdown_slug IS NULL, source='mcp:put_page', context='<slug> — ...')
      const fExtracted = await seedPair('fextracted');
      await engine.executeRaw("INSERT INTO facts (source_id, entity_slug, source_markdown_slug, fact, context, source) VALUES ($1, 'people/other', NULL, 'Extracted claim', 'fextracted — paragraph 1', 'mcp:put_page')", [sourceId]);
      expect(await phantomHasResidue(engine, fExtracted)).toBe(true);

      // 4. Scalar string frontmatter.tags ('vip') with no tags-table row
      const fStrTag = await seedPair('fstrtag', { tags: 'vip' });
      expect(await phantomHasResidue(engine, fStrTag)).toBe(true);

      // 5. Control: active fact with entity_slug = stub owned by ANOTHER live page does NOT falsely block redirect!
      await engine.putPage('meetings/standup', { title: 'standup', type: 'meeting' as never, compiled_truth: '# standup\n', frontmatter: {}, timeline: '' }, { sourceId });
      const fOtherPage = await seedPair('fother');
      await engine.executeRaw("INSERT INTO facts (source_id, entity_slug, source_markdown_slug, row_num, fact, source) VALUES ($1, 'fother', 'meetings/standup', 1, 'Mentioned in standup', 'fence:reconcile')", [sourceId]);
      expect(await phantomHasResidue(engine, fOtherPage)).toBe(false);

      // Pre-fix tombstones for all 4 residue cases are held by readPhantomResidueTombstones / automatic purge
      for (const p of [fEntity, fUnfenced, fExtracted, fStrTag]) {
        await engine.executeRaw("INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, $2, $3, 'rename')", [sourceId, p.slug, `people/${p.slug}-example`]);
        await engine.softDeletePage(p.slug, { sourceId });
      }
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE source_id = $1 AND deleted_at IS NOT NULL", [sourceId]);
      const autoPurge = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true, only: p => p.source_id === sourceId });
      expect(autoPurge.phantom_residue_held).toBeGreaterThanOrEqual(4);
      expect(autoPurge.count).toBe(0);
      expect(autoPurge.blocked.filter(b => b.source_id === sourceId).map(b => b.slug).sort()).toEqual(['fentity', 'fextracted', 'fstrtag', 'funfenced']);

      // r4/specialist#3: open_loops.counterparty_slug, memory_proposals, and trust_proposals block redirect!
      const fLoop = await seedPair('floop');
      await engine.executeRaw("INSERT INTO open_loops (source_id, dedup_key, loop_type, counterparty_slug, summary, detector) VALUES ($1, 'k-cp', 'commitment_owed_by_me', 'floop', 'Follow up', 'manual')", [sourceId]);
      expect(await phantomHasResidue(engine, fLoop)).toBe(true);

      const fMemProp = await seedPair('fmemp');
      await engine.executeRaw(
        `INSERT INTO memory_proposals (principal_kind, principal_id, request_id, system, external_id, member_id, source_id, source_incarnation, kind, operation, slug, payload_digest, authority, expires_at)
         VALUES ('agent', 'a1', $1::uuid, 'sys', 'ext1', 'm1', $2, $3::uuid, 'timeline', 'add_timeline_entry', 'fmemp', 'dig', '{}'::jsonb, now() + interval '1 day')`,
        [randomUUID(), sourceId, randomUUID()],
      );
      expect(await phantomHasResidue(engine, fMemProp)).toBe(true);

      const fTrustProp = await seedPair('ftrust');
      await engine.executeRaw(
        `INSERT INTO trust_proposals (action, source_id, target_table, target_id, proposer)
         VALUES ('lower_page', $1, 'pages', $2, 'agent')`,
        [sourceId, fTrustProp.id],
      );
      expect(await phantomHasResidue(engine, fTrustProp)).toBe(true);

      // r4/red-team#6: segmented root page returns true from phantomHasResidue without throwing page_body_segmented
      const segStub = await seedPair('fseg');
      const segFake = { ...segStub, body_storage: 'segmented' as const };
      Object.defineProperty(segFake, 'compiled_truth', { get() { throw new Error('page_body_segmented'); } });
      expect(await phantomHasResidue(engine, segFake as never)).toBe(true);

      // r4/specialist#2: assertPurgeParams rejects remote or malformed automatic_retention
      expect(() => assertPurgeParams({ slug: 'x', purge: true, retention: true, automatic_retention: true }, false)).not.toThrow();
      expect(() => assertPurgeParams({ slug: 'x', automatic_retention: true }, true)).toThrow(/automatic_retention/i);
      expect(() => assertPurgeParams({ slug: 'x', purge: true, automatic_retention: true }, false)).toThrow(/automatic_retention/i);
      expect(() => assertPurgeParams({ slug: 'x', purge: true, retention: true, automatic_retention: 'yes' }, false)).toThrow(/automatic_retention/i);

      // r4/red-team#2: concurrent withdrawal committed after preserveWithdrawnFenceRows aborts redirect instead of writing un-struck claim to canonical.md
      const brainDir = join(root, `unmanaged-wd-${label}-${randomUUID().slice(0, 6)}`);
      mkdirSync(join(brainDir, 'people'), { recursive: true });
      const wdStub = `nora${label[0]}`;
      const wdCanon = `people/${wdStub}-example`;
      await engine.putPage(wdCanon, { title: wdCanon, type: 'person' as never, compiled_truth: `# ${wdCanon}\n`, frontmatter: {}, timeline: '' }, { sourceId });
      writeFileSync(join(brainDir, `${wdCanon}.md`), `---\ntype: person\ntitle: ${wdCanon}\n---\n\n# ${wdCanon}\n`);
      const wdFence = ['# ' + wdStub, '', '## Facts', '', '<!--- gbrain:facts:begin -->', '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |', '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|', '| 1 | Concurrent forget claim | fact | 1.0 | private | high | 2025-01-01 |  | note |  |', '<!--- gbrain:facts:end -->', ''].join('\n');
      await engine.putPage(wdStub, { title: wdStub, type: 'person' as never, compiled_truth: wdFence, frontmatter: {}, timeline: '' }, { sourceId });
      writeFileSync(join(brainDir, `${wdStub}.md`), wdFence);
      const wdPage = (await engine.getPage(wdStub, { sourceId }))!;
      const origTxWd = engine.transaction;
      let injectedWd = false;
      engine.transaction = (async function <T>(this: BrainEngine, fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
        if (this === engine && !injectedWd && new Error().stack?.includes('commitPhantomRedirectTx')) {
          injectedWd = true;
          await engine.executeRaw("INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ($1, 'private', $2, gbrain_fact_fingerprint('Concurrent forget claim'))", [sourceId, wdStub]);
        }
        return origTxWd.call(this, fn) as Promise<T>;
      }) as BrainEngine['transaction'];
      let wdRes: Awaited<ReturnType<typeof tryRedirectPhantom>>;
      try {
        wdRes = await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, () => tryRedirectPhantom(engine, wdPage, sourceId, brainDir, false));
      } finally {
        engine.transaction = origTxWd;
      }
      expect(injectedWd).toBe(true);
      expect(wdRes.outcome).toBe('drift');
      expect(readFileSync(join(brainDir, `${wdCanon}.md`), 'utf-8')).not.toContain('Concurrent forget claim');
      expect((await engine.getPage(wdCanon, { sourceId }))?.compiled_truth).not.toContain('Concurrent forget claim');

      // r4/red-team#3: zero-fact phantom aborts if canonical is deleted concurrently, preserving phantom + inbound links
      const linkStub = `omar${label[0]}`;
      const linkCanon = `people/${linkStub}-example`;
      await engine.putPage(linkCanon, { title: linkCanon, type: 'person' as never, compiled_truth: `# ${linkCanon}\n`, frontmatter: {}, timeline: '' }, { sourceId });
      await engine.putPage(linkStub, { title: linkStub, type: 'person' as never, compiled_truth: `# ${linkStub}\n`, frontmatter: {}, timeline: '' }, { sourceId });
      await engine.putPage('notes/ref-omar', { title: 'ref-omar', type: 'note' as never, compiled_truth: '# ref-omar\n', frontmatter: {}, timeline: '' }, { sourceId });
      const linkStubPage = (await engine.getPage(linkStub, { sourceId }))!;
      const refPage = (await engine.getPage('notes/ref-omar', { sourceId }))!;
      await engine.executeRaw("INSERT INTO links (from_page_id, to_page_id, link_type) VALUES ($1, $2, 'mention')", [refPage.id, linkStubPage.id]);
      let injectedDelCanon = false;
      engine.transaction = (async function <T>(this: BrainEngine, fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
        if (this === engine && !injectedDelCanon && new Error().stack?.includes('commitPhantomRedirectTx')) {
          injectedDelCanon = true;
          await engine.softDeletePage(linkCanon, { sourceId });
        }
        return origTxWd.call(this, fn) as Promise<T>;
      }) as BrainEngine['transaction'];
      let linkRes: Awaited<ReturnType<typeof tryRedirectPhantom>>;
      try {
        linkRes = await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, () => tryRedirectPhantom(engine, linkStubPage, sourceId, brainDir, false));
      } finally {
        engine.transaction = origTxWd;
      }
      expect(injectedDelCanon).toBe(true);
      expect(linkRes.outcome).toBe('drift');
      expect(await engine.getPage(linkStub, { sourceId })).not.toBeNull();
      expect((await engine.executeRaw('SELECT 1 FROM links WHERE from_page_id = $1 AND to_page_id = $2', [refPage.id, linkStubPage.id])).length).toBe(1);
      expect((await engine.executeRaw('SELECT 1 FROM slug_aliases WHERE source_id = $1 AND alias_slug = $2', [sourceId, linkStub])).length).toBe(0);
    }
  }, 120_000);

  test('expireRecordedTombstones holds late-arriving phantom residue on belief-ledger-recorded unmanaged sources', async () => {
    for (const { label, engine } of unmanagedTargets) {
      const sourceId = `brec_${label[0]}_${randomUUID().slice(0, 6)}`;
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [sourceId]);
      // Mark source as belief-ledger-recorded so purgeDeletedPagesCoordinated routes through expireRecordedTombstones
      const incId = randomUUID();
      const pubId = randomUUID();
      await engine.executeRaw(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, slug, subject_kind, subject_key, event_type, origin, trust_tier, visibility, publication_id, ord, state_hash, cause)
          VALUES (decode($1, 'hex'), $2, $3::uuid, 'seed', 'coverage', 'coverage:seed', 'coverage.recorded', 'unmanaged', 'human', 'world', $4::uuid, 1, 'sha-seed', '{}'::jsonb)`,
        [randomUUID().replace(/-/g, ''), sourceId, incId, pubId],
      );

      await engine.putPage('brecph', { title: 'brecph', type: 'person' as never, compiled_truth: '# brecph\n', frontmatter: {}, timeline: '' }, { sourceId });
      const p = (await engine.getPage('brecph', { sourceId }))!;
      await engine.executeRaw("INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, 'brecph', 'people/brecph-example', 'rename')", [sourceId]);
      await engine.softDeletePage('brecph', { sourceId });
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id = $1", [p.id]);

      const origTx = engine.transaction;
      let injected = false;
      engine.transaction = (async function <T>(this: BrainEngine, fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
        if (this === engine && !injected && new Error().stack?.includes('expireRecordedTombstones')) {
          injected = true;
          await engine.executeRaw("INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'race:recorded', '{}'::jsonb)", [p.id]);
        }
        return origTx.call(this, fn) as Promise<T>;
      }) as BrainEngine['transaction'];

      let res: Awaited<ReturnType<typeof purgeDeletedPagesCoordinated>>;
      try {
        res = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true, only: row => row.source_id === sourceId });
      } finally {
        engine.transaction = origTx;
      }
      expect(injected).toBe(true);
      expect(res.failed).toBe(0);
      expect(res.count).toBe(0);
      expect(res.phantom_residue_held).toBeGreaterThanOrEqual(1);
      expect(res.blocked.filter(b => b.source_id === sourceId && b.code === 'phantom_redirect_residue_unreviewed')).toHaveLength(1);
      expect(res.blocked).toContainEqual(expect.objectContaining({ source_id: sourceId, slug: 'brecph', code: 'phantom_redirect_residue_unreviewed' }));
      expect((await engine.executeRaw('SELECT 1 FROM pages WHERE id = $1 AND deleted_at IS NOT NULL', [p.id])).length).toBe(1);
      expect((await engine.executeRaw('SELECT 1 FROM raw_data WHERE page_id = $1', [p.id])).length).toBe(1);
    }
  }, 120_000);

  test('automatic purge holds pre-existing stranded phantom tombstones (incl. concurrent boundary race), distinguishes recoverable vs purged in read-only dry-run, and preserves bare phantoms, user deletes, origin_twin, and manual purge', async () => {
    for (const { label, engine } of unmanagedTargets) {
      const sourceId = `upurge_${label[0]}_${randomUUID().slice(0, 6)}`;
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [sourceId]);

      const seedSoftDeleted = async (slug: string, opts: { aliasTo?: string; originTwin?: boolean }) => {
        await engine.putPage(slug, { title: slug, type: 'person' as never, compiled_truth: `# ${slug}\n`, frontmatter: {}, timeline: '' }, { sourceId });
        const p = (await engine.getPage(slug, { sourceId }))!;
        if (opts.aliasTo) {
          await engine.executeRaw("INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, $2, $3, 'rename')", [sourceId, slug, opts.aliasTo]);
        }
        if (opts.originTwin) {
          await engine.executeRaw("UPDATE pages SET database_only_reason = 'origin_twin' WHERE id = $1", [p.id]);
        }
        return p;
      };

      const stranded = await seedSoftDeleted('stranded', { aliasTo: 'people/stranded-example' });
      await engine.putRawData('stranded', 'enrich:prior', { tier: 'gold' }, { sourceId });
      await engine.addTakesBatch([{ page_id: stranded.id, row_num: 1, claim: 'Stranded take survives automatic purge', kind: 'fact', holder: 'default', weight: 0.9, active: true }]);
      await engine.executeRaw("INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, metadata) VALUES ($1, 'stranded', $2, 'contract.pdf', $3, 'hs', '{}'::jsonb)", [sourceId, stranded.id, `${sourceId}/stranded/contract.pdf`]);

      const raced = await seedSoftDeleted('racedph', { aliasTo: 'people/racedph-example' });
      const bare = await seedSoftDeleted('bareph', { aliasTo: 'people/bareph-example' });
      const userDel = await seedSoftDeleted('userdel', {});
      await engine.putRawData('userdel', 'enrich:userdel', { ok: true }, { sourceId });
      const twin = await seedSoftDeleted('origtwin', { aliasTo: 'people/origtwin-example', originTwin: true });
      await engine.addTag('origtwin', 'imported-tag', { sourceId });

      for (const p of [stranded, raced, bare, userDel, twin]) await engine.softDeletePage(p.slug, { sourceId });
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE source_id = $1 AND deleted_at IS NOT NULL", [sourceId]);

      // Inject unmoved residue onto 'racedph' right when purgeExpired enters its maintenanceTransaction (after candidate selection!)
      const origTx = engine.transaction;
      let injectedPurgeRace = false;
      engine.transaction = (async function <T>(this: BrainEngine, fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
        if (this === engine && !injectedPurgeRace && new Error().stack?.includes('purgeExpired')) {
          injectedPurgeRace = true;
          await engine.executeRaw("INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'race:purge', '{}'::jsonb)", [raced.id]);
        }
        return origTx.call(this, fn) as Promise<T>;
      }) as BrainEngine['transaction'];

      let autoRes: Awaited<ReturnType<typeof purgeDeletedPagesCoordinated>>;
      try {
        autoRes = await purgeDeletedPagesCoordinated(engine, 72, {
          automatic: true,
          allowBulkPurge: true,
          only: p => p.source_id === sourceId,
        });
      } finally {
        engine.transaction = origTx;
      }

      expect(injectedPurgeRace).toBe(true);
      expect(autoRes.failed).toBe(0);
      expect(autoRes.phantom_residue_held).toBeGreaterThanOrEqual(2);
      expect(autoRes.blocked.filter(b => b.source_id === sourceId && b.code === 'phantom_redirect_residue_unreviewed')).toHaveLength(2);
      expect(purgePhaseStatus(autoRes)).toBe('warn');
      expect(purgePhaseNote(autoRes)).toContain('phantom-redirect tombstone(s) with unmoved data held for review');
      expect(autoRes.blocked).toContainEqual(expect.objectContaining({ source_id: sourceId, slug: 'stranded', code: 'phantom_redirect_residue_unreviewed' }));
      expect(autoRes.blocked).toContainEqual(expect.objectContaining({ source_id: sourceId, slug: 'racedph', code: 'phantom_redirect_residue_unreviewed' }));
      expect(autoRes.slugs.sort()).toEqual(['bareph', 'userdel']);

      // Both stranded and racedph tombstones & data survive, and so does the merged origtwin (#13156); bareph/userdel purged!
      expect((await engine.executeRaw('SELECT 1 FROM pages WHERE id = $1 AND deleted_at IS NOT NULL', [twin.id])).length).toBe(1);
      expect(await engine.getTags('origtwin', { sourceId })).toEqual(['imported-tag']);
      expect((await engine.executeRaw('SELECT 1 FROM pages WHERE id = $1 AND deleted_at IS NOT NULL', [stranded.id])).length).toBe(1);
      expect((await engine.executeRaw('SELECT 1 FROM raw_data WHERE page_id = $1', [stranded.id])).length).toBe(1);
      expect((await engine.executeRaw('SELECT 1 FROM takes WHERE page_id = $1', [stranded.id])).length).toBe(1);
      expect((await engine.executeRaw('SELECT 1 FROM files WHERE page_id = $1', [stranded.id])).length).toBe(1);
      expect((await engine.executeRaw('SELECT 1 FROM pages WHERE id = $1 AND deleted_at IS NOT NULL', [raced.id])).length).toBe(1);
      expect((await engine.executeRaw('SELECT 1 FROM raw_data WHERE page_id = $1', [raced.id])).length).toBe(1);

      // p3/red-team#3: unmanaged automatic purge with opts.only still reports held phantom tombstones in blocked and phantom_residue_held!
      const filteredAuto = await purgeDeletedPagesCoordinated(engine, 72, {
        automatic: true,
        allowBulkPurge: true,
        only: () => false,
      });
      expect(filteredAuto.phantom_residue_held).toBeGreaterThanOrEqual(2);
      expect(filteredAuto.blocked).toContainEqual(expect.objectContaining({ source_id: sourceId, slug: 'stranded', code: 'phantom_redirect_residue_unreviewed' }));

      // Read-only detection output distinguishes recoverable tombstones from already-purged records and lists phantom_residue_pages!
      const jsonOut = JSON.parse(await runPagesCli(engine, ['purge-deleted', '--older-than', '72h', '--dry-run', '--json']));
      expect(jsonOut.dry_run).toBe(true);
      expect(jsonOut.phantom_residue_unreviewed).toBeGreaterThanOrEqual(2);
      expect(jsonOut.phantom_residue_pages).toContainEqual({ source_id: sourceId, slug: 'stranded' });
      expect(jsonOut.phantom_residue_pages).toContainEqual({ source_id: sourceId, slug: 'racedph' });
      expect(jsonOut.slugs).toContain('stranded');
      expect(jsonOut.slugs).toContain('racedph');
      expect(jsonOut.slugs).not.toContain('bareph');
      expect(jsonOut.slugs).not.toContain('userdel');

      // p3/red-team#2: D6 manual purgeConsentRequest discloses held phantom tombstones in both what and user_message
      const consentWithPhantom = purgeConsentRequest(2, 72, true, [], false, 0, 0, [], 2);
      expect(consentWithPhantom.what).toContain('2 of them were soft-deleted by a phantom redirect while still holding unmoved data');
      expect(consentWithPhantom.user_message).toContain('2 of them were soft-deleted by a phantom redirect while still holding unmoved data');
      const consentClean = purgeConsentRequest(2, 72, true, [], false, 0, 0, [], 0);
      expect(consentClean.what).not.toContain('phantom redirect');

      const textOut = await runPagesCli(engine, ['purge-deleted', '--older-than', '72h', '--dry-run']);
      expect(textOut).toContain('soft-deleted by a phantom redirect while still holding unmoved data');
      expect(textOut).toContain(`${sourceId}/stranded`);
      expect(textOut).toContain('(phantom-redirect tombstone with unmoved data)');
      expect(textOut).toContain('gbrain restore <slug> --source-id <id> --force');
      expect(textOut).toContain('only come back from a backup');

      // Restoring recovers stranded page + all rows; consented manual purge removes racedph when chosen!
      expect(await engine.restorePage('stranded', { sourceId })).toBe(true);
      expect(await engine.getPage('stranded', { sourceId })).not.toBeNull();
      expect((await engine.executeRaw('SELECT 1 FROM raw_data WHERE page_id = $1', [stranded.id])).length).toBe(1);
      expect((await engine.executeRaw('SELECT 1 FROM takes WHERE page_id = $1', [stranded.id])).length).toBe(1);
      expect((await engine.executeRaw('SELECT 1 FROM files WHERE page_id = $1', [stranded.id])).length).toBe(1);

      const manualRes = await purgeDeletedPagesCoordinated(engine, 72, {
        allowBulkPurge: true,
        only: p => p.source_id === sourceId && p.slug === 'racedph',
      });
      expect(manualRes.slugs).toEqual(['racedph']);
      expect((await engine.executeRaw('SELECT 1 FROM pages WHERE id = $1', [raced.id])).length).toBe(0);

      const manualTwin = await purgeDeletedPagesCoordinated(engine, 72, {
        allowBulkPurge: true,
        only: p => p.source_id === sourceId && p.slug === 'origtwin',
      });
      expect(manualTwin.slugs).toEqual(['origtwin']);
      expect((await engine.executeRaw('SELECT 1 FROM pages WHERE id = $1', [twin.id])).length).toBe(0);
    }
  }, 180_000);

  test('blocks links.origin_page_id, unmapped active facts, expired ontology stints, owner_only_marks, and derivation_inputs (live + tombstone purge)', async () => {
    for (const { label, engine } of unmanagedTargets) {
      const sourceId = `rt4-${label}-${randomUUID().slice(0, 6)}`;
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $2, $3::jsonb)', [sourceId, sourceId, '{}']);
      const brainDir = join(root, `rt4-${sourceId}`);
      mkdirSync(join(brainDir, 'people'), { recursive: true });

      const seedPair = async (stub: string, canonical: string, stubFence = '') => {
        await engine.putPage(canonical, {
          title: canonical, type: 'person' as never, compiled_truth: `# ${canonical}\n`, frontmatter: {}, timeline: '',
        }, { sourceId });
        writeFileSync(join(brainDir, `${canonical}.md`), `---\ntype: person\ntitle: ${canonical}\n---\n\n# ${canonical}\n`);
        const body = stubFence ? `# ${stub}\n\n${stubFence}\n` : `# ${stub}\n`;
        await engine.putPage(stub, {
          title: stub, type: 'person' as never, compiled_truth: body, frontmatter: {}, timeline: '',
        }, { sourceId });
        writeFileSync(join(brainDir, `${stub}.md`), `---\ntype: person\ntitle: ${stub}\n---\n\n${body}`);
        return {
          stubPage: (await engine.getPage(stub, { sourceId }))!,
          canonicalPage: (await engine.getPage(canonical, { sourceId }))!,
        };
      };

      // 1. links.origin_page_id: prevents provenance nulling and 23505 purge crash against existing manual edge
      const { stubPage: helen } = await seedPair('helen', 'people/helen-example');
      await engine.putPage('people/end-a', { title: 'End A', type: 'person' as never, compiled_truth: '# End A\n', frontmatter: {}, timeline: '' }, { sourceId });
      await engine.putPage('people/end-b', { title: 'End B', type: 'person' as never, compiled_truth: '# End B\n', frontmatter: {}, timeline: '' }, { sourceId });
      const endA = (await engine.getPage('people/end-a', { sourceId }))!;
      const endB = (await engine.getPage('people/end-b', { sourceId }))!;
      await engine.executeRaw(
        "INSERT INTO links (from_page_id, to_page_id, link_type, link_source, origin_page_id) VALUES ($1, $2, 'related', 'manual', NULL), ($1, $2, 'related', 'manual', $3)",
        [endA.id, endB.id, helen.id],
      );
      expect(await phantomHasResidue(engine, helen)).toBe(true);
      await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, async () => {
        expect((await tryRedirectPhantom(engine, helen, sourceId, brainDir, false)).outcome).toBe('not_phantom');
      });

      // Tombstone carrying links.origin_page_id is held out of automatic retention purge (no 23505 crash)
      const { stubPage: helenTomb } = await seedPair('helentomb', 'people/helentomb-example');
      await engine.executeRaw(
        "INSERT INTO links (from_page_id, to_page_id, link_type, link_source, origin_page_id) VALUES ($1, $2, 'knows', 'manual', NULL), ($1, $2, 'knows', 'manual', $3)",
        [endA.id, endB.id, helenTomb.id],
      );
      await engine.executeRaw("INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, 'helentomb', 'people/helentomb-example', 'rename')", [sourceId]);
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [helenTomb.id]);
      expect(await isPhantomResidueTombstone(engine, helenTomb.id)).toBe(true);
      const helenPurge = await purgeDeletedPagesCoordinated(engine, 72, {
        automatic: true,
        allowBulkPurge: true,
        only: p => p.source_id === sourceId && p.slug === 'helentomb',
      });
      expect(helenPurge.failed).toBe(0);
      expect(helenPurge.slugs).toEqual([]);
      expect(helenPurge.blocked).toContainEqual(expect.objectContaining({ source_id: sourceId, slug: 'helentomb', code: 'phantom_redirect_residue_unreviewed' }));

      // 2a. Active DB fact with row_num absent from compiled_truth fence must NOT be silently expired
      const { stubPage: frank } = await seedPair('frank', 'people/frank-example');
      await engine.executeRaw(
        "INSERT INTO facts (source_id, entity_slug, source_markdown_slug, row_num, fact, source) VALUES ($1, 'frank', 'frank', 7, 'Unfenced active fact on frank', 'manual')",
        [sourceId],
      );
      expect(await phantomHasResidue(engine, frank)).toBe(true);
      await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, async () => {
        expect((await tryRedirectPhantom(engine, frank, sourceId, brainDir, false)).outcome).toBe('not_phantom');
      });
      const [frankFact] = await engine.executeRaw<{ expired_at: unknown; row_num: number | null }>(
        "SELECT expired_at, row_num FROM facts WHERE source_id = $1 AND source_markdown_slug = 'frank'",
        [sourceId],
      );
      expect(frankFact?.expired_at).toBeNull();
      expect(Number(frankFact?.row_num)).toBe(7);

      // 2b. Expired ontology stint colliding with canonical must NOT crash with 23505 on idx_facts_ontology_stint_dedup
      const { stubPage: grace } = await seedPair('grace', 'people/grace-example');
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, source_markdown_slug, dimension, value, value_hash, valid_from, expired_at, fact, source)
         VALUES ($1, 'people/grace-example', 'people/grace-example', 'role', 'CEO', 'vh1', '2025-01-01T00:00:00Z'::timestamptz, now(), 'Grace was CEO', 'manual'),
                ($1, 'grace', 'grace', 'role', 'CEO', 'vh1', '2025-01-01T00:00:00Z'::timestamptz, now(), 'Grace was CEO', 'manual')`,
        [sourceId],
      );
      expect(await phantomHasResidue(engine, grace)).toBe(true);
      await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, async () => {
        expect((await tryRedirectPhantom(engine, grace, sourceId, brainDir, false)).outcome).toBe('not_phantom');
      });

      // 3a. owner_only_marks on phantom stub prevents leaking private fenced facts into unrestricted canonical page
      const secretFence = '## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n| 1 | Private medical fact on carol | fact | 1.0 | private | high | 2026-01-01 |  | imessage |  |\n<!--- gbrain:facts:end -->';
      const { stubPage: carolMark, canonicalPage: carolMarkCanon } = await seedPair('carolmark', 'people/carolmark-example', secretFence);
      await engine.executeRaw("INSERT INTO owner_only_marks (row_table, row_id) VALUES ('pages', $1)", [String(carolMark.id)]);
      expect(await phantomHasResidue(engine, carolMark)).toBe(true);
      await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, async () => {
        expect((await tryRedirectPhantom(engine, carolMark, sourceId, brainDir, false)).outcome).toBe('not_phantom');
      });
      expect((await engine.getPage(carolMarkCanon.slug, { sourceId }))!.compiled_truth).not.toContain('Private medical fact');

      // 3b. derivation_inputs linking phantom stub to an owner-only source prevents privacy escape into unrestricted canonical
      const { stubPage: carolDeriv, canonicalPage: carolDerivCanon } = await seedPair('carolderiv', 'people/carolderiv-example', secretFence);
      const privSrc = `priv-${label}-${randomUUID().slice(0, 6)}`;
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $2, $3::jsonb)', [privSrc, privSrc, JSON.stringify({ owner_only: true })]);
      await engine.putPage('messages/thread-1', { title: 'Thread 1', type: 'note' as never, compiled_truth: '# Thread 1\n', frontmatter: {}, timeline: '' }, { sourceId: privSrc });
      const privPage = (await engine.getPage('messages/thread-1', { sourceId: privSrc }))!;
      await engine.executeRaw(
        "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('pages', $1, 'pages', $2, $3)",
        [String(carolDeriv.id), String(privPage.id), sourceId],
      );
      expect(await phantomHasResidue(engine, carolDeriv)).toBe(true);
      await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, async () => {
        expect((await tryRedirectPhantom(engine, carolDeriv, sourceId, brainDir, false)).outcome).toBe('not_phantom');
      });
      expect((await engine.getPage(carolDerivCanon.slug, { sourceId }))!.compiled_truth).not.toContain('Private medical fact');
    }
  }, 180_000);

  test('r4/p5 security regressions: access_rules, page_readers, access_pending_coverage, facts-level owner_only/derivation_inputs, needs_rederive, and cross-source open_loops (live + tombstone purge)', async () => {
    for (const { label, engine } of unmanagedTargets) {
      const sourceId = `p5sec-${label}-${randomUUID().slice(0, 6)}`;
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $2, $3::jsonb)', [sourceId, sourceId, '{}']);
      const brainDir = join(root, `p5sec-${sourceId}`);
      mkdirSync(join(brainDir, 'people'), { recursive: true });

      const secretFence = '## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n| 1 | Restricted claim should never leak | fact | 1.0 | private | high | 2026-01-01 |  | manual |  |\n<!--- gbrain:facts:end -->';
      const seedPair = async (stub: string, canonical: string, stubFence = secretFence) => {
        await engine.putPage(canonical, {
          title: canonical, type: 'person' as never, compiled_truth: `# ${canonical}\n`, frontmatter: {}, timeline: '',
        }, { sourceId });
        writeFileSync(join(brainDir, `${canonical}.md`), `---\ntype: person\ntitle: ${canonical}\n---\n\n# ${canonical}\n`);
        const body = stubFence ? `# ${stub}\n\n${stubFence}\n` : `# ${stub}\n`;
        await engine.putPage(stub, {
          title: stub, type: 'person' as never, compiled_truth: body, frontmatter: {}, timeline: '',
        }, { sourceId });
        writeFileSync(join(brainDir, `${stub}.md`), `---\ntype: person\ntitle: ${stub}\n---\n\n${body}`);
        return {
          stubPage: (await engine.getPage(stub, { sourceId }))!,
          canonicalPage: (await engine.getPage(canonical, { sourceId }))!,
        };
      };

      const softDeleteAsExpiredPhantom = async (stubId: number, stubSlug: string, canonicalSlug: string) => {
        await engine.executeRaw(
          "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, $2, $3, 'rename') ON CONFLICT DO NOTHING",
          [sourceId, stubSlug, canonicalSlug],
        );
        await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [stubId]);
      };

      // 1a. access_rules page rule (--slug acrule) + folder_rule_ids must block redirect and hold tombstones
      await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT DO NOTHING', [sourceId]);
      await engine.executeRaw(
        "INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'owner-only-stub', 'acrule', ARRAY['member:owner'], 1)",
        [sourceId],
      );
      const { stubPage: acRule, canonicalPage: acRuleCanon } = await seedPair('acrule', 'people/acrule-example');
      expect(await phantomHasResidue(engine, acRule)).toBe(true);
      await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, async () => {
        expect((await tryRedirectPhantom(engine, acRule, sourceId, brainDir, false)).outcome).toBe('not_phantom');
      });
      expect((await engine.getPage(acRuleCanon.slug, { sourceId }))!.compiled_truth).not.toContain('Restricted claim');
      await softDeleteAsExpiredPhantom(acRule.id, 'acrule', acRuleCanon.slug);
      expect(await isPhantomResidueTombstone(engine, acRule.id)).toBe(true);

      // 1b. Direct access_rules match even if folder_rule_ids was not stamped on an existing row
      const { stubPage: acRuleUnstamped, canonicalPage: acRuleUnstampedCanon } = await seedPair('acunstamped', 'people/acunstamped-example');
      await engine.executeRaw(
        "INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'late-rule', 'acunstamped', ARRAY['member:owner'], 2)",
        [sourceId],
      );
      expect(await phantomHasResidue(engine, acRuleUnstamped)).toBe(true);
      await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, async () => {
        expect((await tryRedirectPhantom(engine, acRuleUnstamped, sourceId, brainDir, false)).outcome).toBe('not_phantom');
      });
      expect((await engine.getPage(acRuleUnstampedCanon.slug, { sourceId }))!.compiled_truth).not.toContain('Restricted claim');

      // 1c. access_pending_coverage matching root stub slug must block redirect and hold tombstones
      const { stubPage: acPend, canonicalPage: acPendCanon } = await seedPair('acpend', 'people/acpend-example');
      await engine.executeRaw(
        "INSERT INTO access_pending_coverage (source_id, prefix, reason, revision) VALUES ($1, 'acpend', 'pending', 1)",
        [sourceId],
      );
      expect(await phantomHasResidue(engine, acPend)).toBe(true);
      await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, async () => {
        expect((await tryRedirectPhantom(engine, acPend, sourceId, brainDir, false)).outcome).toBe('not_phantom');
      });
      expect((await engine.getPage(acPendCanon.slug, { sourceId }))!.compiled_truth).not.toContain('Restricted claim');
      await softDeleteAsExpiredPhantom(acPend.id, 'acpend', acPendCanon.slug);
      expect(await isPhantomResidueTombstone(engine, acPend.id)).toBe(true);

      // 1d. pages.page_readers restriction must block direct SQL check and tombstone purge
      const { stubPage: acReaders, canonicalPage: acReadersCanon } = await seedPair('acreaders', 'people/acreaders-example');
      await engine.executeRaw(`UPDATE pages SET frontmatter = jsonb_set(COALESCE(frontmatter, '{}'::jsonb), '{readable_by}', '["member:owner"]'::jsonb) WHERE id = $1`, [acReaders.id]);
      expect(await phantomHasUnmovedRows(engine, acReaders.id, sourceId, 'acreaders', [1])).toBe(true);
      await softDeleteAsExpiredPhantom(acReaders.id, 'acreaders', acReadersCanon.slug);
      expect(await isPhantomResidueTombstone(engine, acReaders.id)).toBe(true);

      // 2a. facts-level owner_only_marks ('facts', fact.id) must block redirect and hold tombstones
      const { stubPage: ooFactStub, canonicalPage: ooFactCanon } = await seedPair('oofact', 'people/oofact-example');
      const [ooFactRow] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, source_markdown_slug, row_num, fact, kind, visibility, source)
         VALUES ($1, 'oofact', 'oofact', 1, 'Restricted claim should never leak', 'fact', 'private', 'manual') RETURNING id`,
        [sourceId],
      );
      await engine.executeRaw("INSERT INTO owner_only_marks (row_table, row_id) VALUES ('facts', $1)", [String(ooFactRow!.id)]);
      expect(await phantomHasResidue(engine, ooFactStub)).toBe(true);
      await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, async () => {
        expect((await tryRedirectPhantom(engine, ooFactStub, sourceId, brainDir, false)).outcome).toBe('not_phantom');
      });
      expect((await engine.getPage(ooFactCanon.slug, { sourceId }))!.compiled_truth).not.toContain('Restricted claim');
      await softDeleteAsExpiredPhantom(ooFactStub.id, 'oofact', ooFactCanon.slug);
      expect(await isPhantomResidueTombstone(engine, ooFactStub.id)).toBe(true);

      // 2b. facts-level derivation_inputs pointing to an external page must block redirect and hold tombstones
      const { stubPage: derivFactStub, canonicalPage: derivFactCanon } = await seedPair('derivfact', 'people/derivfact-example');
      const [derivFactRow] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, source_markdown_slug, row_num, fact, kind, visibility, source)
         VALUES ($1, 'derivfact', 'derivfact', 1, 'Restricted claim should never leak', 'fact', 'private', 'manual') RETURNING id`,
        [sourceId],
      );
      await engine.putPage('notes/origin-secret', { title: 'Origin Secret', type: 'note' as never, compiled_truth: '# Origin Secret\n', frontmatter: {}, timeline: '' }, { sourceId });
      const originSecret = (await engine.getPage('notes/origin-secret', { sourceId }))!;
      await engine.executeRaw(
        "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('facts', $1, 'pages', $2, $3)",
        [String(derivFactRow!.id), String(originSecret.id), sourceId],
      );
      expect(await phantomHasResidue(engine, derivFactStub)).toBe(true);
      await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, async () => {
        expect((await tryRedirectPhantom(engine, derivFactStub, sourceId, brainDir, false)).outcome).toBe('not_phantom');
      });
      expect((await engine.getPage(derivFactCanon.slug, { sourceId }))!.compiled_truth).not.toContain('Restricted claim');
      await softDeleteAsExpiredPhantom(derivFactStub.id, 'derivfact', derivFactCanon.slug);
      expect(await isPhantomResidueTombstone(engine, derivFactStub.id)).toBe(true);

      // 2c. needs_rederive on pages OR facts must block redirect and hold tombstones
      const { stubPage: nrPageStub, canonicalPage: nrPageCanon } = await seedPair('nrpage', 'people/nrpage-example');
      await engine.executeRaw(
        "INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, $2, 'fact_purged')",
        [String(nrPageStub.id), sourceId],
      );
      expect(await phantomHasResidue(engine, nrPageStub)).toBe(true);
      await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, async () => {
        expect((await tryRedirectPhantom(engine, nrPageStub, sourceId, brainDir, false)).outcome).toBe('not_phantom');
      });
      expect((await engine.getPage(nrPageCanon.slug, { sourceId }))!.compiled_truth).not.toContain('Restricted claim');
      await softDeleteAsExpiredPhantom(nrPageStub.id, 'nrpage', nrPageCanon.slug);
      expect(await isPhantomResidueTombstone(engine, nrPageStub.id)).toBe(true);

      const { stubPage: nrFactStub, canonicalPage: nrFactCanon } = await seedPair('nrfact', 'people/nrfact-example');
      const [nrFactRow] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, source_markdown_slug, row_num, fact, kind, visibility, source)
         VALUES ($1, 'nrfact', 'nrfact', 1, 'Restricted claim should never leak', 'fact', 'private', 'manual') RETURNING id`,
        [sourceId],
      );
      await engine.executeRaw(
        "INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('facts', $1, $2, 'fact_purged')",
        [String(nrFactRow!.id), sourceId],
      );
      expect(await phantomHasResidue(engine, nrFactStub)).toBe(true);
      await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, async () => {
        expect((await tryRedirectPhantom(engine, nrFactStub, sourceId, brainDir, false)).outcome).toBe('not_phantom');
      });
      expect((await engine.getPage(nrFactCanon.slug, { sourceId }))!.compiled_truth).not.toContain('Restricted claim');
      await softDeleteAsExpiredPhantom(nrFactStub.id, 'nrfact', nrFactCanon.slug);
      expect(await isPhantomResidueTombstone(engine, nrFactStub.id)).toBe(true);

      // 2d. Negative control: normal self-derived fence fact (extract-facts.ts:263 shape) on an unrestricted bare stub MUST still redirect
      const openFence = '## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n| 1 | Open harmless fact | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |\n<!--- gbrain:facts:end -->';
      const { stubPage: selfDerivStub } = await seedPair('selfderiv', 'people/selfderiv-example', openFence);
      const [selfFactRow] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, source_markdown_slug, row_num, fact, kind, visibility, source)
         VALUES ($1, 'selfderiv', 'selfderiv', 1, 'Open harmless fact', 'fact', 'world', 'manual') RETURNING id`,
        [sourceId],
      );
      await engine.executeRaw(
        "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('facts', $1, 'pages', $2, $3)",
        [String(selfFactRow!.id), String(selfDerivStub.id), sourceId],
      );
      expect(await phantomHasResidue(engine, selfDerivStub)).toBe(false);
      await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, async () => {
        expect((await tryRedirectPhantom(engine, selfDerivStub, sourceId, brainDir, false)).outcome).toBe('redirected');
      });

      // 3. Cross-source open_loops via counterparty_source_id must block redirect and hold tombstones
      const gmailSrc = `gmail-${label}-${randomUUID().slice(0, 6)}`;
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $2, $3::jsonb)', [gmailSrc, gmailSrc, '{}']);
      const { stubPage: evaStub, canonicalPage: evaCanon } = await seedPair('eva', 'people/eva-example', '');
      await engine.executeRaw(
        `INSERT INTO open_loops (source_id, dedup_key, loop_type, page_slug, counterparty_source_id, counterparty_slug, summary, detector)
         VALUES ($1, $2, 'commitment_owed_by_me', 'emails/thread-99', $3, 'eva', 'Follow up with Eva', 'manual')`,
        [gmailSrc, `xsrc-eva-${label}`, sourceId],
      );
      expect(await phantomHasResidue(engine, evaStub)).toBe(true);
      await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, async () => {
        expect((await tryRedirectPhantom(engine, evaStub, sourceId, brainDir, false)).outcome).toBe('not_phantom');
      });
      await softDeleteAsExpiredPhantom(evaStub.id, 'eva', evaCanon.slug);
      expect(await isPhantomResidueTombstone(engine, evaStub.id)).toBe(true);

      // Verify automatic retention purge holds ALL protected tombstones above while purging none of them
      const autoPurge = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
      const heldSlugs = new Set(autoPurge.blocked.filter(b => b.source_id === sourceId).map(b => b.slug));
      for (const expectedHeld of ['acrule', 'acpend', 'acreaders', 'oofact', 'derivfact', 'nrpage', 'nrfact', 'eva']) {
        expect(heldSlugs.has(expectedHeld)).toBe(true);
      }
      expect(autoPurge.slugs.filter(s => ['acrule', 'acpend', 'acreaders', 'oofact', 'derivfact', 'nrpage', 'nrfact', 'eva'].includes(s))).toEqual([]);
    }
  }, 180_000);

  const fenceBlock = (c: string) => `## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n| 1 | ${c} | fact | 0.9 | private | high | 2026-01-01 |  | manual |  |\n<!--- gbrain:facts:end -->\n`;

  test('R196 blocker 1: clean redirect repoints moved fact derivation_inputs so 72h automatic purge preserves canonical facts, and holds pre-existing un-repointed tombstones', async () => {
    for (const { label, engine } of unmanagedTargets) {
      const sourceId = `r196b1-${label}-${randomUUID().slice(0, 6)}`;
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $2, $3::jsonb)', [sourceId, sourceId, '{}']);
      const brainDir = join(root, `r196b1-${sourceId}`);
      const canonicalSlug = 'people/repoint-example';
      const phantomSlug = 'repoint';
      const claim = 'Founded Widget Labs in Lisbon';
      const canonContent = '---\ntype: person\ntitle: Repoint Example\n---\n\n# Repoint Example\n';
      const phantomBody = '# repoint\n\n' + fenceBlock(claim);
      const phantomContent = '---\ntype: person\ntitle: repoint\n---\n\n' + phantomBody;
      mkdirSync(join(brainDir, 'people'), { recursive: true });
      writeFileSync(join(brainDir, 'people/repoint-example.md'), canonContent);
      writeFileSync(join(brainDir, 'repoint.md'), phantomContent);
      await engine.putPage(canonicalSlug, {
        title: 'Repoint Example', type: 'person' as never, compiled_truth: '# Repoint Example\n', frontmatter: { type: 'person', title: 'Repoint Example' }, timeline: '', source_path: 'people/repoint-example.md',
      }, { sourceId });
      await engine.putPage(phantomSlug, {
        title: 'repoint', type: 'person' as never, compiled_truth: phantomBody, frontmatter: { type: 'person', title: 'repoint' }, timeline: '', source_path: 'repoint.md',
      }, { sourceId });
      const canonPage = (await engine.getPage(canonicalSlug, { sourceId }))!;
      const phantomPage = (await engine.getPage(phantomSlug, { sourceId }))!;
      const [insertedFact] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, source_markdown_slug, row_num, confidence, visibility, source)
         VALUES ($1, $2, $3, $2, 1, 0.9, 'private', 'manual') RETURNING id`,
        [sourceId, phantomSlug, claim],
      );
      await engine.executeRaw(
        `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
         VALUES ('facts', $1::text, 'pages', $2::text, $3)`,
        [insertedFact.id, phantomPage.id, sourceId],
      );

      // 1a. Live redirect succeeds and atomically repoints derivation_inputs from phantom.id -> canonical.id
      const res = await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, () => tryRedirectPhantom(engine, phantomPage, sourceId, brainDir, false));
      expect(res.outcome).toBe('redirected');
      expect((await engine.executeRaw(
        `SELECT 1 FROM derivation_inputs WHERE derived_table = 'facts' AND derived_id = $1::text AND input_table = 'pages' AND input_id = $2::text`,
        [insertedFact.id, phantomPage.id],
      )).length).toBe(0);
      expect((await engine.executeRaw(
        `SELECT 1 FROM derivation_inputs WHERE derived_table = 'facts' AND derived_id = $1::text AND input_table = 'pages' AND input_id = $2::text`,
        [insertedFact.id, canonPage.id],
      )).length).toBe(1);

      // 1b. Automatic retention purge past 72h purges the bare phantom WITHOUT scrubbing or expiring the moved canonical fact
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [phantomPage.id]);
      const purged = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
      expect(purged.slugs).toContain(phantomSlug);
      const [factAfter] = await engine.executeRaw<{ source_markdown_slug: string; expired_at: string | null }>(
        'SELECT source_markdown_slug, expired_at FROM facts WHERE id = $1',
        [insertedFact.id],
      );
      expect(factAfter.source_markdown_slug).toBe(canonicalSlug);
      expect(factAfter.expired_at).toBeNull();
      const canonAfter = (await engine.getPage(canonicalSlug, { sourceId }))!;
      expect(canonAfter.compiled_truth).toContain(claim);
      expect(readFileSync(join(brainDir, 'people/repoint-example.md'), 'utf-8')).toContain(claim);
      expect((await engine.executeRaw("SELECT 1 FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)", [sourceId, claim])).length).toBe(0);

      // 1c. Blocker C (manual --yes directly on pre-existing legacy redirected phantom, WITHOUT deleting derivation_inputs first):
      //     must repoint moved-fact edge to canonical BEFORE derived walk so --yes purges ONLY phantom and preserves canonical DB + file + empty fact_purges!
      const legacyCanonSlug = 'people/legacydir-example';
      const legacyStubSlug = 'legacydir';
      const legacyClaim = 'Pre-existing redirected claim preserved across manual purge';
      const legacyCanonBody = '# Legacy Dir Example\n\n' + fenceBlock(legacyClaim);
      await engine.putPage(legacyCanonSlug, {
        title: 'Legacy Dir Example', type: 'person' as never, compiled_truth: legacyCanonBody, frontmatter: {}, timeline: '',
      }, { sourceId });
      writeFileSync(join(brainDir, 'people/legacydir-example.md'), '---\ntype: person\ntitle: Legacy Dir Example\n---\n\n' + legacyCanonBody);
      await engine.putPage(legacyStubSlug, {
        title: 'legacydir', type: 'person' as never, compiled_truth: '# legacydir\n', frontmatter: {}, timeline: '',
      }, { sourceId });
      const legacyCanon = (await engine.getPage(legacyCanonSlug, { sourceId }))!;
      const legacyStub = (await engine.getPage(legacyStubSlug, { sourceId }))!;
      const [legacyFact] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, source_markdown_slug, row_num, confidence, visibility, source)
         VALUES ($1, $2, $3, $2, 1, 0.9, 'private', 'manual') RETURNING id`,
        [sourceId, legacyCanonSlug, legacyClaim],
      );
      await engine.executeRaw(
        `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
         VALUES ('facts', $1::text, 'pages', $2::text, $3)`,
        [legacyFact.id, legacyStub.id, sourceId],
      );
      await engine.executeRaw(
        "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, $2, $3, 'rename')",
        [sourceId, legacyStubSlug, legacyCanonSlug],
      );
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [legacyStub.id]);

      // Direct consented manual purge (--yes, automatic: false) with the stale edge STILL in place!
      const legacyManualPurge = await purgeDeletedPagesCoordinated(engine, 72, { automatic: false, allowBulkPurge: true, only: p => p.source_id === sourceId && p.slug === legacyStubSlug });
      expect(legacyManualPurge.slugs).toContain(legacyStubSlug);
      const [legacyFactAfter] = await engine.executeRaw<{ row_num: number | null; expired_at: string | null }>('SELECT row_num, expired_at FROM facts WHERE id = $1', [legacyFact.id]);
      expect(legacyFactAfter.expired_at).toBeNull();
      expect(legacyFactAfter.row_num).toBe(1);
      expect((await engine.getPage(legacyCanonSlug, { sourceId }))!.compiled_truth).toContain(legacyClaim);
      expect(readFileSync(join(brainDir, 'people/legacydir-example.md'), 'utf-8')).toContain(legacyClaim);
      expect((await engine.executeRaw('SELECT 1 FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)', [sourceId, legacyClaim])).length).toBe(0);
      expect((await engine.executeRaw(
        `SELECT 1 FROM derivation_inputs WHERE derived_table = 'facts' AND derived_id = $1::text AND input_table = 'pages' AND input_id = $2::text`,
        [legacyFact.id, legacyCanon.id],
      )).length).toBe(1);

      // 1d. Blocker C (automatic purge on a clean pre-existing legacy redirected phantom):
      //     repoints moved-fact edge to live canonical so clean older phantoms expire cleanly without scrubbing canonical or sticking held forever!
      const legacyAutoCanonSlug = 'people/legauto-example';
      const legacyAutoStubSlug = 'legauto';
      const legacyAutoClaim = 'Clean legacy phantom claim survives automatic purge';
      const legacyAutoBody = '# Legauto Example\n\n' + fenceBlock(legacyAutoClaim);
      await engine.putPage(legacyAutoCanonSlug, {
        title: 'Legauto Example', type: 'person' as never, compiled_truth: legacyAutoBody, frontmatter: {}, timeline: '',
      }, { sourceId });
      writeFileSync(join(brainDir, 'people/legauto-example.md'), '---\ntype: person\ntitle: Legauto Example\n---\n\n' + legacyAutoBody);
      await engine.putPage(legacyAutoStubSlug, {
        title: 'legauto', type: 'person' as never, compiled_truth: '# legauto\n', frontmatter: {}, timeline: '',
      }, { sourceId });
      const legacyAutoCanon = (await engine.getPage(legacyAutoCanonSlug, { sourceId }))!;
      const legacyAutoStub = (await engine.getPage(legacyAutoStubSlug, { sourceId }))!;
      const [legacyAutoFact] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, source_markdown_slug, row_num, confidence, visibility, source)
         VALUES ($1, $2, $3, $2, 1, 0.9, 'private', 'manual') RETURNING id`,
        [sourceId, legacyAutoCanonSlug, legacyAutoClaim],
      );
      await engine.executeRaw(
        `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
         VALUES ('facts', $1::text, 'pages', $2::text, $3)`,
        [legacyAutoFact.id, legacyAutoStub.id, sourceId],
      );
      await engine.executeRaw(
        "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, $2, $3, 'rename')",
        [sourceId, legacyAutoStubSlug, legacyAutoCanonSlug],
      );
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [legacyAutoStub.id]);

      const legacyAutoPurge = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
      expect(legacyAutoPurge.slugs).toContain(legacyAutoStubSlug);
      const [legacyAutoFactAfter] = await engine.executeRaw<{ row_num: number | null; expired_at: string | null }>('SELECT row_num, expired_at FROM facts WHERE id = $1', [legacyAutoFact.id]);
      expect(legacyAutoFactAfter.expired_at).toBeNull();
      expect(legacyAutoFactAfter.row_num).toBe(1);
      expect((await engine.getPage(legacyAutoCanonSlug, { sourceId }))!.compiled_truth).toContain(legacyAutoClaim);
      expect(readFileSync(join(brainDir, 'people/legauto-example.md'), 'utf-8')).toContain(legacyAutoClaim);
      expect((await engine.executeRaw('SELECT 1 FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)', [sourceId, legacyAutoClaim])).length).toBe(0);
      expect((await engine.executeRaw(
        `SELECT 1 FROM derivation_inputs WHERE derived_table = 'facts' AND derived_id = $1::text AND input_table = 'pages' AND input_id = $2::text`,
        [legacyAutoFact.id, legacyAutoCanon.id],
      )).length).toBe(1);

      // 1e. Blocker C (unrepointable cross-page derivation edge where canonical cannot be identified or fact lives on a third live page):
      //     stays HELD on automatic purge AND explicitly names the affected live page in hold reason, --dry-run preview, AND consent text!
      const thirdCanonSlug = 'people/thirdparty-example';
      const unrepStubSlug = 'unrepstub';
      const thirdClaim = 'Derived fact on third-party live page must be disclosed';
      await engine.putPage(thirdCanonSlug, {
        title: 'Thirdparty Example', type: 'person' as never, compiled_truth: '# Thirdparty Example\n\n' + fenceBlock(thirdClaim), frontmatter: {}, timeline: '',
      }, { sourceId });
      await engine.putPage(unrepStubSlug, {
        title: 'unrepstub', type: 'person' as never, compiled_truth: '# unrepstub\n', frontmatter: {}, timeline: '',
      }, { sourceId });
      const unrepStub = (await engine.getPage(unrepStubSlug, { sourceId }))!;
      const [thirdFact] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, source_markdown_slug, row_num, confidence, visibility, source)
         VALUES ($1, $2, $3, $2, 1, 0.9, 'private', 'manual') RETURNING id`,
        [sourceId, thirdCanonSlug, thirdClaim],
      );
      await engine.executeRaw(
        `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
         VALUES ('facts', $1::text, 'pages', $2::text, $3)`,
        [thirdFact.id, unrepStub.id, sourceId],
      );
      // Alias points to a different/missing canonical so unrepStub -> thirdCanonSlug cannot be auto-repointed
      await engine.executeRaw(
        "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, $2, 'people/missing-canon-example', 'rename')",
        [sourceId, unrepStubSlug],
      );
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [unrepStub.id]);

      const unrepAutoPurge = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
      expect(unrepAutoPurge.slugs).not.toContain(unrepStubSlug);
      const unrepBlocked = unrepAutoPurge.blocked.find(b => b.slug === unrepStubSlug && b.code === 'phantom_redirect_residue_unreviewed');
      expect(unrepBlocked).toBeDefined();
      expect(unrepBlocked!.reason).toContain(thirdCanonSlug);
      const unrepPreview = await selectPurgeCandidates(engine, 72);
      expect(unrepPreview.phantom_derived_live_targets).toContain(thirdCanonSlug);
      const unrepConsent = purgeConsentRequest(
        unrepPreview.count, 72, false, [], false, 0, unrepPreview.sync_unreviewed, [],
        unrepPreview.phantom_residue_unreviewed ?? 0, unrepPreview.phantom_derived_live_targets ?? [],
      );
      expect(unrepConsent.what).toContain(thirdCanonSlug);
      expect(unrepConsent.risk).toContain(thirdCanonSlug);
      expect(unrepConsent.user_message).toContain(thirdCanonSlug);
      // Clean up unrepStub fixture so subsequent tests start cleanly
      await engine.executeRaw('DELETE FROM derivation_inputs WHERE derived_id = $1::text', [thirdFact.id]);
      await purgeDeletedPagesCoordinated(engine, 72, { automatic: false, allowBulkPurge: true, only: p => p.source_id === sourceId });
    }
  }, 180_000);

  test('R196 D1: legacy redirect with non-rename slug_aliases.notes repoints moved facts and holds unmoved residue across canonical purge', async () => {
    for (const { label, engine } of unmanagedTargets) {
      const sourceId = `r196d1-${label}-${randomUUID().slice(0, 6)}`;
      const brainDir = join(root, sourceId);
      mkdirSync(join(brainDir, 'people'), { recursive: true });
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $2, $3::jsonb)', [sourceId, sourceId, JSON.stringify({ path: brainDir })]);

      // (i) legacy moved-fact derivation_inputs over frontmatter_slug_line alias -> automatic purge repoints & keeps canonical fact intact!
      const d1CanonSlug = 'people/d1alias-example';
      const d1StubSlug = 'd1alias';
      const d1Claim = 'Legacy non-rename alias claim survives automatic purge';
      const d1Body = '# D1alias Example\n\n' + fenceBlock(d1Claim);
      await engine.putPage(d1CanonSlug, {
        title: 'D1alias Example', type: 'person' as never, compiled_truth: d1Body, frontmatter: {}, timeline: '',
      }, { sourceId });
      writeFileSync(join(brainDir, 'people/d1alias-example.md'), '---\ntype: person\ntitle: D1alias Example\n---\n\n' + d1Body);
      await engine.putPage(d1StubSlug, {
        title: 'd1alias', type: 'person' as never, compiled_truth: '# d1alias\n', frontmatter: {}, timeline: '',
      }, { sourceId });
      const d1Canon = (await engine.getPage(d1CanonSlug, { sourceId }))!;
      const d1Stub = (await engine.getPage(d1StubSlug, { sourceId }))!;
      const [d1Fact] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, source_markdown_slug, row_num, confidence, visibility, source)
         VALUES ($1, $2, $3, $2, 1, 0.9, 'private', 'manual') RETURNING id`,
        [sourceId, d1CanonSlug, d1Claim],
      );
      await engine.executeRaw(
        `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
         VALUES ('facts', $1::text, 'pages', $2::text, $3)`,
        [d1Fact.id, d1Stub.id, sourceId],
      );
      await engine.executeRaw(
        "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes, created_at) VALUES ($1, $2, 'ideas/prior-d1alias', 'frontmatter_slug_line', now() - interval '10 days')",
        [sourceId, d1StubSlug],
      );
      await engine.transaction(tx => recordRenameAlias(tx, sourceId, d1StubSlug, d1CanonSlug));
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [d1Stub.id]);

      //     (ii) legacy non-rename alias tombstone carrying unmoved raw_data -> HELD on automatic purge (even after canonical is purged!)
      const d1HoldCanonSlug = 'people/d1hold-example';
      const d1HoldStubSlug = 'd1hold';
      await engine.putPage(d1HoldCanonSlug, {
        title: 'D1hold Example', type: 'person' as never, compiled_truth: '# D1hold Example\n', frontmatter: {}, timeline: '',
      }, { sourceId });
      await engine.putPage(d1HoldStubSlug, {
        title: 'd1hold', type: 'person' as never, compiled_truth: '# d1hold\n', frontmatter: {}, timeline: '',
      }, { sourceId });
      const d1HoldCanon = (await engine.getPage(d1HoldCanonSlug, { sourceId }))!;
      const d1HoldStub = (await engine.getPage(d1HoldStubSlug, { sourceId }))!;
      await engine.executeRaw("INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'enrich:d1hold', '{}'::jsonb)", [d1HoldStub.id]);
      await engine.executeRaw(
        "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes, created_at) VALUES ($1, $2, 'ideas/prior-d1hold', 'frontmatter_slug_line', now() - interval '10 days')",
        [sourceId, d1HoldStubSlug],
      );
      await engine.transaction(tx => recordRenameAlias(tx, sourceId, d1HoldStubSlug, d1HoldCanonSlug));
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [d1HoldStub.id]);
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [d1HoldCanon.id]);

      const d1AutoPurge = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
      expect(d1AutoPurge.slugs).toContain(d1StubSlug);
      expect(d1AutoPurge.slugs).toContain(d1HoldCanonSlug);
      expect(d1AutoPurge.slugs).not.toContain(d1HoldStubSlug);
      expect(d1AutoPurge.blocked.some(b => b.slug === d1HoldStubSlug && b.code === 'phantom_redirect_residue_unreviewed')).toBe(true);
      const [d1FactAfter] = await engine.executeRaw<{ row_num: number | null; expired_at: string | null }>('SELECT row_num, expired_at FROM facts WHERE id = $1', [d1Fact.id]);
      expect(d1FactAfter.expired_at).toBeNull();
      expect(d1FactAfter.row_num).toBe(1);
      expect((await engine.getPage(d1CanonSlug, { sourceId }))!.compiled_truth).toContain(d1Claim);
      expect(readFileSync(join(brainDir, 'people/d1alias-example.md'), 'utf-8')).toContain(d1Claim);
      expect((await engine.executeRaw('SELECT 1 FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)', [sourceId, d1Claim])).length).toBe(0);
      expect((await engine.executeRaw(
        `SELECT 1 FROM derivation_inputs WHERE derived_table = 'facts' AND derived_id = $1::text AND input_table = 'pages' AND input_id = $2::text`,
        [d1Fact.id, d1Canon.id],
      )).length).toBe(1);
      // Confirm d1HoldStub STAYS held on a second automatic purge even after d1HoldCanon's slug_aliases row was swept!
      expect((await engine.executeRaw('SELECT 1 FROM slug_aliases WHERE source_id = $1 AND alias_slug = $2', [sourceId, d1HoldStubSlug])).length).toBe(0);
      const d1AutoPurge2 = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
      expect(d1AutoPurge2.slugs).not.toContain(d1HoldStubSlug);
      expect((await engine.executeRaw('SELECT 1 FROM raw_data WHERE page_id = $1', [d1HoldStub.id])).length).toBe(1);
      await purgeDeletedPagesCoordinated(engine, 72, { automatic: false, allowBulkPurge: true, only: p => p.source_id === sourceId && p.slug === d1HoldStubSlug });
    }
  }, 180_000);

  test('user-deleted root pages with reused or post-delete aliases purge past retention while genuine legacy phantom redirects stay held', async () => {
    for (const { label, engine } of unmanagedTargets) {
      const sourceId = `reused-root-${label}-${randomUUID().slice(0, 6)}`;
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $2, $3::jsonb)', [sourceId, sourceId, '{}']);

      // 1. Reused root name after an earlier rename (untitled -> ideas/garden-plan):
      //    Later new untitled with tags, custom frontmatter date, attachment, and readable_by is deleted by the user.
      //    Past 72h, automatic purge MUST remove it with zero phantom-redirect hold or warning.
      await engine.putPage('untitled', {
        title: 'Old Untitled', type: 'note' as never, compiled_truth: '# Old Untitled\n', frontmatter: {}, timeline: '',
      }, { sourceId });
      await engine.updateSlug('untitled', 'ideas/garden-plan', { sourceId });
      // Age the earlier rename alias + rename history so they predate the newly created untitled page
      await engine.executeRaw(
        "UPDATE slug_aliases SET created_at = now() - interval '14 days' WHERE source_id = $1 AND alias_slug = 'untitled'",
        [sourceId],
      );
      await engine.executeRaw(
        "UPDATE slug_rename_history SET created_at = now() - interval '14 days' WHERE source_id = $1 AND old_slug = 'untitled'",
        [sourceId],
      );
      await engine.putPage('untitled', {
        title: 'Private Note',
        type: 'note' as never,
        compiled_truth: '# Private Note\n\nUser-authored body.\n',
        frontmatter: { date: '2026-12-01', tags: ['draft'], readable_by: ['member:owner'] },
        timeline: '',
      }, { sourceId });
      const newUntitled = (await engine.getPage('untitled', { sourceId }))!;
      await engine.addTag('untitled', 'draft', { sourceId });
      await engine.executeRaw(
        "INSERT INTO files (source_id, page_id, page_slug, filename, storage_path, content_hash, metadata) VALUES ($1, $2, 'untitled', 'receipt.pdf', $3, 'h-untitled', '{}'::jsonb)",
        [sourceId, newUntitled.id, `${sourceId}/receipt.pdf`],
      );
      await engine.executeRaw(
        "UPDATE pages SET created_at = now() - interval '5 days', updated_at = now() - interval '5 days', deleted_at = now() - interval '96 hours' WHERE id = $1",
        [newUntitled.id],
      );

      // Even if the earlier rename target (ideas/garden-plan) is purged first, PRESERVE_PHANTOM_TOMBSTONE_MARKERS_SQL
      // must NOT stamp a phantom-redirect-tombstone marker onto the user-deleted untitled page.
      await engine.executeRaw(
        "UPDATE pages SET created_at = now() - interval '14 days', updated_at = now() - interval '14 days', deleted_at = now() - interval '96 hours' WHERE source_id = $1 AND slug = 'ideas/garden-plan'",
        [sourceId],
      );
      const targetPurge = await purgeDeletedPagesCoordinated(engine, 72, {
        automatic: true,
        allowBulkPurge: true,
        only: p => p.source_id === sourceId && p.slug === 'ideas/garden-plan',
      });
      expect(targetPurge.slugs).toContain('ideas/garden-plan');
      expect((await engine.executeRaw(
        "SELECT 1 FROM op_checkpoints WHERE op = 'phantom-redirect-tombstone' AND fingerprint = $1::text",
        [newUntitled.id],
      )).length).toBe(0);

      expect(await isPhantomResidueTombstone(engine, newUntitled.id)).toBe(false);
      expect((await readPhantomResidueTombstones(engine, 72)).some(r => r.id === newUntitled.id)).toBe(false);
      const untitledPurge = await purgeDeletedPagesCoordinated(engine, 72, {
        automatic: true,
        allowBulkPurge: true,
        only: p => p.source_id === sourceId && p.slug === 'untitled',
      });
      expect(untitledPurge.slugs).toContain('untitled');
      expect(untitledPurge.blocked.filter(b => b.source_id === sourceId)).toEqual([]);
      expect((await engine.executeRaw('SELECT 1 FROM pages WHERE id = $1', [newUntitled.id])).length).toBe(0);

      // 2. Reused root name still having an active earlier alias (canonical NOT purged) + derived fact on earlier target:
      //    User-deleted reused note must purge past 72h AND must NOT falsely repoint its derived fact onto the earlier rename target.
      await engine.putPage('scratch', {
        title: 'Old Scratch', type: 'note' as never, compiled_truth: '# Old Scratch\n', frontmatter: {}, timeline: '',
      }, { sourceId });
      await engine.updateSlug('scratch', 'ideas/old-scratch', { sourceId });
      await engine.executeRaw(
        "UPDATE slug_aliases SET created_at = now() - interval '14 days' WHERE source_id = $1 AND alias_slug = 'scratch'",
        [sourceId],
      );
      await engine.executeRaw(
        "UPDATE slug_rename_history SET created_at = now() - interval '14 days' WHERE source_id = $1 AND old_slug = 'scratch'",
        [sourceId],
      );
      await engine.putPage('scratch', {
        title: 'New Scratch', type: 'note' as never, compiled_truth: '# New Scratch\n', frontmatter: { date: '2026-12-02' }, timeline: '',
      }, { sourceId });
      const newScratch = (await engine.getPage('scratch', { sourceId }))!;
      const oldScratchTarget = (await engine.getPage('ideas/old-scratch', { sourceId }))!;
      const [scratchDerivedFact] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, source_markdown_slug, row_num, confidence, visibility, source)
         VALUES ($1, 'ideas/old-scratch', 'Derived from new scratch only', 'ideas/old-scratch', 1, 0.9, 'world', 'manual') RETURNING id`,
        [sourceId],
      );
      await engine.executeRaw(
        "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('facts', $1::text, 'pages', $2::text, $3)",
        [scratchDerivedFact.id, newScratch.id, sourceId],
      );
      await engine.executeRaw(
        "UPDATE pages SET created_at = now() - interval '5 days', updated_at = now() - interval '5 days', deleted_at = now() - interval '96 hours' WHERE id = $1",
        [newScratch.id],
      );
      expect(await isPhantomResidueTombstone(engine, newScratch.id)).toBe(false);
      const scratchPurge = await purgeDeletedPagesCoordinated(engine, 72, {
        automatic: true,
        allowBulkPurge: true,
        only: p => p.source_id === sourceId && p.slug === 'scratch',
      });
      expect(scratchPurge.slugs).toContain('scratch');
      expect(scratchPurge.blocked.filter(b => b.source_id === sourceId)).toEqual([]);
      expect((await engine.executeRaw(
        "SELECT 1 FROM derivation_inputs WHERE derived_table = 'facts' AND derived_id = $1::text AND input_table = 'pages' AND input_id = $2::text",
        [scratchDerivedFact.id, oldScratchTarget.id],
      )).length).toBe(0);

      // 3. Restored / overwritten phantom later deleted by the user (same pages.id & created_at, newer updated_at + deleted_at):
      //    Must purge past 72h instead of sticking forever under the earlier redirect's alias.
      await engine.putPage('people/revive-example', {
        title: 'Revive Example', type: 'person' as never, compiled_truth: '# Revive Example\n', frontmatter: {}, timeline: '',
      }, { sourceId });
      await engine.putPage('revive', {
        title: 'revive', type: 'person' as never, compiled_truth: '# revive\n', frontmatter: {}, timeline: '',
      }, { sourceId });
      const revivePage = (await engine.getPage('revive', { sourceId }))!;
      await engine.transaction(tx => recordRenameAlias(tx, sourceId, 'revive', 'people/revive-example'));
      await engine.softDeletePage('revive', { sourceId });
      await engine.executeRaw(
        "UPDATE pages SET created_at = now() - interval '10 days', updated_at = now() - interval '10 days', deleted_at = now() - interval '9 days' WHERE id = $1",
        [revivePage.id],
      );
      await engine.executeRaw(
        "UPDATE slug_aliases SET created_at = now() - interval '9 days' WHERE source_id = $1 AND alias_slug = 'revive'",
        [sourceId],
      );
      await engine.executeRaw(
        "UPDATE slug_rename_history SET created_at = now() - interval '9 days' WHERE source_id = $1 AND old_slug = 'revive'",
        [sourceId],
      );
      // User restores and edits revive, attaches a tag, then deliberately deletes it
      await engine.restorePage('revive', { sourceId });
      await engine.addTag('revive', 'user-owned', { sourceId });
      await engine.softDeletePage('revive', { sourceId });
      await engine.executeRaw(
        "UPDATE pages SET updated_at = now() - interval '5 days', deleted_at = now() - interval '96 hours' WHERE id = $1",
        [revivePage.id],
      );
      expect(await isPhantomResidueTombstone(engine, revivePage.id)).toBe(false);
      const revivePurge = await purgeDeletedPagesCoordinated(engine, 72, {
        automatic: true,
        allowBulkPurge: true,
        only: p => p.source_id === sourceId && p.slug === 'revive',
      });
      expect(revivePurge.slugs).toContain('revive');
      expect(revivePurge.blocked.filter(b => b.source_id === sourceId)).toEqual([]);

      // 4. Stray frontmatter_slug_line alias added AFTER user deletes a root note (no slug_rename_history):
      //    Must purge past 72h instead of blaming a phantom redirect.
      await engine.putPage('straynote', {
        title: 'Stray Note', type: 'note' as never, compiled_truth: '# Stray Note\n', frontmatter: { date: '2026-12-03' }, timeline: '',
      }, { sourceId });
      const strayNote = (await engine.getPage('straynote', { sourceId }))!;
      await engine.softDeletePage('straynote', { sourceId });
      await engine.transaction(tx => recordSlugLineAlias(tx, sourceId, 'straynote', 'ideas/unrelated-note'));
      await engine.executeRaw(
        "UPDATE pages SET created_at = now() - interval '5 days', updated_at = now() - interval '5 days', deleted_at = now() - interval '96 hours' WHERE id = $1",
        [strayNote.id],
      );
      expect(await isPhantomResidueTombstone(engine, strayNote.id)).toBe(false);
      const strayPurge = await purgeDeletedPagesCoordinated(engine, 72, {
        automatic: true,
        allowBulkPurge: true,
        only: p => p.source_id === sourceId && p.slug === 'straynote',
      });
      expect(strayPurge.slugs).toContain('straynote');
      expect(strayPurge.blocked.filter(b => b.source_id === sourceId)).toEqual([]);

      // 5. Control: genuine legacy phantom redirect over an older pre-existing alias (recorded via recordRenameAlias)
      //    with unmoved raw_data MUST STILL be held out of automatic retention purge.
      await engine.executeRaw(
        "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes, created_at) VALUES ($1, 'legacylive', 'ideas/older-target', 'frontmatter_slug_line', now() - interval '20 days')",
        [sourceId],
      );
      await engine.putPage('legacylive', {
        title: 'legacylive', type: 'person' as never, compiled_truth: '# legacylive\n', frontmatter: {}, timeline: '',
      }, { sourceId });
      const legacyStub = (await engine.getPage('legacylive', { sourceId }))!;
      await engine.putRawData('legacylive', 'enrich:keep', { important: true }, { sourceId });
      await engine.executeRaw(
        "UPDATE pages SET created_at = now() - interval '5 days', updated_at = now() - interval '5 days' WHERE id = $1",
        [legacyStub.id],
      );
      await engine.transaction(tx => recordRenameAlias(tx, sourceId, 'legacylive', 'people/legacylive-example'));
      await engine.executeRaw(
        "UPDATE slug_rename_history SET created_at = now() - interval '96 hours' WHERE source_id = $1 AND old_slug = 'legacylive' AND new_slug = 'people/legacylive-example'",
        [sourceId],
      );
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [legacyStub.id]);
      expect(await isPhantomResidueTombstone(engine, legacyStub.id)).toBe(true);
      const legacyPurge = await purgeDeletedPagesCoordinated(engine, 72, {
        automatic: true,
        allowBulkPurge: true,
        only: p => p.source_id === sourceId && p.slug === 'legacylive',
      });
      expect(legacyPurge.slugs).not.toContain('legacylive');
      expect(legacyPurge.blocked.some(b => b.source_id === sourceId && b.slug === 'legacylive' && b.code === 'phantom_redirect_residue_unreviewed')).toBe(true);
    }
  }, 180_000);

  test('R196 Blocker E: repeated legacy redirects to the same canonical keep moved facts (incl. escaped pipes) and hold residue on both automatic and manual purge', async () => {
    for (const { label, engine } of unmanagedTargets) {
      const sourceId = `r196e-${label}-${randomUUID().slice(0, 6)}`;
      const brainDir = join(root, sourceId);
      mkdirSync(join(brainDir, 'people'), { recursive: true });
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $2, $3::jsonb)', [sourceId, sourceId, JSON.stringify({ path: brainDir })]);

      // (1) Second stub after earlier redirect + purge (alias & history created_at 10 days ago,
      //     stub created 4 days ago, claim contains escaped pipe '|'): automatic purge repoints
      //     moved fact and preserves canonical fact + file without fact_purges tombstone.
      const e1CanonSlug = 'people/e1repeat-example';
      const e1Claim = 'Alpha | Beta deal closed on repeat redirect';
      const e1Escaped = 'Alpha \\| Beta deal closed on repeat redirect';
      const e1CanonBody = '# E1repeat Example\n\n' + fenceBlock(e1Escaped);
      await engine.putPage(e1CanonSlug, {
        title: 'E1repeat Example', type: 'person' as never, compiled_truth: e1CanonBody, frontmatter: {}, timeline: '',
      }, { sourceId });
      writeFileSync(join(brainDir, 'people/e1repeat-example.md'), '---\ntype: person\ntitle: E1repeat Example\n---\n\n' + e1CanonBody);
      await recordRenameAlias(engine, sourceId, 'e1repeat', e1CanonSlug);
      await engine.executeRaw(
        "UPDATE slug_aliases SET created_at = now() - interval '10 days' WHERE source_id = $1 AND alias_slug = 'e1repeat'",
        [sourceId],
      );
      await engine.executeRaw(
        "UPDATE slug_rename_history SET created_at = now() - interval '10 days' WHERE source_id = $1 AND old_slug = 'e1repeat' AND new_slug = $2",
        [sourceId, e1CanonSlug],
      );
      await engine.putPage('e1repeat', {
        title: 'e1repeat', type: 'person' as never, compiled_truth: '# e1repeat\n\n' + fenceBlock(e1Escaped), frontmatter: {}, timeline: '',
      }, { sourceId });
      const e1Canon = (await engine.getPage(e1CanonSlug, { sourceId }))!;
      const e1Stub = (await engine.getPage('e1repeat', { sourceId }))!;
      const [e1Fact] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, source_markdown_slug, row_num, confidence, visibility, source)
         VALUES ($1, $2, $3, $2, 1, 0.9, 'private', 'manual') RETURNING id`,
        [sourceId, e1CanonSlug, e1Claim],
      );
      await engine.executeRaw(
        `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
         VALUES ('facts', $1::text, 'pages', $2::text, $3)`,
        [e1Fact.id, e1Stub.id, sourceId],
      );
      await engine.executeRaw(
        "UPDATE pages SET created_at = now() - interval '96 hours', updated_at = now() - interval '96 hours', deleted_at = now() - interval '80 hours' WHERE id = $1",
        [e1Stub.id],
      );
      expect((await readPhantomUnrepointableDerivedTargets(engine, [e1Stub.id])).get(e1Stub.id) ?? []).toEqual([]);
      const e1Purge = await purgeDeletedPagesCoordinated(engine, 72, {
        automatic: true,
        allowBulkPurge: true,
        only: p => p.source_id === sourceId && p.slug === 'e1repeat',
      });
      expect(e1Purge.slugs).toContain('e1repeat');
      const [e1FactAfter] = await engine.executeRaw<{ expired_at: string | null; row_num: number | null }>(
        'SELECT expired_at, row_num FROM facts WHERE id = $1',
        [e1Fact.id],
      );
      expect(e1FactAfter?.expired_at).toBeNull();
      expect(Number(e1FactAfter?.row_num)).toBe(1);
      const [e1PurgeRow] = await engine.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM fact_purges WHERE source_id = $1 AND subject = $2', [sourceId, e1CanonSlug]);
      expect(Number(e1PurgeRow?.n ?? 0)).toBe(0);
      const e1Di = await engine.executeRaw<{ input_id: string }>(
        "SELECT input_id FROM derivation_inputs WHERE derived_table = 'facts' AND derived_id = $1::text AND input_table = 'pages'",
        [e1Fact.id],
      );
      expect(e1Di.map(r => r.input_id)).toEqual([String(e1Canon.id)]);
      expect(readFileSync(join(brainDir, 'people/e1repeat-example.md'), 'utf8')).toContain(e1Escaped);

      // (2) Same stub row revived within 72h and redirected a second time over a pre-existing
      //     non-rename alias (Blocker D1 + Blocker E combined): manual --yes purge keeps canonical fact.
      const e2CanonSlug = 'people/e2revive-example';
      const e2Claim = 'Revived repeated redirect claim survives manual purge';
      const e2CanonBody = '# E2revive Example\n\n' + fenceBlock(e2Claim);
      await engine.putPage(e2CanonSlug, {
        title: 'E2revive Example', type: 'person' as never, compiled_truth: e2CanonBody, frontmatter: {}, timeline: '',
      }, { sourceId });
      writeFileSync(join(brainDir, 'people/e2revive-example.md'), '---\ntype: person\ntitle: E2revive Example\n---\n\n' + e2CanonBody);
      await recordSlugLineAlias(engine, sourceId, 'e2revive', e2CanonSlug);
      await recordRenameAlias(engine, sourceId, 'e2revive', e2CanonSlug);
      await engine.executeRaw(
        "UPDATE slug_aliases SET created_at = now() - interval '10 days' WHERE source_id = $1 AND alias_slug = 'e2revive'",
        [sourceId],
      );
      await engine.executeRaw(
        "UPDATE slug_rename_history SET created_at = now() - interval '10 days' WHERE source_id = $1 AND old_slug = 'e2revive' AND new_slug = $2",
        [sourceId, e2CanonSlug],
      );
      await engine.putPage('e2revive', {
        title: 'e2revive', type: 'person' as never, compiled_truth: '# e2revive\n\n' + fenceBlock(e2Claim), frontmatter: {}, timeline: '',
      }, { sourceId });
      const e2Stub = (await engine.getPage('e2revive', { sourceId }))!;
      const [e2Fact] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, source_markdown_slug, row_num, confidence, visibility, source)
         VALUES ($1, $2, $3, $2, 1, 0.9, 'private', 'manual') RETURNING id`,
        [sourceId, e2CanonSlug, e2Claim],
      );
      await engine.executeRaw(
        `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
         VALUES ('facts', $1::text, 'pages', $2::text, $3)`,
        [e2Fact.id, e2Stub.id, sourceId],
      );
      await engine.executeRaw(
        "UPDATE pages SET created_at = now() - interval '11 days', updated_at = now() - interval '96 hours', deleted_at = now() - interval '80 hours' WHERE id = $1",
        [e2Stub.id],
      );
      const e2Purge = await purgeDeletedPagesCoordinated(engine, 72, {
        automatic: false,
        allowBulkPurge: true,
        only: p => p.source_id === sourceId && p.slug === 'e2revive',
      });
      expect(e2Purge.slugs).toContain('e2revive');
      const [e2FactAfter] = await engine.executeRaw<{ expired_at: string | null; row_num: number | null }>(
        'SELECT expired_at, row_num FROM facts WHERE id = $1',
        [e2Fact.id],
      );
      expect(e2FactAfter?.expired_at).toBeNull();
      expect(Number(e2FactAfter?.row_num)).toBe(1);
      const [e2PurgeRow] = await engine.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM fact_purges WHERE source_id = $1 AND subject = $2', [sourceId, e2CanonSlug]);
      expect(Number(e2PurgeRow?.n ?? 0)).toBe(0);

      // (3) Repeated legacy redirect carrying both a moved fact and unmoved raw_data:
      //     (a) automatic purge repoints moved fact and holds raw_data;
      //     (b) purging canonical first still stamps op_checkpoints marker so raw_data stays held.
      const e3CanonSlug = 'people/e3held-example';
      const e3Claim = 'Repeated redirect with raw_data stays held';
      await engine.putPage(e3CanonSlug, {
        title: 'E3held Example', type: 'person' as never, compiled_truth: '# E3held Example\n\n' + fenceBlock(e3Claim), frontmatter: {}, timeline: '',
      }, { sourceId });
      await recordRenameAlias(engine, sourceId, 'e3held', e3CanonSlug);
      await engine.executeRaw(
        "UPDATE slug_aliases SET created_at = now() - interval '10 days' WHERE source_id = $1 AND alias_slug = 'e3held'",
        [sourceId],
      );
      await engine.executeRaw(
        "UPDATE slug_rename_history SET created_at = now() - interval '10 days' WHERE source_id = $1 AND old_slug = 'e3held' AND new_slug = $2",
        [sourceId, e3CanonSlug],
      );
      await engine.putPage('e3held', {
        title: 'e3held', type: 'person' as never, compiled_truth: '# e3held\n\n' + fenceBlock(e3Claim), frontmatter: {}, timeline: '',
      }, { sourceId });
      const e3Stub = (await engine.getPage('e3held', { sourceId }))!;
      await engine.executeRaw(
        "INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'enrich:e3', '{\"keep\":true}'::jsonb)",
        [e3Stub.id],
      );
      const [e3Fact] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, source_markdown_slug, row_num, confidence, visibility, source)
         VALUES ($1, $2, $3, $2, 1, 0.9, 'private', 'manual') RETURNING id`,
        [sourceId, e3CanonSlug, e3Claim],
      );
      await engine.executeRaw(
        `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
         VALUES ('facts', $1::text, 'pages', $2::text, $3)`,
        [e3Fact.id, e3Stub.id, sourceId],
      );
      await engine.executeRaw(
        "UPDATE pages SET created_at = now() - interval '96 hours', updated_at = now() - interval '96 hours', deleted_at = now() - interval '80 hours' WHERE id = $1",
        [e3Stub.id],
      );
      expect(await isPhantomResidueTombstone(engine, e3Stub.id)).toBe(true);
      const e3Purge = await purgeDeletedPagesCoordinated(engine, 72, {
        automatic: true,
        allowBulkPurge: true,
        only: p => p.source_id === sourceId && p.slug === 'e3held',
      });
      expect(e3Purge.slugs).not.toContain('e3held');
      expect(e3Purge.blocked.some(b => b.source_id === sourceId && b.slug === 'e3held' && b.code === 'phantom_redirect_residue_unreviewed')).toBe(true);
      const [e3Raw] = await engine.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM raw_data WHERE page_id = $1', [e3Stub.id]);
      expect(Number(e3Raw?.n ?? 0)).toBe(1);
      const [e3FactAfter] = await engine.executeRaw<{ expired_at: string | null }>('SELECT expired_at FROM facts WHERE id = $1', [e3Fact.id]);
      expect(e3FactAfter?.expired_at).toBeNull();

    }
  }, 180_000);

  test('R196 Blocker E2a (real extract_facts): repeated legacy redirect holds unmoved raw_data after canonical reconcile moves derivation_inputs and lets bare repeated stubs purge', async () => {
    for (const { label, engine } of unmanagedTargets) {
      const sourceId = `r196e2a-${label}-${randomUUID().slice(0, 6)}`;
      const brainDir = join(root, sourceId);
      mkdirSync(join(brainDir, 'people'), { recursive: true });
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $2, $3::jsonb)', [sourceId, sourceId, JSON.stringify({ path: brainDir })]);

      // (1) Real runExtractFacts redirects a repeated stub with a moved fact: reconcile rewrites
      //     facts on the canonical so derivation_inputs points at canonical (not the deleted stub).
      //     Simulate a pre-upgrade repeated legacy redirect (older alias timestamp, no op_checkpoints
      //     marker, plus unmoved raw_data on the stub) -> automatic purge must hold raw_data.
      const canonSlug = 'people/e2areal-example';
      const firstClaim = 'First pass real extract_facts claim';
      const secondClaim = 'Second pass real extract_facts claim';
      await engine.putPage(canonSlug, {
        title: 'E2areal Example', type: 'person' as never, compiled_truth: '# E2areal Example\n\nCanonical body.\n', frontmatter: {}, timeline: '',
      }, { sourceId });
      writeFileSync(join(brainDir, 'people/e2areal-example.md'), '---\ntype: person\ntitle: E2areal Example\n---\n\n# E2areal Example\n\nCanonical body.\n');

      // First redirect through real runExtractFacts.
      await engine.putPage('e2areal', {
        title: 'e2areal', type: 'person' as never, compiled_truth: '# e2areal\n\n' + fenceBlock(firstClaim), frontmatter: {}, timeline: '',
      }, { sourceId });
      writeFileSync(join(brainDir, 'e2areal.md'), '---\ntype: person\ntitle: e2areal\n---\n\n# e2areal\n\n' + fenceBlock(firstClaim));
      await withEnv({ GBRAIN_AUDIT_DIR: join(root, `audit-${sourceId}`) }, () =>
        runExtractFacts(engine, { sourceId, brainDir, dryRun: false }));
      const stub1 = (await engine.getPage('e2areal', { sourceId, includeDeleted: true }))!;
      expect(stub1.deleted_at).not.toBeNull();
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '10 days' WHERE id = $1", [stub1.id]);
      await purgeDeletedPagesCoordinated(engine, 72, {
        automatic: true,
        allowBulkPurge: true,
        only: p => p.source_id === sourceId && p.slug === 'e2areal',
      });
      await engine.executeRaw(
        "UPDATE slug_aliases SET created_at = now() - interval '10 days' WHERE source_id = $1 AND alias_slug = 'e2areal'",
        [sourceId],
      );
      await engine.executeRaw(
        "UPDATE slug_rename_history SET created_at = now() - interval '10 days' WHERE source_id = $1 AND old_slug = 'e2areal' AND new_slug = $2",
        [sourceId, canonSlug],
      );

      // Second redirect through real runExtractFacts (leaves derivation_inputs pointing at canonical).
      await engine.putPage('e2areal', {
        title: 'e2areal', type: 'person' as never, compiled_truth: '# e2areal\n\n' + fenceBlock(secondClaim), frontmatter: {}, timeline: '',
      }, { sourceId });
      writeFileSync(join(brainDir, 'e2areal.md'), '---\ntype: person\ntitle: e2areal\n---\n\n# e2areal\n\n' + fenceBlock(secondClaim));
      await withEnv({ GBRAIN_AUDIT_DIR: join(root, `audit-${sourceId}`) }, () =>
        runExtractFacts(engine, { sourceId, brainDir, dryRun: false }));
      const stub2 = (await engine.getPage('e2areal', { sourceId, includeDeleted: true }))!;
      expect(stub2.deleted_at).not.toBeNull();
      // Confirm no derivation_inputs row points at stub2 (real reconcile pointed it at canonical).
      const [diStub] = await engine.executeRaw<{ n: string }>(
        "SELECT count(*)::text AS n FROM derivation_inputs WHERE input_table = 'pages' AND input_id = $1::text",
        [stub2.id],
      );
      expect(Number(diStub?.n ?? 0)).toBe(0);
      // Simulate pre-upgrade DB state: drop post-upgrade marker, attach unmoved raw_data, age past 72h.
      await engine.executeRaw(
        "DELETE FROM op_checkpoints WHERE op = 'phantom-redirect-tombstone' AND fingerprint = $1::text",
        [String(stub2.id)],
      );
      await engine.executeRaw(
        'INSERT INTO raw_data (page_id, source, data) VALUES ($1, $2, $3::jsonb)',
        [stub2.id, 'enrich:e2a', JSON.stringify({ keep: true })],
      );
      await engine.executeRaw(
        "UPDATE pages SET created_at = now() - interval '96 hours', updated_at = now() - interval '96 hours', deleted_at = now() - interval '80 hours' WHERE id = $1",
        [stub2.id],
      );

      expect(await isPhantomResidueTombstone(engine, stub2.id)).toBe(true);
      const holdPurge = await purgeDeletedPagesCoordinated(engine, 72, {
        automatic: true,
        allowBulkPurge: true,
        only: p => p.source_id === sourceId && p.slug === 'e2areal',
      });
      expect(holdPurge.slugs).not.toContain('e2areal');
      expect(holdPurge.blocked.some(b => b.source_id === sourceId && b.slug === 'e2areal' && b.code === 'phantom_redirect_residue_unreviewed')).toBe(true);
      const [rawCount] = await engine.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM raw_data WHERE page_id = $1', [stub2.id]);
      expect(Number(rawCount?.n ?? 0)).toBe(1);

      // (2) Bare repeated stub (once raw_data is removed) must NOT stay held: purges cleanly.
      await engine.executeRaw('DELETE FROM raw_data WHERE page_id = $1', [stub2.id]);
      expect(await isPhantomResidueTombstone(engine, stub2.id)).toBe(false);
      const barePurge = await purgeDeletedPagesCoordinated(engine, 72, {
        automatic: true,
        allowBulkPurge: true,
        only: p => p.source_id === sourceId && p.slug === 'e2areal',
      });
      expect(barePurge.slugs).toContain('e2areal');
    }
  }, 180_000);

  test('R196 Blocker E3b: canonical purged first preserves repeated legacy phantom hold', async () => {
    for (const { label, engine } of unmanagedTargets) {
      const sourceId = `r196e3b-${label}-${randomUUID().slice(0, 6)}`;
      const brainDir = join(root, sourceId);
      mkdirSync(join(brainDir, 'people'), { recursive: true });
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $2, $3::jsonb)', [sourceId, sourceId, JSON.stringify({ path: brainDir })]);

      const e3bCanonSlug = 'people/e3canon-example';
      const e3bClaim = 'Repeated redirect survives canonical purge first';
      await engine.putPage(e3bCanonSlug, {
        title: 'E3canon Example', type: 'person' as never, compiled_truth: '# E3canon Example\n\n' + fenceBlock(e3bClaim), frontmatter: {}, timeline: '',
      }, { sourceId });
      await recordRenameAlias(engine, sourceId, 'e3canon', e3bCanonSlug);
      await engine.executeRaw(
        "UPDATE slug_aliases SET created_at = now() - interval '10 days' WHERE source_id = $1 AND alias_slug = 'e3canon'",
        [sourceId],
      );
      await engine.executeRaw(
        "UPDATE slug_rename_history SET created_at = now() - interval '10 days' WHERE source_id = $1 AND old_slug = 'e3canon' AND new_slug = $2",
        [sourceId, e3bCanonSlug],
      );
      await engine.putPage('e3canon', {
        title: 'e3canon', type: 'person' as never, compiled_truth: '# e3canon\n\n' + fenceBlock(e3bClaim), frontmatter: {}, timeline: '',
      }, { sourceId });
      const e3bCanon = (await engine.getPage(e3bCanonSlug, { sourceId }))!;
      const e3bStub = (await engine.getPage('e3canon', { sourceId }))!;
      await engine.executeRaw(
        'INSERT INTO raw_data (page_id, source, data) VALUES ($1, $2, $3::jsonb)',
        [e3bStub.id, 'enrich:e3b', JSON.stringify({ keep: true })],
      );
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, source_markdown_slug, row_num, confidence, visibility, source)
         VALUES ($1, $2, $3, $2, 1, 0.9, 'private', 'manual')`,
        [sourceId, e3bCanonSlug, e3bClaim],
      );
      await engine.executeRaw(
        "UPDATE pages SET created_at = now() - interval '96 hours', updated_at = now() - interval '96 hours', deleted_at = now() - interval '80 hours' WHERE id = $1",
        [e3bStub.id],
      );
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [e3bCanon.id]);
      await purgeDeletedPagesCoordinated(engine, 72, {
        automatic: false,
        allowBulkPurge: true,
        only: p => p.source_id === sourceId && p.slug === e3bCanonSlug,
      });
      const e3bPurge = await purgeDeletedPagesCoordinated(engine, 72, {
        automatic: true,
        allowBulkPurge: true,
        only: p => p.source_id === sourceId && p.slug === 'e3canon',
      });
      expect(e3bPurge.slugs).not.toContain('e3canon');
      expect(e3bPurge.blocked.some(b => b.source_id === sourceId && b.slug === 'e3canon' && b.code === 'phantom_redirect_residue_unreviewed')).toBe(true);
      const [e3bRaw] = await engine.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM raw_data WHERE page_id = $1', [e3bStub.id]);
      expect(Number(e3bRaw?.n ?? 0)).toBe(1);
    }

    // Older backup restore replay (ifPresent: true): succeeds and saves marker even when newer residue tables are absent.
    const oldBackup = oldBackupEngine!;
    const sourceId = 'default';
    const canonSlug = 'people/oldbackup-example';
    const claim = 'Old backup repeated stub marker survives missing newer residue tables';
    await oldBackup.putPage(canonSlug, {
      title: 'Oldbackup Example', type: 'person' as never, compiled_truth: '# Oldbackup Example\n\n' + fenceBlock(claim), frontmatter: {}, timeline: '',
    }, { sourceId });
    await recordRenameAlias(oldBackup, sourceId, 'oldbackup', canonSlug);
    await oldBackup.executeRaw("UPDATE slug_aliases SET created_at = now() - interval '10 days' WHERE source_id = $1 AND alias_slug = 'oldbackup'", [sourceId]);
    await oldBackup.executeRaw("UPDATE slug_rename_history SET created_at = now() - interval '10 days' WHERE source_id = $1 AND old_slug = 'oldbackup'", [sourceId]);
    await oldBackup.putPage('oldbackup', {
      title: 'oldbackup', type: 'person' as never, compiled_truth: '# oldbackup\n\n' + fenceBlock(claim), frontmatter: {}, timeline: '',
    }, { sourceId });
    const stub = (await oldBackup.getPage('oldbackup', { sourceId }))!;
    await oldBackup.executeRaw(
      `INSERT INTO facts (source_id, entity_slug, fact, source_markdown_slug, row_num, confidence, visibility, source)
       VALUES ($1, $2, $3, $2, 1, 0.9, 'private', 'manual')`,
      [sourceId, canonSlug, claim],
    );
    await oldBackup.executeRaw(
      "UPDATE pages SET created_at = now() - interval '96 hours', updated_at = now() - interval '96 hours', deleted_at = now() - interval '80 hours' WHERE id = $1",
      [stub.id],
    );
    await oldBackup.executeRaw('DROP TABLE page_label_guards, trust_proposals');
    await preservePhantomTombstoneMarkersForCanonicalSlugs(oldBackup, sourceId, [canonSlug], { ifPresent: true });
    const [mk] = await oldBackup.executeRaw<{ n: string }>(
      "SELECT count(*)::text AS n FROM op_checkpoints WHERE op = 'phantom-redirect-tombstone' AND fingerprint = $1::text",
      [String(stub.id)],
    );
    expect(Number(mk?.n ?? 0)).toBe(1);
  }, 180_000);

  test('R196 Blocker E4: revived repeated legacy phantom with stale op_checkpoints deleted_at keeps moved fact and custom frontmatter residue', async () => {
    for (const { label, engine } of unmanagedTargets) {
      const sourceId = `r196e4-${label}-${randomUUID().slice(0, 6)}`;
      const brainDir = join(root, sourceId);
      mkdirSync(join(brainDir, 'people'), { recursive: true });
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $2, $3::jsonb)', [sourceId, sourceId, JSON.stringify({ path: brainDir })]);

      const e4CanonSlug = 'people/e4stale-example';
      const e4Claim = 'Revived stale-marker stub keeps fact and custom frontmatter residue';
      await engine.putPage(e4CanonSlug, {
        title: 'E4stale Example', type: 'person' as never, compiled_truth: '# E4stale Example\n\n' + fenceBlock(e4Claim), frontmatter: {}, timeline: '',
      }, { sourceId });
      await recordRenameAlias(engine, sourceId, 'e4stale', e4CanonSlug);
      await engine.executeRaw(
        "UPDATE slug_aliases SET created_at = now() - interval '10 days' WHERE source_id = $1 AND alias_slug = 'e4stale'",
        [sourceId],
      );
      await engine.executeRaw(
        "UPDATE slug_rename_history SET created_at = now() - interval '10 days' WHERE source_id = $1 AND old_slug = 'e4stale' AND new_slug = $2",
        [sourceId, e4CanonSlug],
      );
      await engine.putPage('e4stale', {
        title: 'e4stale', type: 'person' as never, compiled_truth: '# e4stale\n\n' + fenceBlock(e4Claim),
        frontmatter: { title: 'e4stale', type: 'person', legacy_note: 'keep-custom-fm' }, timeline: '',
      }, { sourceId });
      const e4Stub = (await engine.getPage('e4stale', { sourceId }))!;
      await engine.executeRaw(
        "INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at) VALUES ('phantom-redirect-tombstone', $1::text, jsonb_build_array(jsonb_build_object('source_id', $2::text, 'page_id', $3::int, 'slug', 'e4stale', 'deleted_at', now() - interval '10 days')), now() - interval '10 days')",
        [String(e4Stub.id), sourceId, e4Stub.id],
      );
      await engine.executeRaw(
        'INSERT INTO raw_data (page_id, source, data) VALUES ($1, $2, $3::jsonb)',
        [e4Stub.id, 'enrich:e4', JSON.stringify({ keep: true })],
      );
      const [e4Fact] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, source_markdown_slug, row_num, confidence, visibility, source)
         VALUES ($1, $2, $3, $2, 1, 0.9, 'private', 'manual') RETURNING id`,
        [sourceId, e4CanonSlug, e4Claim],
      );
      await engine.executeRaw(
        `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
         VALUES ('facts', $1::text, 'pages', $2::text, $3)`,
        [e4Fact.id, e4Stub.id, sourceId],
      );
      await engine.executeRaw(
        "UPDATE pages SET created_at = now() - interval '10 days', updated_at = now() - interval '96 hours', deleted_at = now() - interval '80 hours' WHERE id = $1",
        [e4Stub.id],
      );
      const e4Purge = await purgeDeletedPagesCoordinated(engine, 72, {
        automatic: true,
        allowBulkPurge: true,
        only: p => p.source_id === sourceId && p.slug === 'e4stale',
      });
      expect(e4Purge.slugs).not.toContain('e4stale');
      expect(e4Purge.blocked.some(b => b.source_id === sourceId && b.slug === 'e4stale' && b.code === 'phantom_redirect_residue_unreviewed')).toBe(true);
      const [e4Raw] = await engine.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM raw_data WHERE page_id = $1', [e4Stub.id]);
      expect(Number(e4Raw?.n ?? 0)).toBe(1);
      const [e4FactAfter] = await engine.executeRaw<{ expired_at: string | null }>('SELECT expired_at FROM facts WHERE id = $1', [e4Fact.id]);
      expect(e4FactAfter?.expired_at).toBeNull();
    }
  }, 180_000);

  test('R196 Blocker E5: first-redirect moved facts survive stub revival without those facts on both repeat redirect and user delete', async () => {
    for (const { label, engine } of unmanagedTargets) {
      const sourceId = `r196e5-${label}-${randomUUID().slice(0, 6)}`;
      const brainDir = join(root, sourceId);
      mkdirSync(join(brainDir, 'people'), { recursive: true });
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $2, $3::jsonb)', [sourceId, sourceId, JSON.stringify({ path: brainDir })]);

      for (const mode of ['empty_repeat', 'user_delete'] as const) {
        const stubSlug = mode === 'empty_repeat' ? 'e5empty' : 'e5userdel';
        const canonSlug = `people/${stubSlug}-example`;
        const movedClaim = `Moved fact from first redirect survives ${mode}`;
        const canonBody = `# ${stubSlug} Example\n\n` + fenceBlock(movedClaim);
        await engine.putPage(canonSlug, {
          title: `${stubSlug} Example`, type: 'person' as never, compiled_truth: canonBody, frontmatter: {}, timeline: '',
        }, { sourceId });
        writeFileSync(join(brainDir, `${canonSlug}.md`), `---\ntype: person\ntitle: ${stubSlug} Example\n---\n\n` + canonBody);

        // Stub originally created at T-10d, redirected at T-9d moving movedClaim (created at T-10d),
        // then revived within 72h at T-96h with replacement text that no longer contains movedClaim,
        // and soft-deleted at T-80h (either by an empty repeat redirect or by user delete).
        const revivedBody = mode === 'empty_repeat' ? `# ${stubSlug}\n` : `# ${stubSlug}\n\nMy replacement notes written after revival.\n`;
        await engine.putPage(stubSlug, {
          title: stubSlug, type: 'person' as never, compiled_truth: revivedBody, frontmatter: {}, timeline: '',
        }, { sourceId });
        const stub = (await engine.getPage(stubSlug, { sourceId }))!;
        await recordRenameAlias(engine, sourceId, stubSlug, canonSlug);
        await engine.executeRaw(
          "UPDATE slug_aliases SET created_at = now() - interval '9 days' WHERE source_id = $1 AND alias_slug = $2",
          [sourceId, stubSlug],
        );
        await engine.executeRaw(
          "UPDATE slug_rename_history SET created_at = now() - interval '9 days' WHERE source_id = $1 AND old_slug = $2 AND new_slug = $3",
          [sourceId, stubSlug, canonSlug],
        );
        const [movedFact] = await engine.executeRaw<{ id: number }>(
          `INSERT INTO facts (source_id, entity_slug, fact, source_markdown_slug, row_num, confidence, visibility, source, created_at)
           VALUES ($1, $2, $3, $2, 1, 0.9, 'private', 'manual', now() - interval '10 days') RETURNING id`,
          [sourceId, canonSlug, movedClaim],
        );
        await engine.executeRaw(
          `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
           VALUES ('facts', $1::text, 'pages', $2::text, $3)`,
          [movedFact.id, stub.id, sourceId],
        );
        await engine.executeRaw(
          "UPDATE pages SET created_at = now() - interval '10 days', updated_at = now() - interval '96 hours', deleted_at = now() - interval '80 hours' WHERE id = $1",
          [stub.id],
        );

        const purged = await purgeDeletedPagesCoordinated(engine, 72, {
          automatic: true,
          allowBulkPurge: true,
          only: p => p.source_id === sourceId && p.slug === stubSlug,
        });
        expect(purged.slugs).toContain(stubSlug);
        const [factAfter] = await engine.executeRaw<{ expired_at: string | null; row_num: number | null }>(
          'SELECT expired_at, row_num FROM facts WHERE id = $1',
          [movedFact.id],
        );
        expect(factAfter?.expired_at).toBeNull();
        expect(Number(factAfter?.row_num)).toBe(1);
        const [fp] = await engine.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM fact_purges WHERE source_id = $1 AND subject = $2', [sourceId, canonSlug]);
        expect(Number(fp?.n ?? 0)).toBe(0);
      }
    }
  }, 180_000);

  test('R196 Blocker E6: repeated legacy phantom stub over 64 KB (400 facts) preserves all moved facts on automatic and manual purge', async () => {
    for (const { label, engine } of unmanagedTargets) {
      const sourceId = `r196e6-${label}-${randomUUID().slice(0, 6)}`;
      const brainDir = join(root, sourceId);
      mkdirSync(join(brainDir, 'people'), { recursive: true });
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $2, $3::jsonb)', [sourceId, sourceId, JSON.stringify({ path: brainDir })]);

      const canonSlug = 'people/e6big-example';
      const claims = Array.from({ length: 400 }, (_, i) =>
        `Repeated big stub fact #${String(i + 1).padStart(3, '0')}: detailed historical engineering note padding to exceed 64KB total fence size for Blocker E6 verification.`);
      const tableRows = claims.map((c, i) => `| ${i + 1} | ${c} | fact | 0.9 | private | high | 2026-01-01 |  | manual |  |`).join('\n');
      const bigFence = `## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n${tableRows}\n<!--- gbrain:facts:end -->\n`;
      expect(Buffer.byteLength(bigFence, 'utf8')).toBeGreaterThan(65_536);

      const canonBody = '# E6big Example\n\n' + bigFence;
      await engine.putPage(canonSlug, {
        title: 'E6big Example', type: 'person' as never, compiled_truth: canonBody, frontmatter: {}, timeline: '',
      }, { sourceId });
      writeFileSync(join(brainDir, 'people/e6big-example.md'), '---\ntype: person\ntitle: E6big Example\n---\n\n' + canonBody);

      await recordRenameAlias(engine, sourceId, 'e6big', canonSlug);
      await engine.executeRaw(
        "UPDATE slug_aliases SET created_at = now() - interval '10 days' WHERE source_id = $1 AND alias_slug = 'e6big'",
        [sourceId],
      );
      await engine.executeRaw(
        "UPDATE slug_rename_history SET created_at = now() - interval '10 days' WHERE source_id = $1 AND old_slug = 'e6big' AND new_slug = $2",
        [sourceId, canonSlug],
      );
      await engine.putPage('e6big', {
        title: 'e6big', type: 'person' as never, compiled_truth: '# e6big\n\n' + bigFence, frontmatter: {}, timeline: '',
      }, { sourceId });
      const stub = (await engine.getPage('e6big', { sourceId }))!;

      const inserted = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, source_markdown_slug, row_num, confidence, visibility, source)
         SELECT $1, $2, u.claim, $2, u.rn::int, 0.9, 'private', 'manual'
         FROM unnest($3::text[]) WITH ORDINALITY AS u(claim, rn)
         RETURNING id`,
        [sourceId, canonSlug, claims],
      );
      expect(inserted.length).toBe(400);
      await engine.executeRaw(
        `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
         SELECT 'facts', u.fid, 'pages', $1::text, $2
         FROM unnest($3::text[]) AS u(fid)`,
        [stub.id, sourceId, inserted.map(r => String(r.id))],
      );
      await engine.executeRaw(
        "UPDATE pages SET created_at = now() - interval '96 hours', updated_at = now() - interval '96 hours', deleted_at = now() - interval '80 hours' WHERE id = $1",
        [stub.id],
      );

      const purged = await purgeDeletedPagesCoordinated(engine, 72, {
        automatic: true,
        allowBulkPurge: true,
        only: p => p.source_id === sourceId && p.slug === 'e6big',
      });
      expect(purged.slugs).toContain('e6big');
      const [alive] = await engine.executeRaw<{ n: string }>(
        'SELECT count(*)::text AS n FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND expired_at IS NULL',
        [sourceId, canonSlug],
      );
      expect(Number(alive?.n ?? 0)).toBe(400);
      const [fp] = await engine.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM fact_purges WHERE source_id = $1 AND subject = $2', [sourceId, canonSlug]);
      expect(Number(fp?.n ?? 0)).toBe(0);
    }
  }, 180_000);

  test('R196 D2: legacy redirect with soft-deleted restorable canonical repoints on manual purge so restore keeps facts, and discloses unrepointable soft-deleted targets', async () => {
    for (const { label, engine } of unmanagedTargets) {
      const sourceId = `r196d2-${label}-${randomUUID().slice(0, 6)}`;
      const brainDir = join(root, sourceId);
      mkdirSync(join(brainDir, 'people'), { recursive: true });
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $2, $3::jsonb)', [sourceId, sourceId, JSON.stringify({ path: brainDir })]);

      // (i) legacy moved-fact derivation_inputs + manual-first --yes purge -> repoints to soft-deleted canonical, restore brings fact back intact!
      const d2CanonSlug = 'people/d2soft-example';
      const d2StubSlug = 'd2soft';
      const d2Claim = 'Soft-deleted canonical claim survives manual phantom purge and restore';
      const d2Body = '# D2soft Example\n\n' + fenceBlock(d2Claim);
      await engine.putPage(d2CanonSlug, {
        title: 'D2soft Example', type: 'person' as never, compiled_truth: d2Body, frontmatter: {}, timeline: '',
      }, { sourceId });
      writeFileSync(join(brainDir, 'people/d2soft-example.md'), '---\ntype: person\ntitle: D2soft Example\n---\n\n' + d2Body);
      await engine.putPage(d2StubSlug, {
        title: 'd2soft', type: 'person' as never, compiled_truth: '# d2soft\n', frontmatter: {}, timeline: '',
      }, { sourceId });
      const d2Canon = (await engine.getPage(d2CanonSlug, { sourceId }))!;
      const d2Stub = (await engine.getPage(d2StubSlug, { sourceId }))!;
      const [d2Fact] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, source_markdown_slug, row_num, confidence, visibility, source)
         VALUES ($1, $2, $3, $2, 1, 0.9, 'private', 'manual') RETURNING id`,
        [sourceId, d2CanonSlug, d2Claim],
      );
      await engine.executeRaw(
        `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
         VALUES ('facts', $1::text, 'pages', $2::text, $3)`,
        [d2Fact.id, d2Stub.id, sourceId],
      );
      await engine.executeRaw(
        "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, $2, $3, 'rename')",
        [sourceId, d2StubSlug, d2CanonSlug],
      );
      // Canonical soft-deleted 1 hour ago (restorable); phantom expired 96 hours ago
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '1 hour' WHERE id = $1", [d2Canon.id]);
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [d2Stub.id]);

      const d2ManualPurge = await purgeDeletedPagesCoordinated(engine, 72, { automatic: false, allowBulkPurge: true, only: p => p.source_id === sourceId && p.slug === d2StubSlug });
      expect(d2ManualPurge.slugs).toContain(d2StubSlug);
      const [d2FactAfter] = await engine.executeRaw<{ row_num: number | null; expired_at: string | null }>('SELECT row_num, expired_at FROM facts WHERE id = $1', [d2Fact.id]);
      expect(d2FactAfter.expired_at).toBeNull();
      expect(d2FactAfter.row_num).toBe(1);
      expect((await engine.executeRaw('SELECT 1 FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)', [sourceId, d2Claim])).length).toBe(0);
      expect((await engine.executeRaw(
        `SELECT 1 FROM derivation_inputs WHERE derived_table = 'facts' AND derived_id = $1::text AND input_table = 'pages' AND input_id = $2::text`,
        [d2Fact.id, d2Canon.id],
      )).length).toBe(1);
      // Restore soft-deleted canonical and confirm the fact & claim line come back intact
      await engine.restorePage(d2CanonSlug, { sourceId });
      const d2Restored = (await engine.getPage(d2CanonSlug, { sourceId }))!;
      expect(d2Restored.compiled_truth).toContain(d2Claim);

      //     (ii) unrepointable derived fact targeting a soft-deleted restorable page -> hold, --dry-run, and consent prompt ALL name it!
      const d2SoftTargetSlug = 'people/d2softtarget-example';
      const d2SoftUnrepStubSlug = 'd2softunrep';
      await engine.putPage(d2SoftTargetSlug, {
        title: 'D2softtarget Example', type: 'person' as never, compiled_truth: '# D2softtarget Example\n\n' + fenceBlock('Soft target derived claim'), frontmatter: {}, timeline: '',
      }, { sourceId });
      await engine.putPage(d2SoftUnrepStubSlug, {
        title: 'd2softunrep', type: 'person' as never, compiled_truth: '# d2softunrep\n', frontmatter: {}, timeline: '',
      }, { sourceId });
      const d2SoftTarget = (await engine.getPage(d2SoftTargetSlug, { sourceId }))!;
      const d2SoftUnrepStub = (await engine.getPage(d2SoftUnrepStubSlug, { sourceId }))!;
      const [d2SoftTargetFact] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, source_markdown_slug, row_num, confidence, visibility, source)
         VALUES ($1, $2, $3, $2, 1, 0.9, 'private', 'manual') RETURNING id`,
        [sourceId, d2SoftTargetSlug, 'Soft target derived claim'],
      );
      await engine.executeRaw(
        `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
         VALUES ('facts', $1::text, 'pages', $2::text, $3)`,
        [d2SoftTargetFact.id, d2SoftUnrepStub.id, sourceId],
      );
      await engine.executeRaw(
        "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, $2, 'people/missing-d2-canon', 'rename')",
        [sourceId, d2SoftUnrepStubSlug],
      );
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '1 hour' WHERE id = $1", [d2SoftTarget.id]);
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [d2SoftUnrepStub.id]);

      const d2UnrepAuto = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
      const d2UnrepBlocked = d2UnrepAuto.blocked.find(b => b.slug === d2SoftUnrepStubSlug && b.code === 'phantom_redirect_residue_unreviewed');
      expect(d2UnrepBlocked).toBeDefined();
      expect(d2UnrepBlocked!.reason).toContain(d2SoftTargetSlug);
      expect(d2UnrepBlocked!.reason).toContain('soft-deleted and still restorable');
      const d2UnrepPreview = await selectPurgeCandidates(engine, 72);
      expect(d2UnrepPreview.phantom_derived_live_targets).toContain(d2SoftTargetSlug);
      const d2UnrepConsent = purgeConsentRequest(
        d2UnrepPreview.count, 72, false, [], false, 0, d2UnrepPreview.sync_unreviewed, [],
        d2UnrepPreview.phantom_residue_unreviewed ?? 0, d2UnrepPreview.phantom_derived_live_targets ?? [],
      );
      expect(d2UnrepConsent.what).toContain(d2SoftTargetSlug);
      expect(d2UnrepConsent.user_message).toContain('soft-deleted and still restorable');
      await engine.executeRaw('DELETE FROM derivation_inputs WHERE derived_id = $1::text', [d2SoftTargetFact.id]);
      await purgeDeletedPagesCoordinated(engine, 72, { automatic: false, allowBulkPurge: true, only: p => p.source_id === sourceId && p.slug === d2SoftUnrepStubSlug });
    }
  }, 180_000);

  test('R196 NULL-visibility and NULL-source_markdown_slug disclosure: unrepointable derived targets stay disclosed', async () => {
    for (const { label, engine } of unmanagedTargets) {
      const sourceId = `r196null-${label}-${randomUUID().slice(0, 6)}`;
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $2, $3::jsonb)', [sourceId, sourceId, '{}']);

      // (i) private phantom with unlabelled canonical (t.frontmatter->>'visibility' IS NULL) MUST NOT drop out of warning!
      const privCanonSlug = 'people/privnull-example';
      const privStubSlug = 'privnull';
      await engine.putPage(privCanonSlug, {
        title: 'Privnull Example', type: 'person' as never, compiled_truth: '# Privnull Example\n\n' + fenceBlock('Private phantom claim on unlabelled canonical'), frontmatter: {}, timeline: '',
      }, { sourceId });
      await engine.putPage(privStubSlug, {
        title: 'privnull', type: 'person' as never, compiled_truth: '# privnull\n', frontmatter: { visibility: 'private' }, timeline: '',
      }, { sourceId });
      const privStub = (await engine.getPage(privStubSlug, { sourceId }))!;
      const [privFact] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, source_markdown_slug, row_num, confidence, visibility, source)
         VALUES ($1, $2, $3, $2, 1, 0.9, 'private', 'manual') RETURNING id`,
        [sourceId, privCanonSlug, 'Private phantom claim on unlabelled canonical'],
      );
      await engine.executeRaw(
        `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
         VALUES ('facts', $1::text, 'pages', $2::text, $3)`,
        [privFact.id, privStub.id, sourceId],
      );
      await engine.executeRaw(
        "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, $2, $3, 'rename')",
        [sourceId, privStubSlug, privCanonSlug],
      );
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [privStub.id]);

      //     (ii) fact with NULL source_markdown_slug linked by entity_slug MUST NOT drop out of warning!
      const nullSrcCanonSlug = 'people/nullsrc-example';
      const nullSrcStubSlug = 'nullsrc';
      await engine.putPage(nullSrcCanonSlug, {
        title: 'Nullsrc Example', type: 'person' as never, compiled_truth: '# Nullsrc Example\n', frontmatter: {}, timeline: '',
      }, { sourceId });
      await engine.putPage(nullSrcStubSlug, {
        title: 'nullsrc', type: 'person' as never, compiled_truth: '# nullsrc\n', frontmatter: {}, timeline: '',
      }, { sourceId });
      const nullSrcStub = (await engine.getPage(nullSrcStubSlug, { sourceId }))!;
      const [nullSrcFact] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, source_markdown_slug, row_num, confidence, visibility, source)
         VALUES ($1, $2, $3, NULL, NULL, 0.9, 'private', 'manual') RETURNING id`,
        [sourceId, nullSrcCanonSlug, 'Unfenced derived fact with null source_markdown_slug'],
      );
      await engine.executeRaw(
        `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
         VALUES ('facts', $1::text, 'pages', $2::text, $3)`,
        [nullSrcFact.id, nullSrcStub.id, sourceId],
      );
      await engine.executeRaw(
        "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, $2, $3, 'rename')",
        [sourceId, nullSrcStubSlug, nullSrcCanonSlug],
      );
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [nullSrcStub.id]);

      const nullAuto = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
      const privBlocked = nullAuto.blocked.find(b => b.slug === privStubSlug && b.code === 'phantom_redirect_residue_unreviewed');
      expect(privBlocked).toBeDefined();
      expect(privBlocked!.reason).toContain(privCanonSlug);
      const nullSrcBlocked = nullAuto.blocked.find(b => b.slug === nullSrcStubSlug && b.code === 'phantom_redirect_residue_unreviewed');
      expect(nullSrcBlocked).toBeDefined();
      expect(nullSrcBlocked!.reason).toContain(nullSrcCanonSlug);
      const nullPreview = await selectPurgeCandidates(engine, 72);
      expect(nullPreview.phantom_derived_live_targets).toContain(privCanonSlug);
      expect(nullPreview.phantom_derived_live_targets).toContain(nullSrcCanonSlug);
      await engine.executeRaw('DELETE FROM derivation_inputs WHERE derived_id = ANY($1::text[])', [[String(privFact.id), String(nullSrcFact.id)]]);
      await purgeDeletedPagesCoordinated(engine, 72, { automatic: false, allowBulkPurge: true, only: p => p.source_id === sourceId && (p.slug === privStubSlug || p.slug === nullSrcStubSlug) });
    }
  }, 180_000);

  test('R196 blocker 2: phantom residue hold survives canonical purge, gbrain repair aliases, and 30d stale checkpoint sweep, and cleans up on manual purge', async () => {
    for (const { label, engine } of unmanagedTargets) {
      const sourceId = `r196b2-${label}-${randomUUID().slice(0, 6)}`;
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $2, $3::jsonb)', [sourceId, sourceId, '{}']);
      // 2a. Legacy unmanaged phantom tombstone (only slug_aliases notes='rename', NO op_checkpoints row yet) + expired canonical
      await engine.putPage('people/canpurge-example', {
        title: 'Canpurge Example', type: 'person' as never, compiled_truth: '# Canpurge Example\n', frontmatter: {}, timeline: '',
      }, { sourceId });
      await engine.putPage('canpurge', {
        title: 'canpurge', type: 'person' as never, compiled_truth: '# canpurge\n', frontmatter: {}, timeline: '',
      }, { sourceId });
      const canon = (await engine.getPage('people/canpurge-example', { sourceId }))!;
      const stub = (await engine.getPage('canpurge', { sourceId }))!;
      await engine.putRawData('canpurge', 'test:durable', { important: 'must-survive-canonical-purge' }, { sourceId });
      await engine.executeRaw(
        "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, 'canpurge', 'people/canpurge-example', 'rename')",
        [sourceId],
      );
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id IN ($1, $2)", [canon.id, stub.id]);

      // Run 1: automatic purge purges expired canonical (deleting slug_aliases) while holding canpurge
      const run1 = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
      expect(run1.slugs).toContain('people/canpurge-example');
      expect(run1.slugs).not.toContain('canpurge');
      expect((await engine.executeRaw("SELECT 1 FROM slug_aliases WHERE source_id = $1 AND canonical_slug = 'people/canpurge-example'", [sourceId])).length).toBe(0);
      // Erasure invariant (#9146): purged canonical slug must NOT leak into op_checkpoints
      expect((await engine.executeRaw("SELECT 1 FROM op_checkpoints WHERE completed_keys::text LIKE '%canpurge-example%'")).length).toBe(0);

      // Stale checkpoint GC (30d) must NOT evict an open phantom-redirect-tombstone marker
      await engine.executeRaw("UPDATE op_checkpoints SET updated_at = now() - interval '30 days' WHERE op = 'phantom-redirect-tombstone'");
      await purgeStaleCheckpoints(engine, 7);

      // Run 2: automatic purge MUST STILL hold canpurge and preserve its raw_data even with slug_aliases gone!
      const run2 = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
      expect(run2.slugs).not.toContain('canpurge');
      expect(run2.blocked.some(b => b.slug === 'canpurge' && b.code === 'phantom_redirect_residue_unreviewed')).toBe(true);
      expect((await engine.executeRaw('SELECT 1 FROM raw_data WHERE page_id = $1', [stub.id])).length).toBe(1);

      // 2b. Legacy dangling alias removed by gbrain repair aliases MUST ALSO preserve the tombstone hold
      await engine.putPage('repstub', {
        title: 'repstub', type: 'person' as never, compiled_truth: '# repstub\n', frontmatter: {}, timeline: '',
      }, { sourceId });
      const repStub = (await engine.getPage('repstub', { sourceId }))!;
      await engine.putRawData('repstub', 'test:repair', { keep: true }, { sourceId });
      await engine.executeRaw(
        "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, 'repstub', 'people/already-gone-example', 'rename')",
        [sourceId],
      );
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [repStub.id]);
      const repairScope = await resolveRepairScope(engine, sourceId);
      const repairRes = await runRepair(makeCtx(engine, sourceId) as never, aliasesRepair, repairScope, { apply: true, explicit: true });
      expect(repairRes.applied).toBeGreaterThanOrEqual(1);
      expect((await engine.executeRaw("SELECT 1 FROM slug_aliases WHERE source_id = $1 AND alias_slug = 'repstub'", [sourceId])).length).toBe(0);
      const run3 = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
      expect(run3.slugs).not.toContain('repstub');
      expect(run3.blocked.some(b => b.slug === 'repstub' && b.code === 'phantom_redirect_residue_unreviewed')).toBe(true);
      expect((await engine.executeRaw('SELECT 1 FROM raw_data WHERE page_id = $1', [repStub.id])).length).toBe(1);

      // 2c. Consented manual purge removes both held tombstones AND immediately clears their op_checkpoints markers
      const manual = await purgeDeletedPagesCoordinated(engine, 72, { automatic: false, allowBulkPurge: true, only: p => p.source_id === sourceId });
      expect(manual.slugs).toContain('canpurge');
      expect(manual.slugs).toContain('repstub');
      expect((await engine.executeRaw(
        "SELECT 1 FROM op_checkpoints WHERE op = 'phantom-redirect-tombstone' AND fingerprint = ANY($1::text[])",
        [[String(stub.id), String(repStub.id)]],
      )).length).toBe(0);
    }
  }, 180_000);

  test('R196 blocker 3: canonical soft-deleted mid-redirect (missing before commit) aborts as drift without soft-deleting phantom or stranding links', async () => {
    for (const { label, engine } of unmanagedTargets) {
      const sourceId = `r196b3-${label}-${randomUUID().slice(0, 6)}`;
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $2, $3::jsonb)', [sourceId, sourceId, '{}']);
      const brainDir = join(root, `r196b3-${sourceId}`);
      const canonicalSlug = 'people/vanish-example';
      const phantomSlug = 'vanish';
      const referrerSlug = 'notes/vanish-referrer';
      mkdirSync(join(brainDir, 'people'), { recursive: true });
      writeFileSync(join(brainDir, 'people/vanish-example.md'), '---\ntype: person\ntitle: Vanish Example\n---\n\n# Vanish Example\n');
      writeFileSync(join(brainDir, 'vanish.md'), '---\ntype: person\ntitle: vanish\n---\n\n# vanish\n');
      await engine.putPage(canonicalSlug, {
        title: 'Vanish Example', type: 'person' as never, compiled_truth: '# Vanish Example\n', frontmatter: { type: 'person', title: 'Vanish Example' }, timeline: '', source_path: 'people/vanish-example.md',
      }, { sourceId });
      await engine.putPage(phantomSlug, {
        title: 'vanish', type: 'person' as never, compiled_truth: '# vanish\n', frontmatter: { type: 'person', title: 'vanish' }, timeline: '', source_path: 'vanish.md',
      }, { sourceId });
      await engine.putPage(referrerSlug, {
        title: 'Vanish Referrer', type: 'note' as never, compiled_truth: '# Vanish Referrer\nSee [[vanish]].\n', frontmatter: {}, timeline: '',
      }, { sourceId });
      const phantomPage = (await engine.getPage(phantomSlug, { sourceId }))!;
      const referrerPage = (await engine.getPage(referrerSlug, { sourceId }))!;
      await engine.executeRaw(
        `INSERT INTO links (from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'mentions', 'manual')`,
        [referrerPage.id, phantomPage.id],
      );

      // Soft-delete the canonical page right when tryRedirectPhantom calls engine.getPage(canonical) after resolvePhantomCanonical
      const origGetPage = engine.getPage;
      let vanished = false;
      engine.getPage = (async function (this: BrainEngine, slug: string, opts?: Parameters<BrainEngine['getPage']>[1]) {
        if (this === engine && slug === canonicalSlug && !vanished) {
          vanished = true;
          await engine.softDeletePage(canonicalSlug, { sourceId });
        }
        return origGetPage.call(this, slug, opts);
      }) as BrainEngine['getPage'];
      let res: Awaited<ReturnType<typeof tryRedirectPhantom>>;
      try {
        res = await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, () => tryRedirectPhantom(engine, phantomPage, sourceId, brainDir, false));
      } finally {
        engine.getPage = origGetPage;
      }
      expect(vanished).toBe(true);
      expect(res.outcome).toBe('drift');
      expect(await engine.getPage(phantomSlug, { sourceId })).not.toBeNull();
      expect(existsSync(join(brainDir, 'vanish.md'))).toBe(true);
      expect((await engine.executeRaw('SELECT 1 FROM links WHERE from_page_id = $1 AND to_page_id = $2', [referrerPage.id, phantomPage.id])).length).toBe(1);
    }
  }, 180_000);

  test('r4/p5 non-owner privilege contract: role omitting SELECT ON owner_only_marks resolves without 42501 on never-owner-only brain and fails closed once owner-only held', async () => {
    for (const { engine } of neverOwnerOnlyTargets) {
        const sourceId = 'default';
        await engine.putPage('people/clean-example', {
          title: 'Clean Example', type: 'person' as never, compiled_truth: '# Clean Example\n', frontmatter: {}, timeline: '',
        }, { sourceId });
        await engine.putPage('cleanstub', {
          title: 'cleanstub', type: 'person' as never, compiled_truth: '# cleanstub\n', frontmatter: {}, timeline: '',
        }, { sourceId });
        await engine.putPage('cleantomb', {
          title: 'cleantomb', type: 'person' as never, compiled_truth: '# cleantomb\n', frontmatter: {}, timeline: '',
        }, { sourceId });
        const cleanStub = (await engine.getPage('cleanstub', { sourceId }))!;
        const cleanTomb = (await engine.getPage('cleantomb', { sourceId }))!;
        await engine.executeRaw(
          "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, 'cleantomb', 'people/clean-example', 'rename')",
          [sourceId],
        );
        await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [cleanTomb.id]);

        // Brain has NEVER held owner-only data
        const [{ held: heldBefore }] = await engine.executeRaw<{ held: boolean }>('SELECT gbrain_owner_only_lineage() AS held');
        expect(heldBefore).toBe(false);

        const role = `gbrain_no_oom_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
        await engine.transaction(async tx => {
          await tx.executeRaw(`CREATE ROLE "${role}" NOSUPERUSER NOBYPASSRLS`);
          await tx.executeRaw(`GRANT USAGE ON SCHEMA public TO "${role}"`);
          await tx.executeRaw(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO "${role}"`);
          await tx.executeRaw(`REVOKE ALL PRIVILEGES ON TABLE owner_only_marks FROM "${role}"`);
          // Grant permissive read policies on pages/sources so the role can read pages while STILL lacking SELECT on owner_only_marks
          await tx.executeRaw(`CREATE POLICY "p_${role}_pages" ON pages FOR SELECT TO "${role}" USING (true)`);
          await tx.executeRaw(`CREATE POLICY "p_${role}_sources" ON sources FOR SELECT TO "${role}" USING (true)`);
          await tx.executeRaw(`SET LOCAL ROLE "${role}"`);

          // Subcase A (never-owner-only brain, NOBYPASSRLS omitting SELECT ON owner_only_marks): MUST resolve without 42501!
          await expect(readPhantomResidueTombstones(tx, 72)).resolves.toBeInstanceOf(Array);
          await expect(isPhantomResidueTombstone(tx, cleanTomb.id)).resolves.toEqual(expect.any(Boolean));
          await expect(phantomHasUnmovedRows(tx, cleanStub.id, sourceId, 'cleanstub')).resolves.toEqual(expect.any(Boolean));

          // Subcase A2 (never-owner-only brain, BYPASSRLS still omitting SELECT ON owner_only_marks): exact false (zero 42501, zero false positive)!
          await tx.executeRaw('RESET ROLE');
          const bypassRole = `gbrain_no_oom_br_${randomUUID().replaceAll('-', '').slice(0, 8)}`;
          await tx.executeRaw(`CREATE ROLE "${bypassRole}" NOSUPERUSER BYPASSRLS`);
          await tx.executeRaw(`GRANT USAGE ON SCHEMA public TO "${bypassRole}"`);
          await tx.executeRaw(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO "${bypassRole}"`);
          await tx.executeRaw(`REVOKE ALL PRIVILEGES ON TABLE owner_only_marks FROM "${bypassRole}"`);
          await tx.executeRaw(`SET LOCAL ROLE "${bypassRole}"`);
          expect(await phantomHasUnmovedRows(tx, cleanStub.id, sourceId, 'cleanstub')).toBe(false);
          expect(await isPhantomResidueTombstone(tx, cleanTomb.id)).toBe(false);
          expect((await readPhantomResidueTombstones(tx, 72)).some(r => r.id === cleanTomb.id)).toBe(false);

          // Subcase B (brain HAS held owner-only data): both roles STILL resolve without 42501 AND fail closed!
          await tx.executeRaw('RESET ROLE');
          await tx.executeRaw('SELECT gbrain_owner_only_hold()');
          for (const checkRole of [role, bypassRole]) {
            await tx.executeRaw(`SET LOCAL ROLE "${checkRole}"`);
            expect(await phantomHasUnmovedRows(tx, cleanStub.id, sourceId, 'cleanstub')).toBe(true);
            expect(await isPhantomResidueTombstone(tx, cleanTomb.id)).toBe(true);
            const heldList = await readPhantomResidueTombstones(tx, 72);
            expect(heldList.some(r => r.id === cleanTomb.id)).toBe(true);
            await tx.executeRaw('RESET ROLE');
          }

          await tx.executeRaw(`DROP POLICY "p_${role}_pages" ON pages`);
          await tx.executeRaw(`DROP POLICY "p_${role}_sources" ON sources`);
          for (const cleanupRole of [role, bypassRole]) {
            await tx.executeRaw(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM "${cleanupRole}"`);
            await tx.executeRaw(`REVOKE USAGE ON SCHEMA public FROM "${cleanupRole}"`);
            await tx.executeRaw(`DROP ROLE "${cleanupRole}"`);
          }
        });
    }
  }, 180_000);
});

for (const backend of backends) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`managed phantom redirect, destructive boundary races & retention purge hold (${backend})`, () => {
    const pairs = ['yara', 'zain', 'alba', 'cyrus', 'daria', 'emil', 'farah', 'gavin', 'hana', 'ivan', 'juno', 'kora', 'liam', 'maya', 'nico', 'omar', 'pola', 'quinn', 'rory', 'sara', 'tara'] as const;
    const setup = ({ root: repoDir }: { root: string }) => {
      mkdirSync(join(repoDir, 'people'), { recursive: true });
      git(repoDir, 'init', '-q');
      for (const name of pairs) {
        writeFileSync(join(repoDir, `people/${name}-example.md`), `---\ntype: person\ntitle: ${name}-example\n---\n\n# ${name}-example\n`);
        if (name === 'omar') {
          writeFileSync(join(repoDir, 'omar.md'), `---\ntype: person\ntitle: omar\n---\n\n# omar\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n| 1 | Managed redirect claim stays active after purge | fact | 0.9 | private | high | 2026-01-01 |  | manual |  |\n<!--- gbrain:facts:end -->\n`);
        } else if (name === 'quinn' || name === 'rory' || name === 'tara') {
          const claim = name === 'quinn'
            ? 'Legacy managed phantom claim survives manual purge'
            : name === 'rory'
              ? 'Legacy managed non-rename alias claim survives auto purge'
              : 'Legacy managed soft-deleted canonical claim survives manual purge';
          writeFileSync(join(repoDir, `people/${name}-example.md`), `---\ntype: person\ntitle: ${name}-example\n---\n\n# ${name}-example\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n| 1 | ${claim} | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |\n<!--- gbrain:facts:end -->\n`);
          writeFileSync(join(repoDir, `${name}.md`), `---\ntype: person\ntitle: ${name}\n---\n\n# ${name}\n`);
        } else {
          writeFileSync(join(repoDir, `${name}.md`), `---\ntype: person\ntitle: ${name}\n---\n\n# ${name}\n`);
        }
      }
      commitAll(repoDir, 'seed stubs and canonicals');
    };

    test('protects bound/slug-only attachments, blocks preparePhantomDelete & purge boundary races, holds pre-existing stranded tombstones, and preserves bare redirects & user deletes', async () => {
      let isolatedPgUrl: string | undefined;
      await managedBrain(async ({ engine, root: repoDir }) => {
      await withEnv({ GBRAIN_AUDIT_DIR: auditDir }, async () => {
        const sourceId = 'default';
        await performManagedSync(engine, { sourceId, noPull: true, noEmbed: true, noExtract: true });

        // 1. Bound attachment on yara -> kept through redirect and coordinated purge
        const yaraDoc = join(root, `yara-${backend}-${randomUUID().slice(0, 6)}.pdf`);
        writeFileSync(yaraDoc, 'yara-contract-bytes');
        await operationsByName.file_upload!.handler(makeCtx(engine, sourceId) as never, { path: yaraDoc, page_slug: 'yara' });

        // 2. Slug-only attachment (page_id IS NULL) on zain -> kept through redirect and coordinated purge
        await engine.executeRaw(
          "INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, metadata) VALUES ($1, 'zain', NULL, 'zain.pdf', $2, 'hz', '{}'::jsonb)",
          [sourceId, `${sourceId}/zain/zain.pdf`],
        );

        // 3. Bare stub alba -> still redirected cleanly!
        expect((await tryRedirectPhantom(engine, (await engine.getPage('yara', { sourceId }))!, sourceId, repoDir, false)).outcome).toBe('not_phantom');
        expect((await tryRedirectPhantom(engine, (await engine.getPage('zain', { sourceId }))!, sourceId, repoDir, false)).outcome).toBe('not_phantom');
        expect(await tryRedirectPhantom(engine, (await engine.getPage('alba', { sourceId }))!, sourceId, repoDir, false))
          .toMatchObject({ outcome: 'redirected', canonical: 'people/alba-example' });

        await purgeDeletedPagesCoordinated(engine, 0, { allowBulkPurge: true });
        expect(await engine.getPage('yara', { sourceId })).not.toBeNull();
        expect(existsSync(join(repoDir, 'yara.md'))).toBe(true);
        expect((await engine.executeRaw('SELECT 1 FROM files WHERE source_id = $1 AND page_slug = $2', [sourceId, 'yara'])).length).toBe(1);
        expect(await engine.getPage('zain', { sourceId })).not.toBeNull();
        expect(existsSync(join(repoDir, 'zain.md'))).toBe(true);
        expect((await engine.executeRaw('SELECT 1 FROM files WHERE source_id = $1 AND page_slug = $2', [sourceId, 'zain'])).length).toBe(1);
        expect(await engine.getPage('alba', { sourceId })).toBeNull();
        expect(existsSync(join(repoDir, 'alba.md'))).toBe(false);

        // 4. Managed preparePhantomDelete destructive boundary: attachment uploaded AFTER merge commits, BEFORE delete runs
        const authority = (await maintenancePreflight(engine, sourceId))!;
        const cyrusTarget = (await engine.readPageSnapshot('people/cyrus-example', { sourceId }))!;
        const cyrusStub = (await engine.readPageSnapshot('cyrus', { sourceId }))!;
        await submitMaintenanceIntent(engine, authority, 'people/cyrus-example', {
          kind: 'managed_maintenance_phantom_merge',
          expected_revision: cyrusTarget.revision,
          content: '---\ntype: person\ntitle: cyrus-example\n---\n\n# cyrus-example\n',
          phantom_slug: 'cyrus',
          phantom_page_id: cyrusStub.page.id,
          phantom_revision: cyrusStub.revision,
          row_map: [],
        });

        const cyrusDoc = join(root, `cyrus-${backend}-${randomUUID().slice(0, 6)}.pdf`);
        writeFileSync(cyrusDoc, 'cyrus-race-bytes');
        await operationsByName.file_upload!.handler(makeCtx(engine, sourceId) as never, { path: cyrusDoc, page_slug: 'cyrus' });
        expect((await engine.readPageSnapshot('cyrus', { sourceId }))!.revision).toBe(cyrusStub.revision);

        await expect(submitMaintenanceIntent(engine, authority, 'cyrus', {
          kind: 'managed_maintenance_phantom_delete',
          expected_revision: cyrusStub.revision,
          canonical_slug: 'people/cyrus-example',
        })).rejects.toThrow(/unmoved data|revision_conflict/i);
        expect(await engine.getPage('cyrus', { sourceId })).not.toBeNull();
        expect(existsSync(join(repoDir, 'cyrus.md'))).toBe(true);

        // 5. Managed preparePhantomDelete destructive boundary for raw_data on daria
        const dariaTarget = (await engine.readPageSnapshot('people/daria-example', { sourceId }))!;
        const dariaStub = (await engine.readPageSnapshot('daria', { sourceId }))!;
        await submitMaintenanceIntent(engine, authority, 'people/daria-example', {
          kind: 'managed_maintenance_phantom_merge',
          expected_revision: dariaTarget.revision,
          content: '---\ntype: person\ntitle: daria-example\n---\n\n# daria-example\n',
          phantom_slug: 'daria',
          phantom_page_id: dariaStub.page.id,
          phantom_revision: dariaStub.revision,
          row_map: [],
        });
        await engine.putRawData('daria', 'enrich:race', { score: 42 }, { sourceId });
        expect((await engine.readPageSnapshot('daria', { sourceId }))!.revision).toBe(dariaStub.revision);
        await expect(submitMaintenanceIntent(engine, authority, 'daria', {
          kind: 'managed_maintenance_phantom_delete',
          expected_revision: dariaStub.revision,
          canonical_slug: 'people/daria-example',
        })).rejects.toThrow(/unmoved data|revision_conflict/i);
        expect(await engine.getPage('daria', { sourceId })).not.toBeNull();
        // red-team#2: aborted managed preparePhantomDelete leaves ZERO slug_aliases / slug_rename_history rows on both engines!
        expect((await engine.executeRaw('SELECT 1 FROM slug_aliases WHERE source_id = $1 AND alias_slug IN ($2, $3)', [sourceId, 'cyrus', 'daria'])).length).toBe(0);
        expect((await engine.executeRaw('SELECT 1 FROM slug_rename_history WHERE source_id = $1 AND old_slug IN ($2, $3)', [sourceId, 'cyrus', 'daria'])).length).toBe(0);

        // 6. Managed retention-window automatic purge hold + destructive boundary check + read-only preview + restore:
        //    farah: pre-existing stranded phantom tombstone (files + raw_data) -> HELD by automatic purge
        //    hana:  bare phantom tombstone that gains residue AFTER selection right at validate(tx) boundary -> HELD by automatic purge
        //    gavin: intentional user delete with raw_data -> PURGED normally
        expect((await tryRedirectPhantom(engine, (await engine.getPage('farah', { sourceId }))!, sourceId, repoDir, false)).outcome).toBe('redirected');
        expect((await tryRedirectPhantom(engine, (await engine.getPage('hana', { sourceId }))!, sourceId, repoDir, false)).outcome).toBe('redirected');
        const farahRow = (await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id=$1 AND slug=$2', [sourceId, 'farah']))[0]!;
        const hanaRow = (await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id=$1 AND slug=$2', [sourceId, 'hana']))[0]!;
        const gavinSnap = (await engine.readPageSnapshot('gavin', { sourceId }))!;
        await engine.putRawData('gavin', 'enrich:gavin', { ok: true }, { sourceId });
        await submitPageMutation(makeCtx(engine, sourceId) as never, {
          operation: 'delete_page',
          params: { slug: 'gavin', source_id: sourceId, expected_revision: gavinSnap.revision, request_id: randomUUID() },
        });

        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw(
          "INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, metadata) VALUES ($1, 'farah', $2, 'stranded.pdf', $3, 'hf', '{}'::jsonb)",
          [sourceId, farahRow.id, `${sourceId}/farah/stranded.pdf`],
        );
        await engine.executeRaw("INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'enrich:farah', '{}'::jsonb)", [farahRow.id]);
        await engine.executeRaw(
          "UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE source_id = $1 AND slug IN ('farah', 'gavin', 'hana')",
          [sourceId],
        );
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

        // Also test managed destructive purge boundary: direct automatic_retention delete_page on hana AFTER inserting residue post-selection
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw("INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'late:hana', '{}'::jsonb)", [hanaRow.id]);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const hanaSnap = (await engine.readPageSnapshot('hana', { sourceId, includeDeleted: true }))!;
        const hanaReqId = randomUUID();
        let hanaErr: unknown;
        try {
          await submitPageMutation(makeCtx(engine, sourceId) as never, {
            operation: 'delete_page',
            params: { slug: 'hana', source_id: sourceId, purge: true, retention: true, automatic_retention: true, expected_revision: hanaSnap.revision, request_id: hanaReqId },
          });
        } catch (err) {
          hanaErr = err;
        }
        expect(hanaErr).toBeDefined();
        expect(String(hanaErr)).toMatch(/phantom-redirect tombstone holds unmoved data/i);
        // red-team#4: deletePagePurgeHooks refusal fix.argv must NOT include invalid --source flag rejected by STRICT_SUBCOMMANDS['pages purge-deleted']
        const hooks = deletePagePurgeHooks(engine, { id: '1', source_id: sourceId, slug: 'hana', worktree_id: null, authority: {} } as never, {
          needles: [], sweep: { targets: [], pendingAtScan: [], ceiling: null, scanned: 0, complete: true, watermark: null, batch: 1 },
          slugIndex: 'valid', retention: true, automaticPhantomPageId: hanaRow.id, derivedSlugs: [],
        });
        let hookErr: unknown;
        try { await hooks.validate!(engine); } catch (e) { hookErr = e; }
        expect((hookErr as { detail?: string })?.detail).toBe('phantom_redirect_residue_unreviewed');
        expect((hookErr as { fix?: { argv?: string[] } })?.fix?.argv).toEqual(['gbrain', 'pages', 'purge-deleted', '--dry-run', '--json']);
        expect((await engine.executeRaw('SELECT 1 FROM pages WHERE id=$1 AND deleted_at IS NOT NULL', [hanaRow.id])).length).toBe(1);
        expect((await engine.executeRaw('SELECT 1 FROM raw_data WHERE page_id=$1', [hanaRow.id])).length).toBe(1);

        // specialist-batched#1: runCoordinatedPurgeWaves classifies post-selection PHANTOM_RESIDUE_HELD_CODE as held with failed=0 (not parked)
        expect((await tryRedirectPhantom(engine, (await engine.getPage('juno', { sourceId }))!, sourceId, repoDir, false)).outcome).toBe('redirected');
        const junoRow = (await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id=$1 AND slug=$2', [sourceId, 'juno']))[0]!;
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id = $1", [junoRow.id]);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const origReadSnap = engine.readPageSnapshot;
        let injectedManagedWave = false;
        engine.readPageSnapshot = (async function (this: BrainEngine, slug: string, opts?: Parameters<BrainEngine['readPageSnapshot']>[1]) {
          if (this === engine && !injectedManagedWave && slug === 'juno' && opts?.includeDeleted) {
            injectedManagedWave = true;
            await engine.executeRaw("INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'late:wave', '{}'::jsonb)", [junoRow.id]);
          }
          return origReadSnap.call(this, slug, opts);
        }) as BrainEngine['readPageSnapshot'];
        let waveRes: Awaited<ReturnType<typeof purgeDeletedPagesCoordinated>>;
        try {
          waveRes = await purgeDeletedPagesCoordinated(engine, 72, {
            automatic: true,
            allowBulkPurge: true,
            only: p => p.source_id === sourceId && p.slug === 'juno',
          });
        } finally {
          engine.readPageSnapshot = origReadSnap;
        }
        expect(injectedManagedWave).toBe(true);
        expect(waveRes.failed).toBe(0);
        expect(waveRes.count).toBe(0);
        // farah + hana held at selection (2) + juno classified as held at runCoordinatedPurgeWaves validate(tx) (1) = 3
        expect(waveRes.phantom_residue_held).toBe(3);
        expect(waveRes.blocked).toContainEqual(expect.objectContaining({ source_id: sourceId, slug: 'juno', code: 'phantom_redirect_residue_unreviewed' }));
        expect((await engine.executeRaw('SELECT 1 FROM pages WHERE id=$1 AND deleted_at IS NOT NULL', [junoRow.id])).length).toBe(1);
        expect((await engine.executeRaw('SELECT 1 FROM raw_data WHERE page_id=$1', [junoRow.id])).length).toBe(1);

        const managedAutoPurge = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
        expect(managedAutoPurge.failed).toBe(0);
        expect(managedAutoPurge.phantom_residue_held).toBe(3);
        expect(purgePhaseStatus(managedAutoPurge)).toBe('warn');
        expect(managedAutoPurge.blocked).toContainEqual(expect.objectContaining({ source_id: sourceId, slug: 'juno', code: 'phantom_redirect_residue_unreviewed' }));
        expect(managedAutoPurge.blocked).toContainEqual(expect.objectContaining({ source_id: sourceId, slug: 'farah', code: 'phantom_redirect_residue_unreviewed' }));
        expect(managedAutoPurge.blocked).toContainEqual(expect.objectContaining({ source_id: sourceId, slug: 'hana', code: 'phantom_redirect_residue_unreviewed' }));
        expect(managedAutoPurge.slugs).toEqual(['gavin']);
        expect((await engine.executeRaw('SELECT 1 FROM pages WHERE id=$1 AND deleted_at IS NOT NULL', [farahRow.id])).length).toBe(1);
        expect((await engine.executeRaw('SELECT 1 FROM files WHERE page_id=$1', [farahRow.id])).length).toBe(1);
        expect((await engine.executeRaw('SELECT 1 FROM raw_data WHERE page_id=$1', [farahRow.id])).length).toBe(1);

        // p3/specialist-batched#1: preparePhantomMerge.validate(tx) rejects with revision_conflict when residue arrives before merge commits,
        // and redirectManagedPhantom returns drift without submitting managed_maintenance_phantom_delete when residue arrives right after merge!
        const koraTarget = (await engine.readPageSnapshot('people/kora-example', { sourceId }))!;
        const koraStub = (await engine.readPageSnapshot('kora', { sourceId }))!;
        await engine.putRawData('kora', 'race:pre-merge', { score: 7 }, { sourceId });
        await expect(submitMaintenanceIntent(engine, authority, 'people/kora-example', {
          kind: 'managed_maintenance_phantom_merge',
          expected_revision: koraTarget.revision,
          content: '---\ntype: person\ntitle: kora-example\n---\n\n# kora-example\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n| 1 | Should never merge | fact | 1.0 | private | high | 2025-01-01 |  | note |  |\n<!--- gbrain:facts:end -->\n',
          phantom_slug: 'kora',
          phantom_page_id: koraStub.page.id,
          phantom_revision: koraStub.revision,
          row_map: [],
        })).rejects.toThrow(/revision_conflict|phantom page changed/i);
        expect((await engine.getPage('people/kora-example', { sourceId }))?.compiled_truth).not.toContain('Should never merge');
        expect(await engine.getPage('kora', { sourceId })).not.toBeNull();

        const liamPage = (await engine.getPage('liam', { sourceId }))!;
        const origSnapForLiam = engine.readPageSnapshot;
        let liamReads = 0;
        let injectedAfterMerge = false;
        engine.readPageSnapshot = (async function (this: BrainEngine, slug: string, opts?: Parameters<BrainEngine['readPageSnapshot']>[1]) {
          if (this === engine && slug === 'liam' && !opts?.includeDeleted) {
            liamReads++;
            // Call 1: initial read in redirectManagedPhantom; Call 2: preparePhantomMerge precheck (validate(tx) uses tx !== engine);
            // Call 3 is redirectManagedPhantom's post-merge read right before line 69's phantomHasResidue check!
            if (liamReads === 3 && !injectedAfterMerge) {
              injectedAfterMerge = true;
              await engine.putRawData('liam', 'race:post-merge', { keep: true }, { sourceId });
            }
          }
          return origSnapForLiam.call(this, slug, opts);
        }) as BrainEngine['readPageSnapshot'];
        let liamRes: Awaited<ReturnType<typeof tryRedirectPhantom>>;
        try {
          liamRes = await tryRedirectPhantom(engine, liamPage, sourceId, repoDir, false);
        } finally {
          engine.readPageSnapshot = origSnapForLiam;
        }
        expect(injectedAfterMerge).toBe(true);
        expect(liamRes.outcome).toBe('drift');
        expect(await engine.getPage('liam', { sourceId })).not.toBeNull();
        expect(existsSync(join(repoDir, 'liam.md'))).toBe(true);

        // r4/specialist#1 (CRITICAL): post-merge residue abort on a managed phantom preserves fact_withdrawals on the surviving phantom!
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw(
          "INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ($1, 'private', 'maya', gbrain_fact_fingerprint('Forgotten Maya secret'))",
          [sourceId],
        );
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        expect(await isFactWithdrawn(engine, sourceId, 'private', 'Forgotten Maya secret', 'maya')).toBe(true);
        const mayaPage = (await engine.getPage('maya', { sourceId }))!;
        const origSnapMaya = engine.readPageSnapshot;
        let mayaReads = 0;
        let injectedMaya = false;
        engine.readPageSnapshot = (async function (this: BrainEngine, slug: string, opts?: Parameters<BrainEngine['readPageSnapshot']>[1]) {
          if (this === engine && slug === 'maya' && !opts?.includeDeleted) {
            mayaReads++;
            if (mayaReads === 3 && !injectedMaya) {
              injectedMaya = true;
              await engine.putRawData('maya', 'race:post-merge-wd', { keep: true }, { sourceId });
            }
          }
          return origSnapMaya.call(this, slug, opts);
        }) as BrainEngine['readPageSnapshot'];
        let mayaRes: Awaited<ReturnType<typeof tryRedirectPhantom>>;
        try {
          mayaRes = await tryRedirectPhantom(engine, mayaPage, sourceId, repoDir, false);
        } finally {
          engine.readPageSnapshot = origSnapMaya;
        }
        expect(injectedMaya).toBe(true);
        expect(mayaRes.outcome).toBe('drift');
        expect(await isFactWithdrawn(engine, sourceId, 'private', 'Forgotten Maya secret', 'maya')).toBe(true);
        expect(await isFactWithdrawn(engine, sourceId, 'private', 'Forgotten Maya secret', 'people/maya-example')).toBe(true);

        // r4/red-team#4: transient non-revision-advancing residue race returns drift (not thrown error) AND clears cleanly on retry after residue is removed!
        const nicoPage = (await engine.getPage('nico', { sourceId }))!;
        const origSnapNico = engine.readPageSnapshot;
        let nicoReads = 0;
        let injectedNico = false;
        engine.readPageSnapshot = (async function (this: BrainEngine, slug: string, opts?: Parameters<BrainEngine['readPageSnapshot']>[1]) {
          if (this === engine && slug === 'nico' && !opts?.includeDeleted) {
            nicoReads++;
            // Call 2 is preparePhantomMerge's unlocked precheck: inject raw_data right before it so merge conflicts on deterministic requestId!
            if (nicoReads === 2 && !injectedNico) {
              injectedNico = true;
              await engine.putRawData('nico', 'race:transient', { tmp: true }, { sourceId });
            }
          }
          return origSnapNico.call(this, slug, opts);
        }) as BrainEngine['readPageSnapshot'];
        let nicoRes1: Awaited<ReturnType<typeof tryRedirectPhantom>>;
        try {
          nicoRes1 = await tryRedirectPhantom(engine, nicoPage, sourceId, repoDir, false);
        } finally {
          engine.readPageSnapshot = origSnapNico;
        }
        expect(injectedNico).toBe(true);
        expect(nicoRes1.outcome).toBe('drift');
        // Clear transient residue; next redirect must NOT remain poisoned by the cached deterministic conflict receipt!
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw('DELETE FROM raw_data WHERE page_id = $1', [nicoPage.id]);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const nicoRes2 = await tryRedirectPhantom(engine, (await engine.getPage('nico', { sourceId }))!, sourceId, repoDir, false);
        expect(nicoRes2.outcome).toBe('redirected');
        expect(await engine.getPage('nico', { sourceId })).toBeNull();

        // p3/red-team#4: deferred automatic purge whose real coordinator receipt ended in revision_conflict for phantom residue reconciles as a hold (failed=0), not managed_purge_failed!
        const hanaPrincipal = await requestPrincipalForContext(makeCtx(engine, sourceId) as never);
        await deferDreamWrite(engine, { phase: 'purge', sourceId, subject: `${sourceId}/hana`, requestId: hanaReqId, principal: hanaPrincipal });
        const deferredAutoPurge = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
        expect(deferredAutoPurge.failed).toBe(0);
        expect(deferredAutoPurge.error).toBeUndefined();
        expect(deferredAutoPurge.phantom_residue_held).toBe(3);

        // Read-only dry-run preview distinguishes recoverable tombstones (farah, hana, juno) from already-purged (gavin, alba) and includes phantom_residue_pages!
        const managedPreview = JSON.parse(await runPagesCli(engine, ['purge-deleted', '--older-than', '72h', '--dry-run', '--json']));
        expect(managedPreview.phantom_residue_unreviewed).toBe(3);
        expect(managedPreview.phantom_residue_pages).toContainEqual({ source_id: sourceId, slug: 'farah' });
        expect(managedPreview.phantom_residue_pages).toContainEqual({ source_id: sourceId, slug: 'hana' });
        expect(managedPreview.phantom_residue_pages).toContainEqual({ source_id: sourceId, slug: 'juno' });
        expect(managedPreview.slugs.sort()).toEqual(['farah', 'hana', 'juno']);

        // Restoring farah recovers page + rows and prevents re-deletion!
        const farahDeletedSnap = (await engine.readPageSnapshot('farah', { sourceId, includeDeleted: true }))!;
        await submitPageMutation(makeCtx(engine, sourceId) as never, {
          operation: 'restore_page',
          params: { slug: 'farah', source_id: sourceId, expected_revision: farahDeletedSnap.revision, request_id: randomUUID() },
        });
        expect(await engine.getPage('farah', { sourceId })).not.toBeNull();
        expect(existsSync(join(repoDir, 'farah.md'))).toBe(true);
        expect((await tryRedirectPhantom(engine, (await engine.getPage('farah', { sourceId }))!, sourceId, repoDir, false)).outcome).toBe('not_phantom');

        // 6b. R196 blockers 1 & 2 on managed brains:
        //  - omar: managed redirect repoints derivation_inputs so 72h automatic purge keeps canonical moved fact active
        //  - pola: managed phantom tombstone with raw_data stays held after canonical purge AND receipt compaction
        const omarCanon = (await engine.getPage('people/omar-example', { sourceId }))!;
        const omarStub = (await engine.getPage('omar', { sourceId }))!;
        const omarClaim = 'Managed redirect claim stays active after purge';
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        const [omarFact] = await engine.executeRaw<{ id: number }>(
          `SELECT id FROM facts WHERE source_id = $1 AND source_markdown_slug = 'omar' AND row_num = 1`,
          [sourceId],
        );
        expect(omarFact).toBeDefined();
        await engine.executeRaw(
          `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
           VALUES ('facts', $1::text, 'pages', $2::text, $3)`,
          [omarFact.id, omarStub.id, sourceId],
        );
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const omarRes = await tryRedirectPhantom(engine, (await engine.getPage('omar', { sourceId }))!, sourceId, repoDir, false);
        expect(omarRes.outcome).toBe('redirected');
        expect((await engine.executeRaw(
          `SELECT 1 FROM derivation_inputs WHERE derived_table = 'facts' AND derived_id = $1::text AND input_table = 'pages' AND input_id = $2::text`,
          [omarFact.id, omarCanon.id],
        )).length).toBe(1);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [omarStub.id]);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const omarPurge = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
        expect(omarPurge.slugs).toContain('omar');
        const [omarFactAfter] = await engine.executeRaw<{ source_markdown_slug: string; expired_at: string | null }>(
          'SELECT source_markdown_slug, expired_at FROM facts WHERE id = $1',
          [omarFact.id],
        );
        expect(omarFactAfter.source_markdown_slug).toBe('people/omar-example');
        expect(omarFactAfter.expired_at).toBeNull();

        // pola: redirect cleanly, attach late raw_data to the tombstone, purge canonical, compact phantom-delete receipt, then auto-purge -> pola MUST stay held!
        const polaStub = (await engine.getPage('pola', { sourceId }))!;
        const polaCanon = (await engine.getPage('people/pola-example', { sourceId }))!;
        const polaRes = await tryRedirectPhantom(engine, polaStub, sourceId, repoDir, false);
        expect(polaRes.outcome).toBe('redirected');
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw(`INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'managed:durable', '{"hold":true}'::jsonb)`, [polaStub.id]);
        await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [polaStub.id]);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const polaCanonSnap = (await engine.readPageSnapshot('people/pola-example', { sourceId }))!;
        await submitPageMutation(makeCtx(engine, sourceId) as never, {
          operation: 'delete_page',
          params: { slug: 'people/pola-example', source_id: sourceId, purge: true, expected_revision: polaCanonSnap.revision, request_id: randomUUID() },
        });
        expect((await engine.executeRaw("SELECT 1 FROM slug_aliases WHERE source_id = $1 AND canonical_slug = 'people/pola-example'", [sourceId])).length).toBe(0);
        // Also simulate a legacy tombstone whose checkpoint did not exist before receipt compaction: drop checkpoint, compact receipt, confirm compaction preserves marker!
        const [polaReq] = await engine.executeRaw<Record<string, unknown>>(
          `SELECT * FROM persistence_requests WHERE source_id = $1 AND slug = 'pola' AND page_id = $2 AND state = 'committed' AND intent->>'kind' = 'managed_maintenance_phantom_delete' LIMIT 1`,
          [sourceId, polaStub.id],
        );
        expect(polaReq).toBeDefined();
        await engine.executeRaw("DELETE FROM op_checkpoints WHERE op = 'phantom-redirect-tombstone' AND fingerprint = $1", [String(polaStub.id)]);
        await compactReceipt(engine, polaReq as never, { states: ['committed'] });
        const polaAutoPurge = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
        expect(polaAutoPurge.slugs).not.toContain('pola');
        expect(polaAutoPurge.blocked.some(b => b.slug === 'pola' && b.code === 'phantom_redirect_residue_unreviewed')).toBe(true);
        expect((await engine.executeRaw('SELECT 1 FROM raw_data WHERE page_id = $1', [polaStub.id])).length).toBe(1);
        expect(polaCanon.id).toBeGreaterThan(0);

        // quinn (Blocker C managed): legacy already-redirected phantom tombstone with stale derivation_inputs edge to people/quinn-example's moved fact:
        // direct manual --yes purge MUST repoint the edge before derived walk so quinn-example keeps its fact active in DB + file with 0 fact_purges!
        const quinnStub = (await engine.getPage('quinn', { sourceId }))!;
        const quinnCanon = (await engine.getPage('people/quinn-example', { sourceId }))!;
        const quinnClaim = 'Legacy managed phantom claim survives manual purge';
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        let [quinnFact] = await engine.executeRaw<{ id: number }>(
          `SELECT id FROM facts WHERE source_id = $1 AND source_markdown_slug = 'people/quinn-example' AND row_num = 1`,
          [sourceId],
        );
        if (!quinnFact) {
          [quinnFact] = await engine.executeRaw<{ id: number }>(
            `INSERT INTO facts (source_id, entity_slug, source_markdown_slug, row_num, fact, kind, visibility, source)
             VALUES ($1, 'people/quinn-example', 'people/quinn-example', 1, $2, 'fact', 'world', 'manual') RETURNING id`,
            [sourceId, quinnClaim],
          );
        }
        await engine.executeRaw(
          `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
           VALUES ('facts', $1::text, 'pages', $2::text, $3)`,
          [quinnFact.id, quinnStub.id, sourceId],
        );
        await engine.executeRaw(
          "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, 'quinn', 'people/quinn-example', 'rename')",
          [sourceId],
        );
        await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [quinnStub.id]);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

        const quinnManualPurge = await purgeDeletedPagesCoordinated(engine, 72, { automatic: false, allowBulkPurge: true, only: p => p.slug === 'quinn' });
        expect(quinnManualPurge.slugs).toContain('quinn');
        const [quinnFactAfter] = await engine.executeRaw<{ row_num: number | null; expired_at: string | null }>(
          'SELECT row_num, expired_at FROM facts WHERE id = $1',
          [quinnFact.id],
        );
        expect(quinnFactAfter.expired_at).toBeNull();
        expect(quinnFactAfter.row_num).toBe(1);
        expect((await engine.getPage('people/quinn-example', { sourceId }))!.compiled_truth).toContain(quinnClaim);
        expect(readFileSync(join(repoDir, 'people/quinn-example.md'), 'utf-8')).toContain(quinnClaim);
        expect((await engine.executeRaw('SELECT 1 FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)', [sourceId, quinnClaim])).length).toBe(0);
        expect((await engine.executeRaw(
          `SELECT 1 FROM derivation_inputs WHERE derived_table = 'facts' AND derived_id = $1::text AND input_table = 'pages' AND input_id = $2::text`,
          [quinnFact.id, quinnCanon.id],
        )).length).toBe(1);

        // rory (D1 managed): pre-existing frontmatter_slug_line alias + stale derivation_inputs -> auto purge repoints & preserves fact!
        // sara (D1 managed hold): pre-existing frontmatter_slug_line alias + unmoved raw_data -> HELD on auto purge!
        // tara (D2 managed): stale derivation_inputs + soft-deleted restorable canonical (1h old) -> manual --yes purge repoints & preserves fact!
        const roryStub = (await engine.getPage('rory', { sourceId }))!;
        const roryCanon = (await engine.getPage('people/rory-example', { sourceId }))!;
        const roryClaim = 'Legacy managed non-rename alias claim survives auto purge';
        const saraStub = (await engine.getPage('sara', { sourceId }))!;
        const taraStub = (await engine.getPage('tara', { sourceId }))!;
        const taraCanon = (await engine.getPage('people/tara-example', { sourceId }))!;
        const taraClaim = 'Legacy managed soft-deleted canonical claim survives manual purge';
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        let [roryFact] = await engine.executeRaw<{ id: number }>(
          `SELECT id FROM facts WHERE source_id = $1 AND source_markdown_slug = 'people/rory-example' AND row_num = 1`,
          [sourceId],
        );
        if (!roryFact) {
          [roryFact] = await engine.executeRaw<{ id: number }>(
            `INSERT INTO facts (source_id, entity_slug, source_markdown_slug, row_num, fact, kind, visibility, source)
             VALUES ($1, 'people/rory-example', 'people/rory-example', 1, $2, 'fact', 'world', 'manual') RETURNING id`,
            [sourceId, roryClaim],
          );
        }
        await engine.executeRaw(
          `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
           VALUES ('facts', $1::text, 'pages', $2::text, $3)`,
          [roryFact.id, roryStub.id, sourceId],
        );
        await engine.executeRaw(
          "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes, created_at) VALUES ($1, 'rory', 'ideas/prior-rory', 'frontmatter_slug_line', now() - interval '10 days')",
          [sourceId],
        );
        await engine.transaction(tx => recordRenameAlias(tx, sourceId, 'rory', 'people/rory-example'));
        await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [roryStub.id]);

        await engine.executeRaw("INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'enrich:sara', '{}'::jsonb)", [saraStub.id]);
        await engine.executeRaw(
          "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes, created_at) VALUES ($1, 'sara', 'ideas/prior-sara', 'frontmatter_slug_line', now() - interval '10 days')",
          [sourceId],
        );
        await engine.transaction(tx => recordRenameAlias(tx, sourceId, 'sara', 'people/sara-example'));
        await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [saraStub.id]);

        let [taraFact] = await engine.executeRaw<{ id: number }>(
          `SELECT id FROM facts WHERE source_id = $1 AND source_markdown_slug = 'people/tara-example' AND row_num = 1`,
          [sourceId],
        );
        if (!taraFact) {
          [taraFact] = await engine.executeRaw<{ id: number }>(
            `INSERT INTO facts (source_id, entity_slug, source_markdown_slug, row_num, fact, kind, visibility, source)
             VALUES ($1, 'people/tara-example', 'people/tara-example', 1, $2, 'fact', 'world', 'manual') RETURNING id`,
            [sourceId, taraClaim],
          );
        }
        await engine.executeRaw(
          `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
           VALUES ('facts', $1::text, 'pages', $2::text, $3)`,
          [taraFact.id, taraStub.id, sourceId],
        );
        await engine.executeRaw(
          "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, 'tara', 'people/tara-example', 'rename')",
          [sourceId],
        );
        await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '1 hour' WHERE id = $1", [taraCanon.id]);
        await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [taraStub.id]);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

        const d1ManagedAuto = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true, only: p => p.slug === 'rory' || p.slug === 'sara' });
        expect(d1ManagedAuto.slugs).toContain('rory');
        expect(d1ManagedAuto.slugs).not.toContain('sara');
        expect(d1ManagedAuto.blocked.some(b => b.slug === 'sara' && b.code === 'phantom_redirect_residue_unreviewed')).toBe(true);
        const [roryFactAfter] = await engine.executeRaw<{ row_num: number | null; expired_at: string | null }>('SELECT row_num, expired_at FROM facts WHERE id = $1', [roryFact.id]);
        expect(roryFactAfter.expired_at).toBeNull();
        expect(roryFactAfter.row_num).toBe(1);
        expect((await engine.getPage('people/rory-example', { sourceId }))!.compiled_truth).toContain(roryClaim);
        expect(readFileSync(join(repoDir, 'people/rory-example.md'), 'utf-8')).toContain(roryClaim);
        expect((await engine.executeRaw('SELECT 1 FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)', [sourceId, roryClaim])).length).toBe(0);
        expect((await engine.executeRaw(
          `SELECT 1 FROM derivation_inputs WHERE derived_table = 'facts' AND derived_id = $1::text AND input_table = 'pages' AND input_id = $2::text`,
          [roryFact.id, roryCanon.id],
        )).length).toBe(1);
        expect((await engine.executeRaw('SELECT 1 FROM raw_data WHERE page_id = $1', [saraStub.id])).length).toBe(1);

        // Direct manual --yes purge on tara (soft-deleted restorable canonical) WITHOUT prior automatic purge!
        const taraManualPurge = await purgeDeletedPagesCoordinated(engine, 72, { automatic: false, allowBulkPurge: true, only: p => p.slug === 'tara' });
        expect(taraManualPurge.slugs).toContain('tara');
        const [taraFactAfter] = await engine.executeRaw<{ row_num: number | null; expired_at: string | null }>('SELECT row_num, expired_at FROM facts WHERE id = $1', [taraFact.id]);
        expect(taraFactAfter.expired_at).toBeNull();
        expect(taraFactAfter.row_num).toBe(1);
        const [taraCanonRow] = await engine.executeRaw<{ compiled_truth: string }>('SELECT compiled_truth FROM pages WHERE id = $1', [taraCanon.id]);
        expect(taraCanonRow.compiled_truth).toContain(taraClaim);
        expect((await engine.executeRaw('SELECT 1 FROM fact_purges WHERE source_id = $1 AND fact_hash = gbrain_fact_fingerprint($2)', [sourceId, taraClaim])).length).toBe(0);
        expect((await engine.executeRaw(
          `SELECT 1 FROM derivation_inputs WHERE derived_table = 'facts' AND derived_id = $1::text AND input_table = 'pages' AND input_id = $2::text`,
          [taraFact.id, taraCanon.id],
        )).length).toBe(1);

        // 7. True concurrent PostgreSQL 16 transaction races (FOR KEY SHARE vs FOR UPDATE + fresh MVCC snapshot)
        //    at BOTH preparePhantomDelete validate(tx) AND managed automatic purge validate(tx)
        if (backend === 'postgres' && isolatedPgUrl) {
          const emilTarget = (await engine.readPageSnapshot('people/emil-example', { sourceId }))!;
          const emilStub = (await engine.readPageSnapshot('emil', { sourceId }))!;
          await submitMaintenanceIntent(engine, authority, 'people/emil-example', {
            kind: 'managed_maintenance_phantom_merge',
            expected_revision: emilTarget.revision,
            content: '---\ntype: person\ntitle: emil-example\n---\n\n# emil-example\n',
            phantom_slug: 'emil',
            phantom_page_id: emilStub.page.id,
            phantom_revision: emilStub.revision,
            row_map: [],
          });

          const peer = new PostgresEngine();
          await peer.connect({ database_url: isolatedPgUrl, poolSize: 2 });
          try {
            // 7a. Concurrent raw_data INSERT holding FOR KEY SHARE during preparePhantomDelete
            let releaseWriter!: () => void;
            const writerHeld = new Promise<void>(resolve => { releaseWriter = resolve; });
            let writerInserted!: () => void;
            const insertedReady = new Promise<void>(resolve => { writerInserted = resolve; });

            const writerTx = peer.transaction(async tx => {
              await tx.executeRaw(
                `INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'concurrent:pg16', '{"live":true}'::jsonb)`,
                [emilStub.page.id],
              );
              writerInserted();
              await writerHeld;
            });

            await insertedReady;

            const deletePromise = submitMaintenanceIntent(engine, authority, 'emil', {
              kind: 'managed_maintenance_phantom_delete',
              expected_revision: emilStub.revision,
              canonical_slug: 'people/emil-example',
            });

            const waitForLock = async () => {
              const deadline = Date.now() + 10_000;
              while (Date.now() < deadline) {
                const blocked = await engine.executeRaw<{ n: number }>(
                  `SELECT 1 AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'active' AND wait_event_type = 'Lock' AND query ILIKE '%FOR UPDATE%'`,
                );
                if (blocked.length > 0) return;
                await Bun.sleep(10); // gstack-timing-ok: yields event loop while polling pg_stat_activity for PostgreSQL row-lock contention
              }
              throw new Error('Timed out waiting for FOR UPDATE to block on concurrent FOR KEY SHARE transaction');
            };
            await waitForLock();
            releaseWriter();
            await writerTx;

            await expect(deletePromise).rejects.toThrow(/unmoved data|revision_conflict/i);
            expect(await engine.getPage('emil', { sourceId })).not.toBeNull();
            expect(existsSync(join(repoDir, 'emil.md'))).toBe(true);
            expect((await engine.executeRaw('SELECT 1 FROM raw_data WHERE page_id = $1', [emilStub.page.id])).length).toBe(1);
            // red-team#2: aborted managed delete leaves ZERO slug_aliases / slug_rename_history rows!
            expect((await engine.executeRaw('SELECT 1 FROM slug_aliases WHERE source_id = $1 AND alias_slug = $2', [sourceId, 'emil'])).length).toBe(0);
            expect((await engine.executeRaw('SELECT 1 FROM slug_rename_history WHERE source_id = $1 AND old_slug = $2', [sourceId, 'emil'])).length).toBe(0);

            // 7b. Concurrent raw_data INSERT holding FOR KEY SHARE during automatic_retention purge validate(tx)
            expect((await tryRedirectPhantom(engine, (await engine.getPage('ivan', { sourceId }))!, sourceId, repoDir, false)).outcome).toBe('redirected');
            const ivanRow = (await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id=$1 AND slug=$2', [sourceId, 'ivan']))[0]!;
            await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
            await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id = $1", [ivanRow.id]);
            await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
            const ivanSnap = (await engine.readPageSnapshot('ivan', { sourceId, includeDeleted: true }))!;

            let releasePurgeWriter!: () => void;
            const purgeWriterHeld = new Promise<void>(resolve => { releasePurgeWriter = resolve; });
            let purgeWriterInserted!: () => void;
            const purgeInsertedReady = new Promise<void>(resolve => { purgeWriterInserted = resolve; });

            const purgeWriterTx = peer.transaction(async tx => {
              await tx.executeRaw(
                `INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'concurrent:purge', '{"live":true}'::jsonb)`,
                [ivanRow.id],
              );
              purgeWriterInserted();
              await purgeWriterHeld;
            });

            await purgeInsertedReady;

            const purgePromise = submitPageMutation(makeCtx(engine, sourceId) as never, {
              operation: 'delete_page',
              params: { slug: 'ivan', source_id: sourceId, purge: true, retention: true, automatic_retention: true, expected_revision: ivanSnap.revision, request_id: randomUUID() },
            });

            await waitForLock();
            releasePurgeWriter();
            await purgeWriterTx;

            await expect(purgePromise).rejects.toThrow(/phantom-redirect tombstone holds unmoved data/i);
            expect((await engine.executeRaw('SELECT 1 FROM pages WHERE id = $1 AND deleted_at IS NOT NULL', [ivanRow.id])).length).toBe(1);
            expect((await engine.executeRaw('SELECT 1 FROM raw_data WHERE page_id = $1', [ivanRow.id])).length).toBe(1);

            // 7c. r4/specialist#5: True PG16 FOR KEY SHARE vs FOR UPDATE concurrency during preparePhantomMerge.validate(tx)!
            await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
            await engine.executeRaw('DELETE FROM raw_data WHERE page_id = $1', [koraStub.page.id]);
            await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
            const koraTarget2 = (await engine.readPageSnapshot('people/kora-example', { sourceId }))!;
            const koraStub2 = (await engine.readPageSnapshot('kora', { sourceId }))!;
            let releaseMergeWriter!: () => void;
            const mergeWriterHeld = new Promise<void>(resolve => { releaseMergeWriter = resolve; });
            let mergeWriterInserted!: () => void;
            const mergeInsertedReady = new Promise<void>(resolve => { mergeWriterInserted = resolve; });
            const mergeWriterTx = peer.transaction(async tx => {
              await tx.executeRaw(
                `INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'concurrent:merge', '{"live":true}'::jsonb)`,
                [koraStub2.page.id],
              );
              mergeWriterInserted();
              await mergeWriterHeld;
            });
            await mergeInsertedReady;
            const mergePromise = submitMaintenanceIntent(engine, authority, 'people/kora-example', {
              kind: 'managed_maintenance_phantom_merge',
              expected_revision: koraTarget2.revision,
              content: '---\ntype: person\ntitle: kora-example\n---\n\n# kora-example\n',
              phantom_slug: 'kora',
              phantom_page_id: koraStub2.page.id,
              phantom_revision: koraStub2.revision,
              row_map: [],
            }, randomUUID());
            await waitForLock();
            releaseMergeWriter();
            await mergeWriterTx;
            await expect(mergePromise).rejects.toThrow(/revision_conflict|phantom page changed/i);

            // 7d. r4/red-team#1 (CRITICAL): RLS fail-closed under a non-owner NOSUPERUSER NOBYPASSRLS role on Postgres 16!
            const rlsRole = `gbrain_rls_probe_${randomUUID().slice(0, 8)}`;
            await peer.transaction(async tx => {
              await tx.executeRaw(`CREATE ROLE "${rlsRole}" NOSUPERUSER NOBYPASSRLS`);
              await tx.executeRaw(`GRANT USAGE ON SCHEMA public TO "${rlsRole}"`);
              await tx.executeRaw(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO "${rlsRole}"`);
              await tx.executeRaw('ALTER TABLE raw_data ENABLE ROW LEVEL SECURITY');
              await tx.executeRaw(`CREATE POLICY "p_${rlsRole}" ON pages FOR SELECT TO "${rlsRole}" USING (true)`);
              await tx.executeRaw(`SET LOCAL ROLE "${rlsRole}"`);
              // Even though raw_data and slug_aliases have 0 policies for rlsRole (invisible rows), all 3 SQL guards MUST fail closed!
              expect(await phantomHasUnmovedRows(tx, koraStub2.page.id, sourceId, 'kora')).toBe(true);
              expect(await isPhantomResidueTombstone(tx, ivanRow.id)).toBe(true);
              const rlsTombstones = await readPhantomResidueTombstones(tx, 72);
              expect(rlsTombstones.some(r => r.id === ivanRow.id)).toBe(true);
              await tx.executeRaw('RESET ROLE');
              await tx.executeRaw(`DROP POLICY "p_${rlsRole}" ON pages`);
              await tx.executeRaw(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM "${rlsRole}"`);
              await tx.executeRaw(`REVOKE USAGE ON SCHEMA public FROM "${rlsRole}"`);
              await tx.executeRaw(`DROP ROLE "${rlsRole}"`);
            });
          } finally {
            await peer.disconnect();
          }
        }
      });
    }, {
      setup,
      databaseUrl,
      ...(databaseUrl ? {
        open: async () => {
          const pg = await isolatedPersistencePostgres(databaseUrl);
          isolatedPgUrl = pg.databaseUrl;
          return { engine: pg.engine, close: async () => { await pg.engine.disconnect(); await pg.close(); } };
        },
      } : {}),
    });
    }, 240_000);
  });
}
