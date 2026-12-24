/**
 * #7891 / #7918 part 1: doctor `provenance_stamp_drift` and `gbrain repair provenance`.
 *
 * 1. Protects: a page whose provenance stamps and lowering marker a remote write removed before #7892 is reported
 *    read-only by doctor; the repair previews it without writing anything, and `--apply --expect <hash> --yes` puts the
 *    stamps back, stamps the lost cap as the `trust_tier` marker (file and database on a repository brain, the database
 *    on a repo-less brain), lowers the page to it and files a `lower_page` proposal; a rerun previews nothing. The
 *    owner's own edit is listed and never written; an unattributed one only with `--include-ambiguous`. A classified
 *    page whose file would re-read above its stored tier gets that tier as its marker, and its row keeps its tier. Apply
 *    refuses without a preview hash and when the page moved after the preview.
 * 2. Fails when: the repair writes during a preview, raises any tier, writes the owner's own edit, applies a plan the
 *    preview did not show, or the doctor check misses or miscounts the damage.
 * 3. Runs on PGLite, and on Postgres when DATABASE_URL is set; a classic repository checkout, a repo-less brain, and a
 *    managed repository brain (the coordinator's owner page write and its Git effect). No embedding, no model calls.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { parseMarkdown, serializePageToMarkdown } from '../src/core/markdown.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetGateway } from '../src/core/ai/gateway.ts';
import { withTrustPromotion, withWriteAttribution } from '../src/core/persistence/context.ts';
import type { WriteAttribution } from '../src/core/persistence/attribution.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { writeGitHold } from '../src/core/persistence/sync-holds.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { AUTO_REPAIR_REGISTRY, repairRunner } from '../src/core/repair/registry.ts';
import { analyzePageDrift } from '../src/core/trust/provenance-drift.ts';
import { provenanceStampDriftEntry } from '../src/commands/doctor/checks/provenance-stamp-drift.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { withEnv } from './helpers/with-env.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from './helpers/managed-brain.ts';
import { operationsByName } from '../src/core/operations.ts';
import { withManagedFixtureWrite } from './helpers/managed-e2e-fixture-write.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';

const STORED = { source_kind: 'webhook', ingested_via: 'webhook', ingested_at: '2026-01-02T03:04:05.000Z' };
const stampsOf = (fm: Record<string, unknown>) => ({ source_kind: fm.source_kind, ingested_via: fm.ingested_via, ingested_at: fm.ingested_at });
const logger = { info() {}, warn() {}, error() {} };
type Writer = 'oauth_client' | 'local_cli' | null;

for (const kind of testBackends()) {
  for (const repo of [true, false]) {
    describe(`#7891 provenance drift (${kind}, ${repo ? 'repository' : 'repo-less'} brain)`, () => {
      let engine: BrainEngine;
      let close: () => Promise<void>;
      let tmpRoot: string;
      let brainDir: string;

      beforeAll(async () => {
        if (kind === 'pglite') { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
      }, 120_000);
      afterAll(async () => { if (kind === 'pglite') { await disposePersistenceConsumer(engine); await engine.disconnect(); } resetGateway(); });
      beforeEach(async () => {
        if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
        else { await disposePersistenceConsumer(engine); await resetPgliteState(engine as PGLiteEngine); }
        resetGateway();
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-7891-'));
        brainDir = path.join(tmpRoot, 'brain');
        fs.mkdirSync(brainDir, { recursive: true });
        if (repo) await engine.setConfig('sync.repo_path', brainDir);
        else await engine.executeRaw("DELETE FROM config WHERE key = 'sync.repo_path'");
      }, 120_000);
      afterEach(async () => {
        await disposePersistenceConsumer(engine);
        if (kind === 'postgres') await close();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      });

      const inHome = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: path.join(tmpRoot, 'home') }, run);
      const page = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const fileOf = (slug: string) => path.join(brainDir, `${slug}.md`);
      const writeFile = async (slug: string) => {
        if (!repo) return;
        const snapshot = await page(slug);
        fs.mkdirSync(path.dirname(fileOf(slug)), { recursive: true });
        fs.writeFileSync(fileOf(slug), serializePageToMarkdown(snapshot.page, snapshot.tags));
      };
      const tierOf = async (slug: string) => (await engine.executeRaw<{ trust_tier: string }>(
        'SELECT trust_tier FROM pages WHERE source_id = $1 AND slug = $2', ['default', slug]))[0]!.trust_tier;
      const proposals = (slug: string) => engine.executeRaw<{ action: string; proposer: string; status: string }>(
        `SELECT tp.action, tp.proposer, tp.status FROM trust_proposals tp JOIN pages p ON tp.target_table = 'pages' AND tp.target_id = p.id
          WHERE p.source_id = 'default' AND p.slug = $1 ORDER BY tp.id`, [slug]);
      const fixtureWrite = (attribution: WriteAttribution | null, write: (tx: BrainEngine) => Promise<void>) => engine.transaction(tx =>
        attribution ? withWriteAttribution(tx, attribution, () => write(tx)) : write(tx));
      /** A page as an ingestion capture left it: stamped external, at `tier`. */
      const seed = async (slug: string, frontmatter: Record<string, unknown>, tier = 'unknown') => {
        await fixtureWrite(null, async tx => {
          await tx.putPage(slug, { type: 'note', title: 'Seeded', compiled_truth: 'Captured body', timeline: '', frontmatter,
            source_kind: 'webhook', ingested_via: 'webhook' } as never);
          await withTrustPromotion(tx, 'user_confirmed', () =>
            tx.executeRaw('UPDATE pages SET trust_tier = $1, ingested_at = $4::timestamptz WHERE source_id = $2 AND slug = $3', [tier, 'default', slug, STORED.ingested_at]));
        });
        await writeFile(slug);
      };
      /** A write as one landed before #7892: it replaced the frontmatter, made by `writer` (null: no recorded writer). */
      const rewrite = async (slug: string, frontmatter: Record<string, unknown>, writer: Writer) => {
        const attribution = writer ? { requestId: randomUUID(), principal: { kind: writer, id: 'client-example' } } as WriteAttribution : null;
        await fixtureWrite(attribution, async tx => {
          await tx.createVersion(slug, { sourceId: 'default' });
          await tx.putPage(slug, { type: 'note', title: 'Seeded', compiled_truth: 'Captured body, edited', timeline: '', frontmatter,
            source_kind: 'webhook', ingested_via: 'webhook' } as never);
          await tx.executeRaw('UPDATE pages SET ingested_at = $3::timestamptz WHERE source_id = $1 AND slug = $2', ['default', slug, STORED.ingested_at]);
        });
        await writeFile(slug);
      };
      const doctor = async () => (await provenanceStampDriftEntry.run({ engine, args: [], sourceIds: ['default'] } as unknown as DoctorContext) as Array<Record<string, any>>)[0]!;
      const run = (apply: boolean, opts: Record<string, unknown> = {}) => inHome(async () =>
        (await repairRunner(engine, { apply, logger })).run('provenance', await resolveRepairScope(engine, 'default'), { explicit: true, sourceFlag: 'default', ...opts }) as Promise<Record<string, any>>);
      const refusal = async (go: () => Promise<unknown>): Promise<OperationError> => {
        try { await go(); } catch (error) { if (error instanceof OperationError) return error; throw error; }
        throw new Error('expected a refusal');
      };

      test('doctor and the preview report a remote write that dropped the stamps and the marker; nothing is written', async () => {
        const slug = 'inbox/remote-drop';
        await seed(slug, STORED);
        await rewrite(slug, {}, 'oauth_client');
        const check = await doctor();
        expect(check.status).toBe('warn');
        expect(check.details.sources[0]).toMatchObject({ source_id: 'default', marker_lost: { remote: 1 }, stamps_rewritten: { remote: 1 }, pages: 1 });
        expect(check.fix.argv).toEqual(['gbrain', 'repair', 'provenance', '--source', 'default', '--json']);
        expect(AUTO_REPAIR_REGISTRY.map(spec => spec.kind)).not.toContain('provenance');

        const before = { revision: (await page(slug)).revision, tier: await tierOf(slug), file: repo ? fs.readFileSync(fileOf(slug), 'utf8') : null };
        const dry = await run(false);
        expect(dry.affected).toBe(1);
        expect(dry.listing.map((entry: Record<string, string>) => [entry.class, entry.item.split(' ')[0]])).toEqual([['remote', `default:${slug}`]]);
        expect(dry.listing[0].detail).toContain('ingested_via (none) -> webhook');
        expect(dry.apply_command).toBe(`gbrain repair provenance --source default --apply --expect ${dry.preview_hash} --yes`);
        expect({ revision: (await page(slug)).revision, tier: await tierOf(slug), file: repo ? fs.readFileSync(fileOf(slug), 'utf8') : null }).toEqual(before);
        expect(await proposals(slug)).toEqual([]);
      }, 120_000);

      // Value: protects=#10190 a needs_review page (a later local edit changed the stamp again, no repair target) is named and never offered the repair that reports affected 0; it holds the check at warn only while its lowering marker is lost to a remote write or missing; fails_when=a stamps-only needs_review page warns, a needs_review page is offered repair provenance or counted as repairable, or a marker-lost or marker-missing one reads ok; why_new=no row covered needs_review in doctor; seam=none; no_claim=how to decide those pages (manual)
      test('needs_review pages are named, never offered the repair, and warn only while a needed marker is lost or missing (#10190)', async () => {
        const stamps = 'inbox/later-local-stamp';
        await seed(stamps, STORED);
        await rewrite(stamps, { ...STORED, ingested_at: '2026-03-01T00:00:00.000Z' }, 'oauth_client');
        await rewrite(stamps, { ...STORED, ingested_at: '2026-04-01T00:00:00.000Z' }, 'local_cli');
        const named = await doctor();
        expect(named.details.sources[0]).toMatchObject({ needs_review: 1 });
        expect((await run(false)).affected).toBe(0);
        expect(named.status).toBe('ok');
        expect(named.fix).toBeUndefined();
        expect(named.message).toContain(`1 page(s) need manual review`);
        expect(named.message).toContain(`default:${stamps}`);

        const marker = 'inbox/later-local-marker';
        await seed(marker, STORED);
        await rewrite(marker, {}, 'oauth_client');
        await rewrite(marker, { ingested_via: 'manual' }, 'local_cli');
        const exposed = await doctor();
        expect(exposed.details.sources[0]).toMatchObject({ needs_review: 2 });
        expect((await run(false)).affected).toBe(0);
        expect(exposed.status).toBe('warn');
        expect(exposed.fix).toBeUndefined();
        expect(exposed.message).toContain('2 page(s) need manual review');
        expect(exposed.message).toContain('1 of them lack the lowering trust marker');

        const unmarked = 'inbox/later-local-unmarked';
        await seed(unmarked, { ingested_at: STORED.ingested_at }, 'agent_written');
        await rewrite(unmarked, { ingested_at: '2026-03-01T00:00:00.000Z' }, 'oauth_client');
        await rewrite(unmarked, { ingested_at: '2026-04-01T00:00:00.000Z' }, 'local_cli');
        await fixtureWrite(null, async tx => { await withTrustPromotion(tx, 'user_confirmed', () =>
          tx.executeRaw(`UPDATE pages SET trust_tier = 'agent_written' WHERE source_id = 'default' AND slug = $1`, [unmarked])); });
        const missing = await doctor();
        expect(missing.details.sources[0]).toMatchObject({ needs_review: 3, marker_missing: 1 });
        expect(missing.status).toBe('warn');
        expect(missing.fix).toBeUndefined();
        expect(missing.message).toContain('2 of them lack the lowering trust marker');

        const remote = 'inbox/remote-drop-beside';
        await seed(remote, STORED);
        await rewrite(remote, {}, 'oauth_client');
        const mixed = await doctor();
        expect(mixed.status).toBe('warn');
        expect(mixed.message).toContain('3 page(s) need manual review');
        expect(mixed.message).toMatch(/^1 page\(s\)/);
        expect(mixed.fix.argv).toEqual(['gbrain', 'repair', 'provenance', '--source', 'default', '--json']);
        expect(mixed.fix.user_message).toContain(`1 page(s) (for example ${remote})`);
      }, 120_000);

      test('apply restores the stamps and the marker, lowers the page, files a lower_page proposal; a rerun previews nothing', async () => {
        const slug = 'inbox/remote-restore';
        await seed(slug, STORED);
        await rewrite(slug, {}, 'oauth_client');
        const dry = await run(false);
        await run(true, { expect: dry.preview_hash });
        const after = await page(slug);
        expect(stampsOf(after.page.frontmatter)).toEqual(STORED);
        expect(after.page.frontmatter.trust_tier).toBe('external_untrusted');
        expect(after.page.compiled_truth).toContain('Captured body, edited');
        expect(await tierOf(slug)).toBe('external_untrusted');
        expect(await proposals(slug)).toEqual([{ action: 'lower_page', proposer: 'provenance_repair', status: 'pending' }]);
        if (repo) {
          const file = parseMarkdown(fs.readFileSync(fileOf(slug), 'utf8'), slug).frontmatter;
          expect(stampsOf(file)).toEqual(STORED);
          expect(file.trust_tier).toBe('external_untrusted');
        }
        expect((await run(false)).affected).toBe(0);
        expect((await doctor()).status).toBe('ok');
      }, 120_000);

      test('apply refuses without a preview hash and when the page moved after the preview', async () => {
        const slug = 'inbox/remote-moved';
        await seed(slug, STORED);
        await rewrite(slug, {}, 'oauth_client');
        expect((await refusal(() => run(true))).code).toBe('invalid_params');
        const dry = await run(false);
        await rewrite(slug, { source_kind: 'put_page' }, 'oauth_client');
        expect((await refusal(() => run(true, { expect: dry.preview_hash }))).code).toBe('preview_changed');
        expect(await proposals(slug)).toEqual([]);
      }, 120_000);

      test('the owner\'s own edit is listed and never written', async () => {
        const slug = 'inbox/local-drop';
        await seed(slug, STORED);
        await rewrite(slug, {}, 'local_cli');
        expect((await doctor()).status).toBe('ok');
        const dry = await run(false);
        expect(dry.affected).toBe(0);
        expect(dry.listing.map((entry: Record<string, string>) => entry.class)).toEqual(['local']);
      }, 120_000);

      test('an unattributed write is listed ambiguous and planned only with --include-ambiguous', async () => {
        const slug = 'inbox/unattributed-drop';
        await seed(slug, STORED);
        await rewrite(slug, {}, null);
        expect((await doctor()).status).toBe('warn');
        const plain = await run(false);
        expect(plain.affected).toBe(0);
        expect(plain.listing.map((entry: Record<string, string>) => entry.class)).toEqual(['ambiguous']);
        const wide = await run(false, { includeAmbiguous: true });
        expect(wide.affected).toBe(1);
        expect(wide.preview_hash).not.toBe(plain.preview_hash);
        await run(true, { expect: wide.preview_hash, includeAmbiguous: true });
        expect(stampsOf((await page(slug)).page.frontmatter)).toEqual(STORED);
        expect(await tierOf(slug)).toBe('external_untrusted');
      }, 120_000);

      test('#10025: a restore never removes an ingested_at that only a write with no recorded writer added', async () => {
        const slug = 'diary/added-ingested-at';
        const added = '2026-05-30T15:34:11.457Z';
        const nullColumn = (tx: BrainEngine) => tx.executeRaw('UPDATE pages SET ingested_at = NULL WHERE source_id = $1 AND slug = $2', ['default', slug]);
        await fixtureWrite(null, async tx => {
          await tx.putPage(slug, { type: 'note', title: 'Seeded', compiled_truth: 'Captured body', timeline: '',
            frontmatter: { source_kind: 'webhook', ingested_via: 'webhook' }, source_kind: 'webhook', ingested_via: 'webhook' } as never);
          await nullColumn(tx);
        });
        await writeFile(slug);
        await fixtureWrite(null, async tx => {
          await tx.createVersion(slug, { sourceId: 'default' });
          await tx.putPage(slug, { type: 'note', title: 'Seeded', compiled_truth: 'Captured body, edited', timeline: '', frontmatter: { ingested_at: added } } as never);
          await nullColumn(tx);
        });
        await writeFile(slug);
        const wide = await run(false, { includeAmbiguous: true });
        expect(wide.affected).toBe(1);
        expect(wide.listing[0].detail).not.toContain('ingested_at');
        await run(true, { expect: wide.preview_hash, includeAmbiguous: true });
        expect(stampsOf((await page(slug)).page.frontmatter)).toEqual({ source_kind: 'webhook', ingested_via: 'webhook', ingested_at: added });
        if (repo) expect(parseMarkdown(fs.readFileSync(fileOf(slug), 'utf8'), slug).frontmatter.ingested_at).toBe(added);
        expect((await run(false, { includeAmbiguous: true })).affected).toBe(0);
      }, 120_000);

      test.skipIf(!repo)('a page file holding an edit the database lacks is listed needs_review and never overwritten', async () => {
        const slug = 'inbox/unsynced-edit';
        await seed(slug, STORED);
        await rewrite(slug, {}, 'oauth_client');
        const ready = await run(false);
        expect(ready.affected).toBe(1);
        const edited = fs.readFileSync(fileOf(slug), 'utf8').replace('Captured body, edited', 'Captured body, edited by hand in the checkout');
        fs.writeFileSync(fileOf(slug), edited);
        expect((await refusal(() => run(true, { expect: ready.preview_hash }))).code).toBe('preview_changed');
        expect(fs.readFileSync(fileOf(slug), 'utf8')).toBe(edited);
        const dry = await run(false);
        expect(dry.affected).toBe(0);
        expect(dry.listing.map((entry: Record<string, string>) => [entry.class, entry.detail])).toEqual([['needs_review', expect.stringContaining('gbrain sync first')]]);
        expect(fs.readFileSync(fileOf(slug), 'utf8')).toBe(edited);
        expect(await proposals(slug)).toEqual([]);
      }, 120_000);

      test.skipIf(!repo)('a page whose checkout cannot be written is listed needs_review, not repaired in the database alone', async () => {
        const slug = 'inbox/missing-checkout';
        await seed(slug, STORED);
        await rewrite(slug, {}, 'oauth_client');
        await engine.setConfig('sync.repo_path', path.join(tmpRoot, 'gone'));
        const dry = await run(false);
        expect(dry.affected).toBe(0);
        expect(dry.listing.map((entry: Record<string, string>) => entry.class)).toEqual(['needs_review']);
      }, 120_000);

      test.skipIf(!repo)('a page of a clone gbrain pulls is listed needs_review, not repaired in the database alone', async () => {
        const slug = 'inbox/owned-clone';
        await seed(slug, STORED);
        await rewrite(slug, {}, 'oauth_client');
        const before = fs.readFileSync(fileOf(slug), 'utf8');
        await engine.executeRaw(`UPDATE sources SET local_path = $1, config = COALESCE(config, '{}'::jsonb) || '{"managed_clone":true}'::jsonb WHERE id = 'default'`, [brainDir]);
        try {
          const dry = await run(false);
          expect(dry.affected).toBe(0);
          expect(dry.listing.map((entry: Record<string, string>) => [entry.class, entry.detail])).toEqual([['needs_review', expect.stringContaining('url_clone')]]);
          expect(fs.readFileSync(fileOf(slug), 'utf8')).toBe(before);
        } finally {
          await engine.executeRaw(`UPDATE sources SET local_path = NULL, config = config - 'managed_clone' WHERE id = 'default'`);
        }
      }, 120_000);

      test.skipIf(!repo)('#7960: a database commit that fails after the page file was committed puts the file and HEAD back; both sides stay unchanged', async () => {
        const slug = 'inbox/commit-fails';
        const rel = `${slug}.md`;
        await seed(slug, STORED);
        await rewrite(slug, {}, 'oauth_client');
        durableGitRepo(brainDir, [rel]);
        const before = { file: fs.readFileSync(fileOf(slug), 'utf8'), head: git(brainDir, 'rev-parse', 'HEAD').trim(), tier: await tierOf(slug), revision: (await page(slug)).revision };
        const dry = await run(false);
        expect(dry.affected).toBe(1);
        const outer = engine;
        const transaction = Object.getPrototypeOf(outer).transaction as BrainEngine['transaction'];
        let forced = false;
        outer.transaction = async function (this: BrainEngine, fn: (tx: BrainEngine) => Promise<unknown>, opts?: Parameters<BrainEngine['transaction']>[1]) {
          if (this !== outer) return transaction.call(this, fn, opts);
          return transaction.call(outer, async tx => {
            const result = await fn(tx);
            if (!forced && fs.readFileSync(fileOf(slug), 'utf8') !== before.file) { forced = true; throw new Error('forced database commit failure'); }
            return result;
          }, opts);
        } as BrainEngine['transaction'];
        try {
          await run(true, { expect: dry.preview_hash }).catch(() => undefined);
        } finally { delete (outer as { transaction?: unknown }).transaction; }
        expect(forced).toBe(true);
        expect({ file: fs.readFileSync(fileOf(slug), 'utf8'), headFile: git(brainDir, 'show', `HEAD:${rel}`), status: git(brainDir, 'status', '--porcelain').trim(),
          tier: await tierOf(slug), revision: (await page(slug)).revision, proposals: await proposals(slug) })
          .toEqual({ file: before.file, headFile: before.file, status: '', tier: before.tier, revision: before.revision, proposals: [] });
        expect(git(brainDir, 'rev-list', '--count', `${before.head}..HEAD`).trim()).toBe('2');
      }, 120_000);

      test.skipIf(!repo)('#11623: putting the file back after a failed database commit keeps a file saved while the page was read', async () => {
        const slug = 'inbox/saved-during-restore';
        await seed(slug, STORED);
        await rewrite(slug, {}, 'oauth_client');
        durableGitRepo(brainDir, [`${slug}.md`]);
        const before = fs.readFileSync(fileOf(slug), 'utf8'), late = Buffer.from(`${before}\nClosed for the caf\u00e9 holiday.\n`, 'latin1');
        const dry = await run(false);
        const outer = engine as BrainEngine & { transaction?: unknown; readPageSnapshot?: unknown };
        const proto = Object.getPrototypeOf(outer) as BrainEngine;
        let forced = false, saved = false;
        outer.transaction = async function (this: BrainEngine, fn: (tx: BrainEngine) => Promise<unknown>, opts?: Parameters<BrainEngine['transaction']>[1]) {
          if (this !== outer) return proto.transaction.call(this, fn, opts);
          return proto.transaction.call(outer, async tx => {
            const result = await fn(tx);
            if (!forced && fs.readFileSync(fileOf(slug), 'utf8') !== before) { forced = true; throw new Error('forced database commit failure'); }
            return result;
          }, opts);
        } as BrainEngine['transaction'];
        outer.readPageSnapshot = async function (this: BrainEngine, ...args: Parameters<BrainEngine['readPageSnapshot']>) {
          if (forced && !saved && args[0] === slug) { saved = true; fs.writeFileSync(fileOf(slug), late); }
          return proto.readPageSnapshot.apply(this, args);
        } as BrainEngine['readPageSnapshot'];
        try { await run(true, { expect: dry.preview_hash }).catch(() => undefined); }
        finally { delete (outer as { transaction?: unknown }).transaction; delete (outer as { readPageSnapshot?: unknown }).readPageSnapshot; }
        expect({ forced, saved, kept: fs.readFileSync(fileOf(slug)).equals(late) }).toEqual({ forced: true, saved: true, kept: true });
      }, 120_000);

      test.skipIf(!repo)('#7960: a database commit that landed but whose acknowledgment was lost keeps the repaired file and its commit', async () => {
        const slug = 'inbox/commit-ack-lost';
        const rel = `${slug}.md`;
        await seed(slug, STORED);
        await rewrite(slug, {}, 'oauth_client');
        durableGitRepo(brainDir, [rel]);
        const before = { file: fs.readFileSync(fileOf(slug), 'utf8'), head: git(brainDir, 'rev-parse', 'HEAD').trim(), revision: (await page(slug)).revision };
        const dry = await run(false);
        expect(dry.affected).toBe(1);
        const outer = engine;
        const transaction = Object.getPrototypeOf(outer).transaction as BrainEngine['transaction'];
        let repaired = null as string | null;
        outer.transaction = async function (this: BrainEngine, fn: (tx: BrainEngine) => Promise<unknown>, opts?: Parameters<BrainEngine['transaction']>[1]) {
          const result = await transaction.call(this, fn, opts);
          if (this === outer && repaired === null && fs.readFileSync(fileOf(slug), 'utf8') !== before.file) {
            repaired = fs.readFileSync(fileOf(slug), 'utf8');
            throw new Error('forced lost COMMIT acknowledgment');
          }
          return result;
        } as BrainEngine['transaction'];
        try {
          await run(true, { expect: dry.preview_hash }).catch(() => undefined);
        } finally { delete (outer as { transaction?: unknown }).transaction; }
        expect(repaired).not.toBeNull();
        expect(repaired).not.toBe(before.file);
        expect({ file: fs.readFileSync(fileOf(slug), 'utf8'), headFile: git(brainDir, 'show', `HEAD:${rel}`), status: git(brainDir, 'status', '--porcelain').trim() })
          .toEqual({ file: repaired!, headFile: repaired!, status: '' });
        expect((await page(slug)).revision).not.toBe(before.revision);
        expect(git(brainDir, 'rev-list', '--count', `${before.head}..HEAD`).trim()).toBe('1');
      }, 120_000);

      test.skipIf(!repo)('#7098: a page of a source marked mirror-readonly is listed needs_review, not repaired in the database alone', async () => {
        const slug = 'inbox/read-only-mirror';
        await seed(slug, STORED);
        await rewrite(slug, {}, 'oauth_client');
        const before = fs.readFileSync(fileOf(slug), 'utf8');
        await engine.executeRaw(`UPDATE sources SET config = COALESCE(config, '{}'::jsonb) || '{"mirror_read_only":true}'::jsonb WHERE id = 'default'`);
        try {
          const dry = await run(false);
          expect(dry.affected).toBe(0);
          expect(dry.listing.map((entry: Record<string, string>) => [entry.class, entry.detail])).toEqual([['needs_review', expect.stringContaining('mirror_read_only')]]);
          expect(fs.readFileSync(fileOf(slug), 'utf8')).toBe(before);
        } finally {
          await engine.executeRaw(`UPDATE sources SET config = config - 'mirror_read_only' WHERE id = 'default'`);
        }
      }, 120_000);

      test('#7918: a classified page whose file would re-read higher gets its stored tier as the marker; the row keeps its tier', async () => {
        const slug = 'inbox/derived-unmarked';
        await seed(slug, {}, 'agent_written');
        expect((await page(slug)).page.frontmatter.trust_tier).toBeUndefined();
        const check = await doctor();
        expect(check.status).toBe('warn');
        expect(check.details.sources[0].marker_missing).toBe(1);
        const dry = await run(false);
        expect(dry.listing.map((entry: Record<string, string>) => entry.class)).toEqual(['restamp']);
        await run(true, { expect: dry.preview_hash });
        expect((await page(slug)).page.frontmatter.trust_tier).toBe('agent_written');
        if (repo) expect(parseMarkdown(fs.readFileSync(fileOf(slug), 'utf8'), slug).frontmatter.trust_tier).toBe('agent_written');
        expect(await tierOf(slug)).toBe('agent_written');
        expect((await run(false)).affected).toBe(0);
      }, 120_000);
    });
  }
}

