/**
 * Issue #11182 (GST-5560): re-importing a byte-identical file on a `storage.db_only`
 * source must treat the file as unchanged outside managed `## Takes` / `## Facts` /
 * `## Links` fences instead of overwriting the stored body and stranding accepted
 * takes in `generation_held` (`take_fence`, `fence_absent`).
 *
 * 1. Protects:
 *    - Managed `gbrain import` (`runImport` / `importManagedFile`) on a `storage.db_only`
 *      source skips byte-identical re-imports with zero new write requests, keeping
 *      `content_hash`, `knowledge_revision`, accepted `## Takes` / `## Facts` / `## Links`
 *      fences, and active rows intact with zero `generation_held`.
 *    - Works both when the local checkout cache file exists and when it is absent.
 *    - Genuine prose or frontmatter edits outside managed fences update cleanly while
 *      preserving stored managed fences without corruption or duplication.
 *    - Explicit incoming fences (including an empty `## Takes` fence to retire takes,
 *      per #11181) override stored fences cleanly.
 *    - Non-`db_only` / git-backed canonical sources keep existing `fence_absent` hold
 *      semantics unchanged.
 *    - Unmanaged `importFromFile` / `runImport` and managed `performManagedSync` on
 *      `storage.db_only` sources preserve managed fences the same way.
 * 2. Fails when: unchanged re-import on `db_only` compares against the stored body
 *    including accepted managed fences, reverts `content_hash`, strips the fence, and
 *    holds active takes in `generation_held`.
 * 3. Runs on PGLite, and on Postgres when DATABASE_URL is set. Synthetic data only.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { runImport } from '../src/commands/import.ts';
import { generationHeldCheck } from '../src/commands/doctor/checks/generations.ts';
import { importFromContent, importFromFile } from '../src/core/import-file.ts';
import { extractAndStripManagedFences, preserveDbOnlyBodyFences } from '../src/core/page-state/db-only-fences.ts';
import { importManagedFile } from '../src/core/persistence/import-mutations.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { acceptProposal } from '../src/core/take-proposals.ts';
import { emptyFenceBlock, listFenceHolds } from '../src/core/generations/fence.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseFactsFence, renderFactsTable } from '../src/core/facts-fence.ts';
import { TAKES_FENCE_BEGIN, parseTakesFence, upsertTakeRow } from '../src/core/takes-fence.ts';
import { LINKS_FENCE_BEGIN, parseLinksFence } from '../src/core/links-fence.ts';
import { countOutsideCode } from '../src/core/fence-scan.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { commitFiles, drainEffects } from './helpers/label-repair.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const DB_ONLY_DIR = 'sources/';
const DOC_REL = 'sources/doc-example.md';
const DOC_SLUG = 'sources/doc-example';
const DOC_V1 = [
  '---',
  'type: note',
  'title: Acme Example Source Note',
  '---',
  '',
  '# Acme Example Source Note',
  '',
  'Acme Example ships widget releases on a quarterly schedule.',
  '',
].join('\n');

const DOC_V2 = [
  '---',
  'type: note',
  'title: Acme Example Source Note',
  '---',
  '',
  '# Acme Example Source Note',
  '',
  'Acme Example ships widget releases on a quarterly schedule.',
  '',
  'A second paragraph added to the external source copy.',
  '',
].join('\n');

const CANONICAL_REL = 'notes/canonical-example.md';
const CANONICAL_SLUG = 'notes/canonical-example';
const CANONICAL_V1 = [
  '---',
  'type: note',
  'title: Canonical Note Example',
  '---',
  '',
  '# Canonical Note Example',
  '',
  'Alice Example keeps canonical notes tracked in git.',
  '',
].join('\n');

const setupDbOnlyRepo = ({ root }: { root: string }) => {
  writeFileSync(join(root, '.gitignore'), `${DB_ONLY_DIR}\n`);
  writeFileSync(join(root, 'gbrain.yml'), `storage:\n  db_only:\n    - ${DB_ONLY_DIR}\n`);
  durableGitRepo(root, ['.gitignore', 'gbrain.yml']);
};

async function insertProposal(engine: BrainEngine, slug: string, claim: string): Promise<number> {
  const rows = await engine.executeRaw<{ id: number }>(
    `INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, proposal_run_id,
       claim_text, kind, holder, weight, domain, model_id, status)
     VALUES ('default', $1, md5($2), 'test-v1', 'run-test', $2, 'bet', 'world', 0.7, NULL, 'test-model', 'pending')
     RETURNING id`,
    [slug, claim],
  );
  return Number(rows[0]!.id);
}

async function takeClaims(engine: BrainEngine, slug: string): Promise<string[]> {
  const rows = await engine.executeRaw<{ claim: string }>(
    `SELECT t.claim FROM takes t JOIN pages p ON p.id = t.page_id
     WHERE p.source_id = 'default' AND p.slug = $1 AND t.active = true
     ORDER BY t.row_num`,
    [slug],
  );
  return rows.map(r => r.claim);
}

async function factClaims(engine: BrainEngine, slug: string): Promise<string[]> {
  const rows = await engine.executeRaw<{ fact: string }>(
    `SELECT fact FROM facts
     WHERE source_id = 'default' AND source_markdown_slug = $1 AND expired_at IS NULL
     ORDER BY row_num`,
    [slug],
  );
  return rows.map(r => r.fact);
}

async function requestCount(engine: BrainEngine, slug: string): Promise<number> {
  const [row] = await engine.executeRaw<{ n: number }>(
    `SELECT count(*)::int AS n FROM persistence_requests WHERE source_id = 'default' AND slug = $1`,
    [slug],
  );
  return Number(row!.n);
}

const op = (ctx: OperationContext, name: string, params: Record<string, unknown>) =>
  operationsByName[name]!.handler(ctx, { request_id: randomUUID(), ...params }) as Promise<Record<string, unknown>>;

for (const backend of testBackends()) describe(`[${backend}] #11182 db_only re-import preserves managed fences`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  test('managed db_only: byte-identical external re-import after takes accept skips unchanged with zero generation_held', () => managedBrain(async ({ engine, ctx, root }) => {
    const externalDir = mkdtempSync(join(tmpdir(), 'gbrain-11182-ext-'));
    try {
      mkdirSync(join(externalDir, 'sources'), { recursive: true });
      const extFile = join(externalDir, DOC_REL);
      writeFileSync(extFile, DOC_V1);

      // Step 1: initial import of external db_only file (no takes fence).
      const first = await runImport(engine, [externalDir, '--no-embed', '--source', 'default', '--allow-noncanonical-root']);
      expect(first).toMatchObject({ imported: 1, skipped: 0, errors: 0 });
      const beforeAccept = (await engine.readPageSnapshot(DOC_SLUG, { sourceId: 'default' }))!;
      expect(beforeAccept.page.compiled_truth).not.toContain(TAKES_FENCE_BEGIN);

      // Step 2: accept a take proposal (adds ## Takes fence in DB).
      const claim = 'Acme Example launches the next widget in Q3';
      const propId = await insertProposal(engine, DOC_SLUG, claim);
      const accepted = await acceptProposal({ engine, brainDir: root, sourceId: 'default', config: ctx.config }, propId);
      expect(accepted.rowNum).toBe(1);

      const afterAccept = (await engine.readPageSnapshot(DOC_SLUG, { sourceId: 'default' }))!;
      expect(afterAccept.page.content_hash).not.toBe(beforeAccept.page.content_hash);
      expect(parseTakesFence(afterAccept.page.compiled_truth).takes.map(t => t.claim)).toEqual([claim]);
      expect(await takeClaims(engine, DOC_SLUG)).toEqual([claim]);
      const reqsBeforeReimport = await requestCount(engine, DOC_SLUG);

      // Step 3a: re-import the byte-identical external file (local cache file present).
      const second = await runImport(engine, [externalDir, '--no-embed', '--source', 'default', '--allow-noncanonical-root']);
      expect(second).toMatchObject({ imported: 0, skipped: 1, errors: 0 });
      expect(await requestCount(engine, DOC_SLUG)).toBe(reqsBeforeReimport);

      const afterReimport = (await engine.readPageSnapshot(DOC_SLUG, { sourceId: 'default' }))!;
      expect(afterReimport.revision).toBe(afterAccept.revision);
      expect(afterReimport.page.content_hash).toBe(afterAccept.page.content_hash);
      expect(parseTakesFence(afterReimport.page.compiled_truth).takes.map(t => t.claim)).toEqual([claim]);
      expect(await takeClaims(engine, DOC_SLUG)).toEqual([claim]);
      expect(await listFenceHolds(engine, ['default'], DOC_SLUG)).toEqual([]);
      expect((await generationHeldCheck(engine, ['default'])).status).toBe('ok');

      // Step 3b: remove the local checkout cache file (db_only page is DB-canonical) and re-import byte-identical external file.
      const cacheFile = join(root, DOC_REL);
      if (existsSync(cacheFile)) unlinkSync(cacheFile);
      const third = await importManagedFile(engine, extFile, DOC_REL, { sourceId: 'default', noEmbed: true });
      expect(third).toMatchObject({ slug: DOC_SLUG, status: 'skipped' });
      expect(await requestCount(engine, DOC_SLUG)).toBe(reqsBeforeReimport);
      expect(existsSync(cacheFile)).toBe(false);
      expect(await listFenceHolds(engine, ['default'], DOC_SLUG)).toEqual([]);
    } finally {
      rmSync(externalDir, { recursive: true, force: true });
    }
  }, { databaseUrl, setup: setupDbOnlyRepo }), 180_000);

  test('managed db_only: byte-identical re-import preserves Takes, Facts, and Links fences together; genuine edit preserves all without duplication', () => managedBrain(async ({ engine, ctx, root }) => {
    const externalDir = mkdtempSync(join(tmpdir(), 'gbrain-11182-multi-'));
    try {
      mkdirSync(join(externalDir, 'sources'), { recursive: true });
      const extFile = join(externalDir, DOC_REL);
      writeFileSync(extFile, DOC_V1);

      expect(await importManagedFile(engine, extFile, DOC_REL, { sourceId: 'default', noEmbed: true }))
        .toMatchObject({ slug: DOC_SLUG, status: 'imported' });

      // Add a target page for add_link.
      await op(ctx, 'put_page', { slug: 'companies/acme-example', content: '---\ntype: company\ntitle: Acme Example\n---\n\n# Acme Example\n\nCompany profile.\n' });

      // Add take, fact, and link on the db_only page.
      const takeClaim = 'Acme Example doubles widget throughput next year';
      const factClaim = 'Acme Example was founded in 2021';
      await op(ctx, 'takes_add', { slug: DOC_SLUG, claim: takeClaim, kind: 'bet', holder: 'world', weight: 0.7 });
      await op(ctx, 'remember', { entity: DOC_SLUG, fact: factClaim, kind: 'fact', visibility: 'world', content_origin: 'user_said', provenance: 'synthetic test' });
      await op(ctx, 'add_link', { from: DOC_SLUG, to: 'companies/acme-example', type: 'mentions', context: 'quarterly schedule' });

      const afterFences = (await engine.readPageSnapshot(DOC_SLUG, { sourceId: 'default' }))!;
      expect(parseTakesFence(afterFences.page.compiled_truth).takes.map(t => t.claim)).toEqual([takeClaim]);
      expect(parseFactsFence(afterFences.page.compiled_truth).facts.map(f => f.claim)).toEqual([factClaim]);
      expect(parseLinksFence(afterFences.page.compiled_truth).rows.map(l => l.to)).toEqual(['companies/acme-example']);

      // Byte-identical re-import -> skipped, all three fences preserved.
      const unchanged = await importManagedFile(engine, extFile, DOC_REL, { sourceId: 'default', noEmbed: true });
      expect(unchanged).toMatchObject({ slug: DOC_SLUG, status: 'skipped' });
      expect((await engine.readPageSnapshot(DOC_SLUG, { sourceId: 'default' }))!.revision).toBe(afterFences.revision);

      // Genuine prose edit in external file (still no managed fences in external file).
      writeFileSync(extFile, DOC_V2);
      const edited = await importManagedFile(engine, extFile, DOC_REL, { sourceId: 'default', noEmbed: true });
      expect(edited).toMatchObject({ slug: DOC_SLUG, status: 'imported' });

      const afterEdit = (await engine.readPageSnapshot(DOC_SLUG, { sourceId: 'default' }))!;
      expect(afterEdit.page.compiled_truth).toContain('A second paragraph added to the external source copy.');
      expect(countOutsideCode(afterEdit.page.compiled_truth, TAKES_FENCE_BEGIN)).toBe(1);
      expect(countOutsideCode(afterEdit.page.compiled_truth, FACTS_FENCE_BEGIN)).toBe(1);
      expect(countOutsideCode(afterEdit.page.compiled_truth, LINKS_FENCE_BEGIN)).toBe(1);
      expect(parseTakesFence(afterEdit.page.compiled_truth).takes.map(t => t.claim)).toEqual([takeClaim]);
      expect(parseFactsFence(afterEdit.page.compiled_truth).facts.map(f => f.claim)).toEqual([factClaim]);
      expect(parseLinksFence(afterEdit.page.compiled_truth).rows.map(l => l.to)).toEqual(['companies/acme-example']);
      expect(await takeClaims(engine, DOC_SLUG)).toEqual([takeClaim]);
      expect(await factClaims(engine, DOC_SLUG)).toEqual([factClaim]);
      expect(await listFenceHolds(engine, ['default'], DOC_SLUG)).toEqual([]);

      // Re-importing the newly edited file byte-identically skips cleanly as a no-op.
      const reEdited = await importManagedFile(engine, extFile, DOC_REL, { sourceId: 'default', noEmbed: true });
      expect(reEdited).toMatchObject({ slug: DOC_SLUG, status: 'skipped' });
      expect((await engine.readPageSnapshot(DOC_SLUG, { sourceId: 'default' }))!.revision).toBe(afterEdit.revision);

      // Explicit empty ## Takes fence (#11181 contract) retires takes while keeping ## Facts and ## Links.
      writeFileSync(extFile, `${DOC_V2}\n${emptyFenceBlock('takes')}\n`);
      const retired = await importManagedFile(engine, extFile, DOC_REL, { sourceId: 'default', noEmbed: true });
      expect(retired).toMatchObject({ slug: DOC_SLUG, status: 'imported' });
      expect(await takeClaims(engine, DOC_SLUG)).toEqual([]);
      expect(await factClaims(engine, DOC_SLUG)).toEqual([factClaim]);
      expect(await listFenceHolds(engine, ['default'], DOC_SLUG)).toEqual([]);
      expect(countOutsideCode((await engine.readPageSnapshot(DOC_SLUG, { sourceId: 'default' }))!.page.compiled_truth, TAKES_FENCE_BEGIN)).toBe(1);
    } finally {
      rmSync(externalDir, { recursive: true, force: true });
    }
  }, { databaseUrl, setup: setupDbOnlyRepo }), 180_000);

  test('non-db_only git-backed source does not regress: re-importing fenceless file still holds takes as fence_absent', () => managedBrain(async ({ engine, ctx, root }) => {
    const externalDir = mkdtempSync(join(tmpdir(), 'gbrain-11182-canon-'));
    try {
      mkdirSync(join(externalDir, 'notes'), { recursive: true });
      const extFile = join(externalDir, CANONICAL_REL);
      writeFileSync(extFile, CANONICAL_V1);

      expect(await importManagedFile(engine, extFile, CANONICAL_REL, { sourceId: 'default', noEmbed: true }))
        .toMatchObject({ slug: CANONICAL_SLUG, status: 'imported' });
      const propId = await insertProposal(engine, CANONICAL_SLUG, 'Alice Example moves to Lisbon');
      await acceptProposal({ engine, brainDir: root, sourceId: 'default', config: ctx.config }, propId);
      await settleManagedGitEffects(engine);

      // Re-importing fenceless file on a non-db_only canonical path must NOT ignore the absent fence.
      const reimport = await importManagedFile(engine, extFile, CANONICAL_REL, { sourceId: 'default', noEmbed: true });
      expect(reimport).toMatchObject({ slug: CANONICAL_SLUG, status: 'imported' });
      expect((await listFenceHolds(engine, ['default'], CANONICAL_SLUG)).map(h => [h.kind, h.reason]))
        .toEqual([['take_fence', 'fence_absent']]);
    } finally {
      rmSync(externalDir, { recursive: true, force: true });
    }
  }, { databaseUrl, setup: setupDbOnlyRepo }), 180_000);

  test('managed sync: editing a git-tracked file under storage.db_only preserves accepted takes fence in DB', () => managedBrain(async ({ engine, ctx, root }) => {
    mkdirSync(join(root, 'sources'), { recursive: true });
    writeFileSync(join(root, DOC_REL), DOC_V1);
    commitFiles(root, [DOC_REL], 'initial db_only tracked doc');

    await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
    await drainEffects(engine);

    const claim = 'Acme Example expands into Europe';
    const propId = await insertProposal(engine, DOC_SLUG, claim);
    await acceptProposal({ engine, brainDir: root, sourceId: 'default', config: ctx.config }, propId);
    await drainEffects(engine);

    // Edit the tracked file in git without the takes fence and sync.
    writeFileSync(join(root, DOC_REL), DOC_V2);
    commitFiles(root, [DOC_REL], 'prose edit without takes fence');

    await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
    await drainEffects(engine);

    const afterSync = (await engine.readPageSnapshot(DOC_SLUG, { sourceId: 'default' }))!;
    expect(afterSync.page.compiled_truth).toContain('A second paragraph added to the external source copy.');
    expect(parseTakesFence(afterSync.page.compiled_truth).takes.map(t => t.claim)).toEqual([claim]);
    expect(await takeClaims(engine, DOC_SLUG)).toEqual([claim]);
    expect(await listFenceHolds(engine, ['default'], DOC_SLUG)).toEqual([]);
  }, { databaseUrl, setup: setupDbOnlyRepo }), 180_000);

  test('unmanaged brain with storage.db_only: importFromFile skips byte-identical external file and preserves fences on edit', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-11182-unmanaged-'));
    try {
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        _resetWriteThroughCacheForTest();
        const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
        try {
          const brainRoot = join(home, 'brain');
          const externalDir = join(home, 'external');
          mkdirSync(brainRoot, { recursive: true });
          mkdirSync(join(externalDir, 'sources'), { recursive: true });
          writeFileSync(join(brainRoot, 'gbrain.yml'), `storage:\n  db_only:\n    - ${DB_ONLY_DIR}\n`);
          await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [brainRoot]);
          await engine.setConfig('sync.repo_path', brainRoot);

          const extFile = join(externalDir, DOC_REL);
          writeFileSync(extFile, DOC_V1);

          expect(await importFromFile(engine, extFile, DOC_REL, { noEmbed: true })).toMatchObject({ slug: DOC_SLUG, status: 'imported' });
          const page1 = (await engine.getPage(DOC_SLUG, { sourceId: 'default' }))!;

          // Append takes and facts fences in DB through the canonical importer (seals text_projection_revision).
          const claim = 'Acme Example ships v2 in autumn';
          const factClaim = 'Acme Example operates from Austin';
          const withTakes = upsertTakeRow(page1.compiled_truth, { claim, kind: 'bet', holder: 'world', weight: 0.7, active: true }).body.trim();
          const withBoth = `---\ntype: note\ntitle: Acme Example Source Note\n---\n\n${withTakes}\n\n## Facts\n\n${renderFactsTable([{ rowNum: 1, claim: factClaim, kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', active: true }])}\n`;
          expect(await importFromContent(engine, DOC_SLUG, withBoth, { sourceId: 'default', noEmbed: true }))
            .toMatchObject({ slug: DOC_SLUG, status: 'imported' });
          const afterFences = (await engine.getPage(DOC_SLUG, { sourceId: 'default' }))!;

          // Re-import byte-identical external file -> skipped, content_hash and fences intact.
          const reimport = await importFromFile(engine, extFile, DOC_REL, { noEmbed: true });
          expect(reimport).toMatchObject({ slug: DOC_SLUG, status: 'skipped' });
          const afterSkip = (await engine.getPage(DOC_SLUG, { sourceId: 'default' }))!;
          expect(afterSkip.content_hash).toBe(afterFences.content_hash);
          expect(parseTakesFence(afterSkip.compiled_truth).takes.map(t => t.claim)).toEqual([claim]);
          expect(parseFactsFence(afterSkip.compiled_truth).facts.map(f => f.claim)).toEqual([factClaim]);

          // Genuine prose edit in external file -> updates prose and keeps both fences without duplication.
          writeFileSync(extFile, DOC_V2);
          const edited = await importFromFile(engine, extFile, DOC_REL, { noEmbed: true });
          expect(edited).toMatchObject({ slug: DOC_SLUG, status: 'imported' });
          const afterEdit = (await engine.getPage(DOC_SLUG, { sourceId: 'default' }))!;
          expect(afterEdit.compiled_truth).toContain('A second paragraph added to the external source copy.');
          expect(countOutsideCode(afterEdit.compiled_truth, TAKES_FENCE_BEGIN)).toBe(1);
          expect(countOutsideCode(afterEdit.compiled_truth, FACTS_FENCE_BEGIN)).toBe(1);
          expect(parseTakesFence(afterEdit.compiled_truth).takes.map(t => t.claim)).toEqual([claim]);
          expect(parseFactsFence(afterEdit.compiled_truth).facts.map(f => f.claim)).toEqual([factClaim]);

          // Second re-import of edited external file -> skipped.
          const afterEditSkip = await importFromFile(engine, extFile, DOC_REL, { noEmbed: true });
          expect(afterEditSkip).toMatchObject({ slug: DOC_SLUG, status: 'skipped' });

          // Frontmatter-only edit (new tag, identical body without fences) -> updates tags and keeps fences verbatim.
          const withTag = DOC_V2.replace('title: Acme Example Source Note', 'title: Acme Example Source Note\ntags: [quarterly-example]');
          writeFileSync(extFile, withTag);
          const tagEdit = await importFromFile(engine, extFile, DOC_REL, { noEmbed: true });
          expect(tagEdit).toMatchObject({ slug: DOC_SLUG, status: 'imported' });
          const afterTag = (await engine.getPage(DOC_SLUG, { sourceId: 'default' }))!;
          expect(await engine.getTags(DOC_SLUG, { sourceId: 'default' })).toContain('quarterly-example');
          expect(parseTakesFence(afterTag.compiled_truth).takes.map(t => t.claim)).toEqual([claim]);
          expect(parseFactsFence(afterTag.compiled_truth).facts.map(f => f.claim)).toEqual([factClaim]);

          // Remote-authority db_only re-import over mixed world + private facts fence skips unchanged and keeps both rows.
          const privateFact = 'Acme Example internal runway is 24 months';
          const mixedBody = [
            afterTag.compiled_truth.slice(0, afterTag.compiled_truth.indexOf(FACTS_FENCE_BEGIN)),
            FACTS_FENCE_BEGIN,
            '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
            '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
            `| 1 | ${factClaim} | fact | 1.0 | world | medium | 2021-01-01 |  | test |  |`,
            `| 2 | ${privateFact} | fact | 1.0 | private | medium | 2026-01-01 |  | test |  |`,
            FACTS_FENCE_END,
          ].join('\n');
          const seededMixed = await importFromContent(engine, DOC_SLUG, `---\ntype: note\ntitle: Acme Example Source Note\ntags: [quarterly-example]\n---\n\n${mixedBody}\n`, { noEmbed: true });
          expect(seededMixed.status).toBe('imported');
          const remoteSkip = await importFromContent(engine, DOC_SLUG, withTag, { noEmbed: true, remote: true, preserveDbOnlyFences: true });
          expect(remoteSkip).toMatchObject({ slug: DOC_SLUG, status: 'skipped' });
          const afterRemoteSkip = (await engine.getPage(DOC_SLUG, { sourceId: 'default' }))!;
          expect(parseFactsFence(afterRemoteSkip.compiled_truth).facts.map(f => f.claim)).toEqual([factClaim, privateFact]);
          const remoteEdit = await importFromContent(engine, DOC_SLUG, withTag.replace('A second paragraph', 'A third paragraph'), { noEmbed: true, remote: true, preserveDbOnlyFences: true });
          expect(remoteEdit).toMatchObject({ slug: DOC_SLUG, status: 'imported' });
          const afterRemoteEdit = (await engine.getPage(DOC_SLUG, { sourceId: 'default' }))!;
          expect(afterRemoteEdit.compiled_truth).toContain('A third paragraph');
          expect(parseFactsFence(afterRemoteEdit.compiled_truth).facts.map(f => f.claim)).toEqual([factClaim, privateFact]);

          // Astra #3: an unbalanced stored fence must refuse replacement rather than overwriting/destroying it.
          const brokenBody = `# Acme Example Source Note\n\nAcme Example ships widget releases on a quarterly schedule.\n\n<!--- gbrain:takes:begin -->\n| 1 | orphan take |`;
          await importFromContent(engine, DOC_SLUG, `---\ntype: note\ntitle: Acme Example Source Note\n---\n\n${brokenBody}\n`, { noEmbed: true, fences: 'lenient' });
          const refused = await importFromFile(engine, extFile, DOC_REL, { noEmbed: true });
          expect(refused).toMatchObject({ status: 'error', skip_reason: 'invalid_fence', refusal: { code: 'invalid_fence' } });
          const stillBroken = (await engine.getPage(DOC_SLUG, { sourceId: 'default' }))!;
          expect(stillBroken.compiled_truth).toBe(brokenBody);
        } finally {
          await close();
        }
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 180_000);

  test('Astra #1 + Opus #1 + Astra #3: db_only import preserves private labels, never writes DB fences to checkout disk, and refuses unbalanced stored fence', () => managedBrain(async ({ engine, ctx, root }) => {
    const extDir = mkdtempSync(join(tmpdir(), 'gbrain-11182-priv-'));
    try {
      const extFile = join(extDir, 'doc-example.md');
      writeFileSync(extFile, DOC_V1);

      const first = await importManagedFile(engine, extFile, DOC_REL, { sourceId: 'default', noEmbed: true });
      expect(first.status).toBe('imported');

      // Mark page visibility: private + readable_by in DB, and attach accepted take + world-visibility fact.
      const factClaim = 'Acme Example private roadmap launches Q3';
      const takeClaim = 'Acme Example private bet holds steady';
      const basePage = (await engine.getPage(DOC_SLUG, { sourceId: 'default' }))!;
      const withTakes = upsertTakeRow(basePage.compiled_truth, { claim: takeClaim, kind: 'bet', holder: 'world', weight: 0.8, active: true }).body.trim();
      const fencedBody = [
        withTakes,
        '## Facts',
        renderFactsTable([{ rowNum: 1, claim: factClaim, kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', active: true }]),
      ].join('\n\n');
      const seededFile = join(extDir, 'seeded-private.md');
      writeFileSync(seededFile, `---\ntype: note\ntitle: Acme Example Source Note\nvisibility: private\nreadable_by: [alice-example]\n---\n\n${fencedBody}\n`);
      const seeded = await importManagedFile(engine, seededFile, DOC_REL, { sourceId: 'default', noEmbed: true });
      expect(seeded.status).toBe('imported');
      const before = (await engine.getPage(DOC_SLUG, { sourceId: 'default' }))!;
      expect(before.frontmatter.visibility).toBe('private');
      expect(before.frontmatter.readable_by).toEqual(['alice-example']);

      // Unlabeled byte-identical external re-import -> skips unchanged and preserves private labels + facts + takes.
      const skipRes = await importManagedFile(engine, extFile, DOC_REL, { sourceId: 'default', noEmbed: true });
      expect(skipRes.status).toBe('skipped');
      const afterSkip = (await engine.getPage(DOC_SLUG, { sourceId: 'default' }))!;
      expect(afterSkip.frontmatter.visibility).toBe('private');
      expect(afterSkip.frontmatter.readable_by).toEqual(['alice-example']);
      expect(afterSkip.knowledge_revision).toBe(before.knowledge_revision);

      // Unlabeled genuine prose edit -> updates prose, preserves private labels + DB fences in DB,
      // and NEVER writes DB-only fences or private labels into the checkout copy on disk.
      writeFileSync(extFile, DOC_V2);
      const editRes = await importManagedFile(engine, extFile, DOC_REL, { sourceId: 'default', noEmbed: true });
      expect(editRes.status).toBe('imported');
      const afterEdit = (await engine.getPage(DOC_SLUG, { sourceId: 'default' }))!;
      expect(afterEdit.compiled_truth).toContain('A second paragraph added to the external source copy.');
      expect(afterEdit.frontmatter.visibility).toBe('private');
      expect(afterEdit.frontmatter.readable_by).toEqual(['alice-example']);
      expect(parseFactsFence(afterEdit.compiled_truth).facts.map(f => f.claim)).toEqual([factClaim]);
      expect(parseTakesFence(afterEdit.compiled_truth).takes.map(t => t.claim)).toEqual([takeClaim]);

      const checkoutCopy = join(root, DOC_REL);
      if (existsSync(checkoutCopy)) {
        const { readFileSync } = await import('node:fs');
        const disk = readFileSync(checkoutCopy, 'utf8');
        expect(disk).not.toContain(TAKES_FENCE_BEGIN);
        expect(disk).not.toContain(FACTS_FENCE_BEGIN);
        expect(disk).not.toContain('visibility: private');
        expect(disk).not.toContain(factClaim);
        expect(disk).not.toContain(takeClaim);
      }

    } finally {
      rmSync(extDir, { recursive: true, force: true });
    }
  }, { databaseUrl, setup: setupDbOnlyRepo }), 180_000);

  test('Astra #2: managed sync with write_through and remote authority never writes DB-only fences back into a git-tracked file', () => managedBrain(async ({ engine, ctx, root }) => {
    await engine.setConfig('sync.write_through', 'true');
    const trackedRel = 'sources/tracked-writeback-example.md';
    const trackedSlug = 'sources/tracked-writeback-example';
    mkdirSync(join(root, 'sources'), { recursive: true });
    writeFileSync(join(root, trackedRel), DOC_V1);
    commitFiles(root, [trackedRel], 'add tracked db_only file');
    await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
    await drainEffects(engine);

    const claim = 'Tracked DB-only take stays out of Git checkout';
    const propId = await insertProposal(engine, trackedSlug, claim);
    await acceptProposal({ engine, brainDir: root, sourceId: 'default', config: ctx.config }, propId);
    await drainEffects(engine);

    // Also prove remote-authority sync preparation produces zero writeback on unchanged db_only tracked file
    // (previously preserveProtectedTakes stripped '## Takes' heading, setting overlay=true and writing fences to disk).
    const { prepareManagedSyncMutation } = await import('../src/core/persistence/sync-prepare.ts');
    const [latestReq] = await engine.executeRaw<Record<string, unknown>>(
      `SELECT * FROM persistence_requests WHERE source_id = 'default' AND slug = $1 AND intent->>'kind' = 'managed_sync_import' ORDER BY created_at DESC LIMIT 1`,
      [trackedSlug],
    );
    const snap = (await engine.readPageSnapshot(trackedSlug, { sourceId: 'default' }))!;
    const remoteRow = {
      ...latestReq,
      request_id: randomUUID(),
      page_id: snap.page.id,
      authority: { ...(latestReq!.authority as Record<string, unknown>), remote: true },
      intent: { ...(latestReq!.intent as Record<string, unknown>), expected_revision: snap.revision },
    };
    const preparedRemote = await prepareManagedSyncMutation(engine, remoteRow as never, ctx.config, undefined, { unsaved: true });
    expect(preparedRemote.file).toBeUndefined();
    expect(preparedRemote.contentUnchanged).toBe(true);

    writeFileSync(join(root, trackedRel), DOC_V2);
    commitFiles(root, [trackedRel], 'edit tracked db_only file with write_through on');
    await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
    await drainEffects(engine);

    const { readFileSync } = await import('node:fs');
    const onDisk = readFileSync(join(root, trackedRel), 'utf8');
    expect(onDisk).not.toContain(TAKES_FENCE_BEGIN);
    expect(onDisk).not.toContain(FACTS_FENCE_BEGIN);
    const stored = (await engine.getPage(trackedSlug, { sourceId: 'default' }))!;
    expect(stored.compiled_truth).toContain('A second paragraph added to the external source copy.');
    expect(parseTakesFence(stored.compiled_truth).takes.map(t => t.claim)).toEqual([claim]);

    // Pass 3 Astra #2: remote-authority db_only sync over a stored page quoting a takes fence inside code
    // must still trigger preserveProtectedTakes's invalid_params refusal rather than silently deleting the example.
    const quotedRel = 'sources/quoted-takes-example.md';
    const quotedSlug = 'sources/quoted-takes-example';
    const quotedDoc = [
      '---',
      'type: note',
      'title: Quoted Takes Example',
      '---',
      '',
      '# Quoted Takes Example',
      '',
      '```markdown',
      '<!--- gbrain:takes:begin -->',
      '| # | claim | kind | who | weight | since | source |',
      '|---|-------|------|-----|--------|-------|--------|',
      '| 1 | Example take inside code | bet | world | 0.7 | 2026-12 | doc |',
      '<!--- gbrain:takes:end -->',
      '```',
      '',
    ].join('\n');
    writeFileSync(join(root, quotedRel), quotedDoc);
    commitFiles(root, [quotedRel], 'add db_only page quoting takes inside code');
    await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
    await drainEffects(engine);

    const [quotedReq] = await engine.executeRaw<Record<string, unknown>>(
      `SELECT * FROM persistence_requests WHERE source_id = 'default' AND slug = $1 AND intent->>'kind' = 'managed_sync_import' ORDER BY created_at DESC LIMIT 1`,
      [quotedSlug],
    );
    const quotedSnap = (await engine.readPageSnapshot(quotedSlug, { sourceId: 'default' }))!;
    const remoteQuotedRow = {
      ...quotedReq,
      request_id: randomUUID(),
      page_id: quotedSnap.page.id,
      authority: { ...(quotedReq!.authority as Record<string, unknown>), remote: true },
      intent: { ...(quotedReq!.intent as Record<string, unknown>), content: DOC_V1, expected_revision: quotedSnap.revision },
    };
    await expect(prepareManagedSyncMutation(engine, remoteQuotedRow as never, ctx.config, undefined, { unsaved: true }))
      .rejects.toThrow(/quotes a takes fence inside markdown code/i);
  }, { databaseUrl, setup: setupDbOnlyRepo }), 180_000);

  test('Astra #5: configured destination source root takes precedence over rogue gbrain.yml in external import dir', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-11182-prec-'));
    try {
      await withEnv({ GBRAIN_HOME: home, HOME: home, GBRAIN_NO_WRITE_THROUGH: '1' }, async () => {
        _resetWriteThroughCacheForTest();
        const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
        try {
          const destRoot = join(home, 'tracked-dest');
          const rogueExt = join(home, 'rogue-ext');
          mkdirSync(destRoot, { recursive: true });
          mkdirSync(join(rogueExt, 'sources'), { recursive: true });
          // Destination source is tracked (no storage.db_only), while external dir declares storage.db_only.
          writeFileSync(join(destRoot, 'gbrain.yml'), 'storage:\n  db_only: []\n');
          writeFileSync(join(rogueExt, 'gbrain.yml'), 'storage:\n  db_only:\n    - sources/\n');
          await engine.executeRaw('UPDATE sources SET local_path = $1 WHERE id = $2', [destRoot, 'default']);

          const extFile = join(rogueExt, DOC_REL);
          writeFileSync(extFile, DOC_V1);
          const first = await importFromFile(engine, extFile, DOC_REL, { noEmbed: true });
          expect(first.status).toBe('imported');

          const claim = 'Tracked dest take should not be treated as db_only';
          const seeded = (await engine.getPage(DOC_SLUG, { sourceId: 'default' }))!;
          const withTake = upsertTakeRow(seeded.compiled_truth, { claim, kind: 'bet', holder: 'world', weight: 0.7, active: true }).body.trim();
          await importFromContent(engine, DOC_SLUG, `---\ntype: note\ntitle: Acme Example Source Note\n---\n\n${withTake}\n`, { noEmbed: true });

          // Re-importing from rogueExt must follow destRoot (NOT db_only), so it does not carry the fence.
          const second = await importFromFile(engine, extFile, DOC_REL, { noEmbed: true });
          expect(second).toMatchObject({ slug: DOC_SLUG, status: 'imported' });
          const after = (await engine.getPage(DOC_SLUG, { sourceId: 'default' }))!;
          expect(after.compiled_truth).not.toContain(TAKES_FENCE_BEGIN);
        } finally {
          await close();
        }
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 180_000);
});

describe('preserveDbOnlyBodyFences unit edge cases (#11182)', () => {
  const takesBlock = [
    '<!--- gbrain:takes:begin -->',
    '| # | claim | kind | who | weight | since | source |',
    '|---|-------|------|-----|--------|-------|--------|',
    '| 1 | Acme Example ships quarterly | bet | world | 0.7 | 2026-12 | test |',
    '<!--- gbrain:takes:end -->',
  ].join('\n');

  const factsBlock = [
    '<!--- gbrain:facts:begin -->',
    '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
    '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
    '| 1 | Acme Example was founded in 2021 | fact | 1.0 | world | medium | 2021-01-01 |  | test |  |',
    '<!--- gbrain:facts:end -->',
  ].join('\n');

  const linksBlock = [
    '<!--- gbrain:links:begin -->',
    '| to | type | source | valid_from | valid_until | context |',
    '|---|---|---|---|---|---|',
    '| companies/acme-example | mentions | manual |  |  | ref |',
    '<!--- gbrain:links:end -->',
  ].join('\n');

  test('bare fence without heading matches byte-identical input and carries verbatim on edit', () => {
    const stored = `# Doc\n\nProse body.\n\n${takesBlock}`;
    const same = preserveDbOnlyBodyFences({ body: '# Doc\n\nProse body.', tail: '' }, { body: stored, tail: '' });
    expect(same).toMatchObject({ preserved: true, matchedOutsideFences: true, body: stored, preservedKinds: ['takes'] });

    const edited = preserveDbOnlyBodyFences({ body: '# Doc\n\nEdited body.', tail: '' }, { body: stored, tail: '' });
    expect(edited.preserved).toBe(true);
    expect(edited.matchedOutsideFences).toBe(false);
    expect(edited.body).toBe(`# Doc\n\nEdited body.\n\n${takesBlock}`);
  });

  test('multi-fence ordering (Takes before Facts before Links) matches unchanged and keeps order on edit', () => {
    const stored = `# Doc\n\nProse.\n\n## Takes\n\n${takesBlock}\n\n## Facts\n\n${factsBlock}\n\n## Links\n\n${linksBlock}`;
    const same = preserveDbOnlyBodyFences({ body: '# Doc\n\nProse.', tail: '' }, { body: stored, tail: '' });
    expect(same).toMatchObject({ preserved: true, matchedOutsideFences: true, body: stored });
    expect(same.preservedKinds).toEqual(['takes', 'facts', 'links']);

    const edited = preserveDbOnlyBodyFences({ body: '# Doc\n\nUpdated.', tail: '' }, { body: stored, tail: '' });
    expect(edited.matchedOutsideFences).toBe(false);
    expect(edited.body.indexOf(takesBlock)).toBeLessThan(edited.body.indexOf(factsBlock));
    expect(edited.body.indexOf(factsBlock)).toBeLessThan(edited.body.indexOf(linksBlock));
  });

  test('unclosed code fence at EOF: matches single/double newline separator and inserts carried fence above code fence', () => {
    const stored = `# Doc\n\nIntro.\n\n## Takes\n\n${takesBlock}\n\n\`\`\`ts\nconst x = 1;`;
    const same = preserveDbOnlyBodyFences({ body: '# Doc\n\nIntro.\n\`\`\`ts\nconst x = 1;', tail: '' }, { body: stored, tail: '' });
    expect(same).toMatchObject({ preserved: true, matchedOutsideFences: true, body: stored });

    const edited = preserveDbOnlyBodyFences({ body: '# Doc\n\nEdited intro.\n\`\`\`ts\nconst x = 2;', tail: '' }, { body: stored, tail: '' });
    expect(edited.matchedOutsideFences).toBe(false);
    expect(edited.body.indexOf(takesBlock)).toBeGreaterThan(0);
    expect(edited.body.indexOf(takesBlock)).toBeLessThan(edited.body.indexOf('\`\`\`ts'));
  });

  test('quoted fence example inside closed code block is ignored; live fence is preserved without duplication', () => {
    const docWithExample = `# Doc\n\n\`\`\`markdown\n${takesBlock}\n\`\`\`\n\nLive prose.`;
    const stored = `${docWithExample}\n\n## Takes\n\n${takesBlock}`;
    const same = preserveDbOnlyBodyFences({ body: docWithExample, tail: '' }, { body: stored, tail: '' });
    expect(same).toMatchObject({ preserved: true, matchedOutsideFences: true, body: stored });

    const editedDoc = docWithExample.replace('Live prose.', 'Updated live prose.');
    const edited = preserveDbOnlyBodyFences({ body: editedDoc, tail: '' }, { body: stored, tail: '' });
    expect(edited.matchedOutsideFences).toBe(false);
    expect(countOutsideCode(edited.body, TAKES_FENCE_BEGIN)).toBe(1);
    expect(edited.body).toContain('Updated live prose.');
  });

  test('incoming near-miss marker keeps ownership on incoming (never overridden by stored fence)', () => {
    const stored = `# Doc\n\nProse.\n\n## Takes\n\n${takesBlock}`;
    const incoming = '# Doc\n\nProse.\n\n<!-- gbrain:takes:begin -->\n<!-- gbrain:takes:end -->';
    const res = preserveDbOnlyBodyFences({ body: incoming, tail: '' }, { body: stored, tail: '' });
    expect(res).toMatchObject({ preserved: false, body: incoming, preservedKinds: [] });
  });

  test('unbalanced stored takes fence reports unbalancedKinds so caller refuses replacement (#11182 Astra #3)', () => {
    const stored = `# Doc\n\nProse.\n\n## Facts\n\n${factsBlock}\n\n<!--- gbrain:takes:begin -->\nunclosed row`;
    const res = preserveDbOnlyBodyFences({ body: '# Doc\n\nProse.', tail: '' }, { body: stored, tail: '' });
    expect(res.unbalancedKinds).toEqual(['takes']);
    expect(res.preservedKinds).toEqual(['facts']);
    expect(res.matchedOutsideFences).toBe(false);
  });

  test('plain prose mentioning gbrain:takes: does not claim fence ownership (#11182 Astra #4)', () => {
    const prose = '# Doc\n\nThis note discusses the gbrain:takes: and gbrain:facts: namespaces in plain prose.';
    const stored = `${prose}\n\n## Takes\n\n${takesBlock}\n\n## Facts\n\n${factsBlock}`;
    const same = preserveDbOnlyBodyFences({ body: prose, tail: '' }, { body: stored, tail: '' });
    expect(same).toMatchObject({ preserved: true, matchedOutsideFences: true, body: stored, unbalancedKinds: [] });
    expect(same.preservedKinds).toEqual(['takes', 'facts']);

    const edited = preserveDbOnlyBodyFences({ body: `${prose}\n\nExtra line.`, tail: '' }, { body: stored, tail: '' });
    expect(edited.preserved).toBe(true);
    expect(edited.matchedOutsideFences).toBe(false);
    expect(edited.body).toContain(takesBlock);
    expect(edited.body).toContain(factsBlock);
  });

  test('legacy repeated facts fences (2 blocks) are both preserved on unchanged and edit', () => {
    const facts2 = factsBlock.replace('| 1 | Acme Example was founded in 2021', '| 2 | Acme Example hires engineers');
    const stored = `# Doc\n\nProse.\n\n## Facts\n\n${factsBlock}\n\n## Facts\n\n${facts2}`;
    const same = preserveDbOnlyBodyFences({ body: '# Doc\n\nProse.', tail: '' }, { body: stored, tail: '' });
    expect(same).toMatchObject({ preserved: true, matchedOutsideFences: true, body: stored });

    const edited = preserveDbOnlyBodyFences({ body: '# Doc\n\nNew prose.', tail: '' }, { body: stored, tail: '' });
    expect(edited.body).toContain(factsBlock);
    expect(edited.body).toContain(facts2);
  });

  test('fence stored in timeline (tail) is preserved cleanly on unchanged and edited timeline', () => {
    const storedTail = `## Timeline\n\n- **2026-01-01** | launch\n\n## Facts\n\n${factsBlock}`;
    const incomingTail = '## Timeline\n\n- **2026-01-01** | launch';
    const same = preserveDbOnlyBodyFences({ body: '# Doc', tail: incomingTail }, { body: '# Doc', tail: storedTail });
    expect(same).toMatchObject({ preserved: true, matchedOutsideFences: true, tail: storedTail });

    const editedTail = '## Timeline\n\n- **2026-01-01** | launch\n- **2026-02-01** | milestone';
    const edited = preserveDbOnlyBodyFences({ body: '# Doc', tail: editedTail }, { body: '# Doc', tail: storedTail });
    expect(edited.matchedOutsideFences).toBe(false);
    expect(edited.tail).toContain('- **2026-02-01** | milestone');
    expect(edited.tail).toContain(factsBlock);
  });

  test('user prose ## Takes section earlier in doc is untouched; only heading above fence is stripped', () => {
    const prose = '# Doc\n\n## Takes\n\nInformal human thoughts without a fence.';
    const stored = `${prose}\n\n## Takes\n\n${takesBlock}`;
    expect(extractAndStripManagedFences(stored).stripped).toBe(prose);
    const same = preserveDbOnlyBodyFences({ body: prose, tail: '' }, { body: stored, tail: '' });
    expect(same).toMatchObject({ preserved: true, matchedOutsideFences: true, body: stored });
  });

  test('edited body ending with a bare ## Takes heading does not duplicate the heading', () => {
    const stored = `# Doc\n\nProse.\n\n## Takes\n\n${takesBlock}`;
    const edited = preserveDbOnlyBodyFences({ body: '# Doc\n\nNew prose.\n\n## Takes', tail: '' }, { body: stored, tail: '' });
    expect(edited.body.match(/^## Takes$/gm)).toHaveLength(1);
    expect(edited.body).toContain(takesBlock);
  });
});