for (const kind of testBackends()) {
  const databaseUrl = kind === 'postgres' ? requirePostgresTestDatabase() : undefined;
  describe(`#7891 provenance drift (${kind}, managed repository brain)`, () => {
    /** A managed page a pre-#7892 remote write left without its stamps; its file matches the row. */
    const remoteDrop = async ({ engine, ctx, root }: ManagedBrain, slug: string) => {
      await operationsByName.put_page.handler(ctx, { slug, content: '---\ntitle: Seeded\ntype: note\n---\nCaptured body\n' });
      await settleManagedGitEffects(engine);
      const seeded = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      await operationsByName.put_page.handler(ctx, { slug, content: '---\ntitle: Seeded\ntype: note\n---\nCaptured body, edited\n', expected_revision: seeded.revision });
      await settleManagedGitEffects(engine);
      // The history a pre-#7892 remote write left (managed writes now server-own the stamps, so the fixture writes it):
      // the archived version carries the capture's stamps and names a remote principal; the live row and file carry none.
      await withManagedFixtureWrite(engine, ['default'], async tx => {
        await tx.executeRaw(`UPDATE page_versions SET frontmatter = $2::jsonb, archived_write_request_id = NULL, archived_principal_kind = 'oauth_client'
          WHERE id = (SELECT max(v.id) FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.source_id = 'default' AND p.slug = $1)`, [slug, JSON.stringify(STORED)]);
        await tx.executeRaw(`UPDATE pages SET frontmatter = '{}'::jsonb, source_kind = 'webhook', ingested_via = 'webhook', ingested_at = $2::timestamptz
          WHERE source_id = 'default' AND slug = $1`, [slug, STORED.ingested_at]);
      });
      const live = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      fs.writeFileSync(path.join(root, `${slug}.md`), serializePageToMarkdown(live.page, live.tags));
      return live;
    };
    const repair = (engine: BrainEngine, apply: boolean, expect?: string) => (async () => (await repairRunner(engine, { apply, logger }))
      .run('provenance', await resolveRepairScope(engine, 'default'), { explicit: true, sourceFlag: 'default', ...(expect ? { expect } : {}) }))() as Promise<Record<string, any>>;

    test('apply publishes the restore through the coordinator: the file and the row carry the restored stamps and marker', () => managedBrain(async brain => {
      const { engine, root } = brain;
      const slug = 'inbox/managed-restore';
      await remoteDrop(brain, slug);
      const dry = await repair(engine, false);
      expect(dry.listing.map((entry: Record<string, string>) => entry.class)).toEqual(['remote']);
      const fileBefore = fs.readFileSync(path.join(root, `${slug}.md`), 'utf8');
      expect(fs.readFileSync(path.join(root, `${slug}.md`), 'utf8')).toBe(fileBefore);
      await repair(engine, true, dry.preview_hash);
      await settleManagedGitEffects(engine);
      const row = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.frontmatter;
      const file = parseMarkdown(fs.readFileSync(path.join(root, `${slug}.md`), 'utf8'), slug).frontmatter;
      expect(stampsOf(row)).toEqual(STORED);
      expect(stampsOf(file)).toEqual(STORED);
      expect(row.trust_tier).toBe('external_untrusted');
      expect(file.trust_tier).toBe('external_untrusted');
      expect((await engine.executeRaw<{ trust_tier: string }>('SELECT trust_tier FROM pages WHERE source_id = $1 AND slug = $2', ['default', slug]))[0]!.trust_tier).toBe('external_untrusted');
      expect((await repair(engine, false)).affected).toBe(0);
    }, { databaseUrl }), 120_000);

    test('#10025: a put keeps a stored ingested_at the trusted column lacks in the row and the file, and leaves the column empty', () => managedBrain(async ({ engine, ctx, root }) => {
      const slug = 'diary/kept-ingested-at';
      const original = '2026-05-30T15:34:11.457Z';
      await operationsByName.put_page.handler(ctx, { slug, content: '---\ntitle: Diary\ntype: note\n---\nBody\n' });
      await settleManagedGitEffects(engine);
      // A page whose stamp predates the server-written column: the frontmatter holds it, the column is empty.
      await withManagedFixtureWrite(engine, ['default'], tx => tx.executeRaw(`UPDATE pages SET frontmatter = frontmatter || jsonb_build_object('ingested_at', $2::text),
        ingested_at = NULL WHERE source_id = 'default' AND slug = $1`, [slug, original]));
      const seeded = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      fs.writeFileSync(path.join(root, `${slug}.md`), serializePageToMarkdown(seeded.page, seeded.tags));
      await operationsByName.put_page.handler(ctx, { slug, content: '---\ntitle: Diary\ntype: note\n---\nBody, edited\n', expected_revision: seeded.revision });
      await settleManagedGitEffects(engine);
      const after = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      expect(after.page.compiled_truth).toContain('Body, edited');
      expect(after.page.frontmatter.ingested_at).toBe(original);
      const [{ ingested_at }] = await engine.executeRaw<{ ingested_at: string | Date }>("SELECT ingested_at FROM pages WHERE source_id = 'default' AND slug = $1", [slug]);
      expect(ingested_at).toBeNull();
      expect(parseMarkdown(fs.readFileSync(path.join(root, `${slug}.md`), 'utf8'), slug).frontmatter.ingested_at).toBe(original);
    }, { databaseUrl }), 120_000);

    // Value: protects=GST-4037 a managed put with explicit provenance stamps the first write's channel, so the first-ingest columns stay as stored; fails_when=the import's own time or source_uri reaches the columns beside the first write's channel; why_new=no managed row passes explicit provenance; seam=none; no_claim=remote puts (provenance-stamps-7873)
    test('GST-4037: a managed put with explicit provenance keeps the first-ingest columns as stored', () => managedBrain(async ({ engine, ctx }) => {
      const slug = 'inbox/managed-reingest';
      await operationsByName.put_page.handler(ctx, { slug, content: '---\ntitle: Seeded\ntype: note\n---\nCaptured body\n' });
      await settleManagedGitEffects(engine);
      await withManagedFixtureWrite(engine, ['default'], tx => tx.executeRaw(`UPDATE pages SET source_kind = 'webhook', source_uri = 'https://example.invalid/first',
        ingested_via = 'webhook', ingested_at = '2026-01-02T03:04:05.123456Z'::timestamptz WHERE source_id = 'default' AND slug = $1`, [slug]));
      const columns = () => engine.executeRaw(`SELECT source_kind, source_uri, ingested_via, to_char(ingested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS micros
        FROM pages WHERE source_id = 'default' AND slug = $1`, [slug]);
      const before = await columns();
      const seeded = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      await operationsByName.put_page.handler(ctx, { slug, content: '---\ntitle: Seeded\ntype: note\n---\nCaptured body, rewritten\n', expected_revision: seeded.revision,
        source_kind: 'capture-cli', source_uri: 'https://example.invalid/second', ingested_via: 'capture-cli' });
      await settleManagedGitEffects(engine);
      expect((await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.compiled_truth).toContain('rewritten');
      expect(await columns()).toEqual(before);
    }, { databaseUrl }), 120_000);

    test('#8009: a page sync holds as file_drift is listed held with its code, never planned; the apply writes exactly the previewed count', () => managedBrain(async brain => {
      const { engine, root } = brain;
      const [clear, held] = ['inbox/managed-clear', 'inbox/managed-held'];
      await remoteDrop(brain, clear);
      const heldPage = await remoteDrop(brain, held);
      // Sync found the file and the row both changed and held the file (file_drift): an owner page write refuses the page.
      fs.appendFileSync(path.join(root, `${held}.md`), '\nAn edit made in the checkout.\n');
      const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id = 'default'");
      await engine.transaction(tx => writeGitHold(tx, { source_id: 'default', incarnation: incarnation!, path: `${held}.md`, source_path: `${held}.md`, slug: held,
        page_id: heldPage.page.id, code: 'file_drift', message: 'The file and the database copy both changed.', upstream_version: null, observed_at: new Date().toISOString(),
        run_id: 'run-a', mode: 'managed', meta: { side: 'both' } } as Parameters<typeof writeGitHold>[1]));
      const dry = await repair(engine, false);
      expect(dry.listing.map((entry: Record<string, string>) => [entry.class, entry.item.split(' ')[0]])).toEqual([['remote', `default:${clear}`], ['held', `default:${held}`]]);
      expect(dry.listing[1].detail).toContain('file_drift');
      expect(dry.affected).toBe(1);
      const applied = await repair(engine, true, dry.preview_hash);
      await settleManagedGitEffects(engine);
      expect(applied.failed).toEqual([]);
      expect(applied.applied).toBe(dry.affected);
      expect(stampsOf((await engine.readPageSnapshot(clear, { sourceId: 'default' }))!.page.frontmatter)).toEqual(STORED);
      expect((await engine.readPageSnapshot(held, { sourceId: 'default' }))!.revision).toBe(heldPage.revision);

      // The apply reads the same holds: a page held after its preview is skipped as held, not a failed write.
      const late = 'inbox/managed-late';
      const latePage = await remoteDrop(brain, late);
      const before = await repair(engine, false);
      expect(before.listing.map((entry: Record<string, string>) => [entry.class, entry.item.split(' ')[0]])).toEqual([['held', `default:${held}`], ['remote', `default:${late}`]]);
      fs.appendFileSync(path.join(root, `${late}.md`), '\nAn edit made in the checkout.\n');
      await engine.transaction(tx => writeGitHold(tx, { source_id: 'default', incarnation: incarnation!, path: `${late}.md`, source_path: `${late}.md`, slug: late,
        page_id: latePage.page.id, code: 'file_drift', message: 'The file and the database copy both changed.', upstream_version: null, observed_at: new Date().toISOString(),
        run_id: 'run-b', mode: 'managed', meta: { side: 'both' } } as Parameters<typeof writeGitHold>[1]));
      const skipped = await repair(engine, true, before.preview_hash);
      expect(skipped.failed).toEqual([]);
      expect([skipped.applied, skipped.outcomes]).toEqual([0, { held: 1 }]);
      expect((await engine.readPageSnapshot(late, { sourceId: 'default' }))!.revision).toBe(latePage.revision);
    }, { databaseUrl }), 120_000);
  });
}

// Value: protects=the verdict rules (restore target, later local edits, lower-only planning); fails_when=a rule raises a tier or restores over an owner edit; why_new=the engine cases above seed one shape each; seam=none; no_claim=SQL reads (covered above)
describe('#7891 analyzePageDrift', () => {
  const snap = (frontmatter: Record<string, unknown>, writer: 'remote' | 'local' | 'unattributed' = 'local') => ({ frontmatter, writer, request_id: null });
  const columns = { source_kind: null, ingested_via: null, ingested_at: null };

  test('a stamp a remote write removed is restored from the snapshot before it, and the page is lowered to its cap', () => {
    const verdict = analyzePageDrift({ chain: [snap({ ingested_via: 'webhook' }), snap({}, 'remote')], stored: 'unknown', columns })!;
    expect(verdict).toMatchObject({ class: 'remote', marker_lost: true, stamps_rewritten: true });
    expect(verdict.restore).toMatchObject({ stamps: { ingested_via: 'webhook' }, marker: 'external_untrusted', tier: 'external_untrusted' });
  });
  test('a later local edit of the same stamp makes the page needs_review, with no planned write', () => {
    const verdict = analyzePageDrift({ chain: [snap({ ingested_via: 'webhook' }), snap({}, 'remote'), snap({ ingested_via: 'manual' }, 'local')], stored: 'unknown', columns })!;
    expect(verdict.class).toBe('needs_review');
    expect(verdict.restore).toBeUndefined();
  });
  test('the trusted column wins over the history, and the plan never lifts a cap the live page has', () => {
    const verdict = analyzePageDrift({ chain: [snap({ source_kind: 'webhook' }), snap({ source_kind: 'put_page' }, 'remote')], stored: 'agent_written',
      columns: { ...columns, source_kind: 'email' } })!;
    expect(verdict.restore!.stamps).toEqual({ source_kind: 'email' });
    expect(verdict.restore!.tier).toBe('external_untrusted');
  });
  test('a remote write that only lowered a stamp keeps the live cap', () => {
    const verdict = analyzePageDrift({ chain: [snap({ source_kind: 'manual' }), snap({ source_kind: 'webhook' }, 'remote')], stored: 'unknown', columns })!;
    expect(verdict.restore!.frontmatter.trust_tier).toBe('external_untrusted');
  });
  test('#10025: an ingested_at a remote write added to a page that had none is kept, not removed', () => {
    expect(analyzePageDrift({ chain: [snap({ source_kind: 'webhook' }), snap({ source_kind: 'webhook', ingested_at: '2026-05-30T15:34:11.457Z' }, 'remote')],
      stored: 'unknown', columns }, { includeAmbiguous: true })).toBeNull();
  });
  test('an unchanged history reports nothing', () => {
    expect(analyzePageDrift({ chain: [snap({ ingested_via: 'webhook' }), snap({ ingested_via: 'webhook' }, 'remote')], stored: 'unknown', columns })).toBeNull();
  });
});
