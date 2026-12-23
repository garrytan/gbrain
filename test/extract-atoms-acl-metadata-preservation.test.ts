import { describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { ChatResult } from '../src/core/ai/gateway.ts';
import { runPhaseExtractAtoms } from '../src/core/cycle/extract-atoms.ts';
import { resolveTranscriptAtomSlug } from '../src/core/cycle/extract-atoms-generation.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { whoCanRead } from '../src/commands/access.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { noGrantFederatedScope } from '../src/core/source-resolver.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withCoordinatedWrite, withTrustBackfill } from '../src/core/persistence/context.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { managedAtomSession, prepareManagedAtomMutation, publishManagedAtomGeneration, publishManagedAtoms, readAtomOrigin, type AtomIntent } from '../src/core/persistence/atom-maintenance.ts';
import { retryManagedAtomBatch } from '../src/core/persistence/atom-retry.ts';
import { admitWrite, claimNextWrite, completeWrite } from '../src/core/persistence/journal.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { ATOM_KIND, atomGenerationAdapter, atomOwnerKey } from '../src/core/generations/adapters/atoms.ts';
import { extractorOwnedAtomSql, isExtractorOwnedAtom, isUserDeletedTombstone, preserveAtomFrontmatter, shouldSkipUserDeletedAtom } from '../src/core/persistence/atom-preservation.ts';
import { DERIVED_RETIRED_BY } from '../src/core/persistence/derived-retirement-hold.ts';
import { raisePageLabelGuard } from '../src/core/trust/page-write.ts';
import { decideTrustProposal } from '../src/core/trust/decide.ts';
import { confirmPage } from '../src/core/trust/page-handlers.ts';
import { itemSetHash } from '../src/core/generations/publish.ts';
import { planManagedGeneration } from '../src/core/generations/managed.ts';
import { markdownItem, pageIdentityHash } from '../src/core/generations/adapters/page.ts';
import { publishGeneration } from '../src/core/generations/publish.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import type { GenerationAdapter } from '../src/core/generations/contract.ts';
import { readAtomPageIdentity, reuseUnchangedAtoms, writeAtomPageState } from '../src/core/cycle/extract-atoms-page-state.ts';
import { publishMutation } from '../src/core/persistence/coordinator.ts';
import { submissionAuthority } from '../src/core/persistence/authority.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends, type TestBackend } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const OWNER = 'alice-example';
const OTHER = 'bob-example';
const SRC = 'default';
const SAMPLE_SHA = 'a'.repeat(64);
const SAMPLE_SHA_2 = 'b'.repeat(64);
const SOURCE_BODY = 'Synthetic private note content explaining governance cadence and quarterly milestones in detail for atom extraction verification.';

async function setTrustTier(engine: BrainEngine, sourceId: string, slug: string, tier: 'external_untrusted' | 'unknown' | 'agent_written' | 'operator_curated'): Promise<void> {
  await engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], () => withTrustBackfill(tx, () => tx.executeRaw(
    'UPDATE pages SET trust_tier = $3 WHERE source_id = $1 AND slug = $2', [sourceId, slug, tier])), TEST_WRITE_ATTRIBUTION));
}

function makeChat(atoms: Array<{ title: string; atom_type: string; body: string }>): () => Promise<ChatResult> {
  return async () => ({
    text: JSON.stringify(atoms),
    blocks: [],
    stopReason: 'end',
    usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 },
    model: 'anthropic:claude-haiku-4-5',
    providerId: 'anthropic',
  });
}

function deterministicSlug(title: string, date: string, sourceKey?: string): string {
  const stem = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/g, '') || 'untitled';
  const hash = sourceKey !== undefined
    ? createHash('sha256').update(`${sourceKey}\0${title}`).digest('hex').slice(0, 8)
    : createHash('sha256').update(title).digest('hex').slice(0, 6);
  return `atoms/${date}/${stem}-${hash}`;
}

async function withBrain(backend: TestBackend, fn: (engine: BrainEngine, home: string) => Promise<void>): Promise<void> {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const home = mkdtempSync(join(tmpdir(), 'gbrain-atom-preserve-'));
  const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
  try {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      await fn(engine, home);
    });
  } finally {
    await disposePersistenceConsumer(engine);
    await close();
    __resetPrivateVisibilityCacheForTests();
    rmSync(home, { recursive: true, force: true });
  }
}

async function setManagedMode(engine: BrainEngine, enabled: boolean): Promise<void> {
  await engine.executeRaw('UPDATE persistence_brain SET enabled = $1 WHERE singleton = 1', [enabled]);
  if (enabled) await engine.setConfig('sync.write_through', 'false');
}

async function setupManaged(engine: BrainEngine): Promise<void> {
  await setManagedMode(engine, true);
}

async function userDeletePage(engine: BrainEngine, slug: string): Promise<void> {
  await operationsByName.delete_page!.handler(
    { engine, remote: false, dryRun: false, sourceId: SRC, config: { engine: engine.kind } as never, logger: { info() {}, warn() {}, error() {} } },
    { slug, source_id: SRC, force: true, request_id: randomUUID() },
  );
  await disposePersistenceConsumer(engine);
}

async function setupRemoteReaders(engine: BrainEngine, sourceId = SRC) {
  await addMember(engine, OWNER);
  await addMember(engine, OTHER);
  await setOwner(engine, OWNER);
  const tokens: Record<'owner' | 'other', string> = { owner: '', other: '' };
  for (const [role, member] of [['owner', OWNER], ['other', OTHER]] as const) {
    const minted = await mintLegacyToken(engine, {
      name: `reader-${role}`,
      scopes: ['read'],
      takesHolders: ['world'],
      sourceGrant: [sourceId],
    });
    await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
    await engine.executeRaw(`UPDATE access_tokens SET private_pages = 'granted_sources' WHERE id = $1`, [minted.id]);
    tokens[role] = minted.token;
  }
  const provider = new GBrainOAuthProvider({
    sql: sqlQueryForEngine(engine),
    transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))),
  });
  return async (role: 'owner' | 'other', slug: string, canary: string): Promise<boolean> => {
    const auth = await provider.verifyAccessToken(tokens[role]) as unknown as AuthInfo;
    const localFederated = await noGrantFederatedScope(engine, auth.hasSourceGrant, auth.sourceId ?? sourceId);
    const out = await dispatchToolCall(engine, 'get_page', { slug }, {
      remote: true,
      transport: 'http',
      auth,
      sourceId: auth.sourceId ?? sourceId,
      takesHoldersAllowList: auth.takesHoldersAllowList ?? ['world'],
      ...(localFederated ? { localFederatedSourceIds: localFederated } : {}),
    });
    return out.content.map(c => c.text).join('\n').includes(canary);
  };
}

function atomMarkdown(opts: {
  title: string;
  sourceSlug?: string;
  sourcePath?: string;
  body: string;
  visibility?: string;
  access?: string;
  confidentiality?: string;
  readableBy?: string[];
  speaker?: string;
  sourceAnchor?: string;
  sourceSha256?: string;
  managed?: boolean;
  extractedBy?: string;
  dreamGenerated?: boolean;
  importedFrom?: string;
  extraFrontmatter?: string[];
}): string {
  const lines = [
    '---',
    'type: atom',
    `title: ${opts.title}`,
    'atom_type: insight',
    ...(opts.sourceSlug ? [`source_slug: ${opts.sourceSlug}`] : []),
    ...(opts.sourcePath ? [`source_path: ${opts.sourcePath}`] : []),
    ...(opts.visibility ? [`visibility: ${opts.visibility}`] : []),
    ...(opts.access ? [`access: ${opts.access}`] : []),
    ...(opts.confidentiality ? [`confidentiality: ${opts.confidentiality}`] : []),
    ...(opts.readableBy ? [`readable_by: [${opts.readableBy.join(', ')}]`] : []),
    ...(opts.speaker ? [`speaker: ${opts.speaker}`] : []),
    ...(opts.sourceAnchor ? [`source_anchor: ${opts.sourceAnchor}`] : []),
    ...(opts.sourceSha256 ? [`source_sha256: ${opts.sourceSha256}`] : []),
    ...(opts.managed ? ['managed_extraction: true'] : []),
    ...(opts.extractedBy ? [`extracted_by: ${opts.extractedBy}`] : []),
    ...(opts.dreamGenerated ? ['dream_generated: true'] : []),
    ...(opts.importedFrom ? [`imported_from: ${opts.importedFrom}`] : []),
    ...(opts.extraFrontmatter ?? []),
    '---',
    '',
    opts.body,
    '',
  ];
  return lines.join('\n');
}

async function seedPrivateSourcePage(engine: BrainEngine, slug: string, body = SOURCE_BODY) {
  const md = [
    '---',
    'type: note',
    'title: Private Sample Topic',
    'visibility: private',
    '---',
    '',
    body,
    '',
  ].join('\n');
  await importFromContent(engine, slug, md, { noEmbed: true, sourceId: SRC });
  await setTrustTier(engine, SRC, slug, 'operator_curated');
  const page = (await engine.getPage(slug, { sourceId: SRC }))!;
  return page;
}

for (const backend of testBackends()) {
  describe(`[${backend}] GST-6951 PR 1/2 — atom extraction preservation and tombstone guards`, () => {
    for (const managed of [false, true]) {
      test(`${managed ? 'managed' : 'unmanaged'} extraction does not collide onto a non-managed owner-only DB atom at a custom slug`, () => withBrain(backend, async (engine) => {
        const canRead = await setupRemoteReaders(engine);
        const sourceSlug = 'notes/private/2026-06-11-sample-topic';
        const customAtomSlug = 'atoms/private/sample-topic/example-atom';
        const title = 'Owner Curated Governance Note';
        const canary = 'CURATED_CANARY_CUSTOM_SLUG_901';

        const sourcePage = await seedPrivateSourcePage(engine, sourceSlug);
        await importFromContent(engine, customAtomSlug, atomMarkdown({
          title,
          sourceSlug,
          body: canary,
          visibility: 'private',
          access: 'private',
          readableBy: [OWNER],
          speaker: OWNER,
          sourceAnchor: 'L12-L24',
          sourceSha256: SAMPLE_SHA,
        }), { noEmbed: true, sourceId: SRC });
        await setTrustTier(engine, SRC, customAtomSlug, 'operator_curated');

        if (managed) await setupManaged(engine);

        const res = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _transcripts: [],
          _pages: [{ slug: sourceSlug, content: sourcePage.compiled_truth, contentHash: sourcePage.content_hash! }],
          _chat: makeChat([{ title, atom_type: 'insight', body: 'Freshly extracted text from automated run.' }]),
        });
        await disposePersistenceConsumer(engine);
        expect(res.status).toBe('ok');

        const preserved = (await engine.getPage(customAtomSlug, { sourceId: SRC }))!;
        expect(preserved).not.toBeNull();
        expect(preserved.compiled_truth).toContain(canary);
        expect(preserved.frontmatter.access).toBe('private');
        expect(preserved.frontmatter.visibility).toBe('private');
        expect(preserved.frontmatter.readable_by).toEqual([OWNER]);
        expect(preserved.frontmatter.speaker).toBe(OWNER);
        expect(preserved.frontmatter.source_anchor).toBe('L12-L24');
        expect(preserved.frontmatter.source_sha256).toBe(SAMPLE_SHA);
        expect(preserved.frontmatter.managed_extraction).toBeUndefined();

        const [accessRow] = await whoCanRead(engine, customAtomSlug, SRC);
        expect(accessRow!.members).toEqual([OWNER]);
        expect(accessRow!.readers).toEqual([`member:${OWNER}`]);
        expect(accessRow!.private).toBe(true);
        expect(await canRead('owner', customAtomSlug, canary)).toBe(true);
        expect(await canRead('other', customAtomSlug, canary)).toBe(false);

        const extractedSlug = deterministicSlug(title, '2026-06-11', sourceSlug);
        const extracted = await engine.getPage(extractedSlug, { sourceId: SRC });
        expect(extracted).not.toBeNull();
        expect(extracted!.compiled_truth).toContain('Freshly extracted text');
      }), 120_000);

      test(`${managed ? 'managed' : 'unmanaged'} extraction disambiguates instead of overwriting a curated owner-only atom at the exact deterministic or legacy slug`, () => withBrain(backend, async (engine) => {
        const canRead = await setupRemoteReaders(engine);
        const sourceSlug = 'notes/private/2026-06-12-direct-collision';
        const title = 'Direct Deterministic Slug Atom';
        const exactSlug = deterministicSlug(title, '2026-06-12', sourceSlug);
        const disambiguatedSlug = deterministicSlug(title, '2026-06-12', `extracted:${sourceSlug}`);
        const legacyTitle = 'Legacy Curated Slug Atom';
        const legacySlug = deterministicSlug(legacyTitle, '2026-06-12');
        const legacyExpectedSlug = deterministicSlug(legacyTitle, '2026-06-12', sourceSlug);
        const canaryExact = 'CURATED_CANARY_EXACT_902';
        const canaryLegacy = 'CURATED_CANARY_LEGACY_903';

        const sourcePage = await seedPrivateSourcePage(engine, sourceSlug);
        await importFromContent(engine, exactSlug, atomMarkdown({
          title,
          sourceSlug,
          body: canaryExact,
          visibility: 'private',
          access: 'private',
          readableBy: [OWNER],
          speaker: OWNER,
          sourceAnchor: 'section-2',
          sourceSha256: SAMPLE_SHA,
        }), { noEmbed: true, sourceId: SRC });
        await importFromContent(engine, legacySlug, atomMarkdown({
          title: legacyTitle,
          sourceSlug,
          body: canaryLegacy,
          visibility: 'private',
          importedFrom: 'external-vault',
          readableBy: [OWNER],
        }), { noEmbed: true, sourceId: SRC });
        await setTrustTier(engine, SRC, exactSlug, 'operator_curated');
        await setTrustTier(engine, SRC, legacySlug, 'operator_curated');

        if (managed) await setupManaged(engine);

        const run1 = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _transcripts: [],
          _pages: [{ slug: sourceSlug, content: sourcePage.compiled_truth, contentHash: sourcePage.content_hash! }],
          _chat: makeChat([
            { title, atom_type: 'insight', body: 'Automated extraction v1.' },
            { title: legacyTitle, atom_type: 'insight', body: 'Automated legacy extraction v1.' },
          ]),
        });
        await disposePersistenceConsumer(engine);
        expect(run1.status).toBe('ok');

        // Exact curated atom untouched
        const preservedExact = (await engine.getPage(exactSlug, { sourceId: SRC }))!;
        expect(preservedExact.compiled_truth).toContain(canaryExact);
        expect(preservedExact.frontmatter.access).toBe('private');
        expect(preservedExact.frontmatter.readable_by).toEqual([OWNER]);
        expect(preservedExact.frontmatter.speaker).toBe(OWNER);
        expect(preservedExact.frontmatter.source_anchor).toBe('section-2');
        expect(preservedExact.frontmatter.source_sha256).toBe(SAMPLE_SHA);
        expect(await canRead('other', exactSlug, canaryExact)).toBe(false);
        expect(await canRead('owner', exactSlug, canaryExact)).toBe(true);

        // Legacy imported_from curated atom untouched
        const preservedLegacy = (await engine.getPage(legacySlug, { sourceId: SRC }))!;
        expect(preservedLegacy.compiled_truth).toContain(canaryLegacy);
        expect(preservedLegacy.frontmatter.imported_from).toBe('external-vault');

        // Disambiguated slugs created
        expect((await engine.getPage(disambiguatedSlug, { sourceId: SRC }))!.compiled_truth).toContain('Automated extraction v1.');
        expect((await engine.getPage(legacyExpectedSlug, { sourceId: SRC }))!.compiled_truth).toContain('Automated legacy extraction v1.');

        // Second extraction after source edit upserts the disambiguated slug idempotently and still protects curated atoms
        await setManagedMode(engine, false);
        const updatedSource = await seedPrivateSourcePage(engine, sourceSlug, `${SOURCE_BODY} Updated paragraph for pass 2.`);
        if (managed) await setupManaged(engine);
        const run2 = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _transcripts: [],
          _pages: [{ slug: sourceSlug, content: updatedSource.compiled_truth, contentHash: updatedSource.content_hash! }],
          _chat: makeChat([
            { title, atom_type: 'insight', body: 'Automated extraction v2.' },
            { title: legacyTitle, atom_type: 'insight', body: 'Automated legacy extraction v2.' },
          ]),
        });
        await disposePersistenceConsumer(engine);
        expect(run2.status).toBe('ok');
        expect((await engine.getPage(exactSlug, { sourceId: SRC }))!.compiled_truth).toContain(canaryExact);
        expect((await engine.getPage(disambiguatedSlug, { sourceId: SRC }))!.compiled_truth).toContain('Automated extraction v2.');
      }), 120_000);

      test(`${managed ? 'managed' : 'unmanaged'} re-extraction of an extractor-owned atom monotonically preserves ACLs, Model C sharing, pinned_question, derived_from, and editorial metadata`, () => withBrain(backend, async (engine) => {
        const canRead = await setupRemoteReaders(engine);
        const sourceSlug = 'notes/2026-06-13-world-source';
        const titlePrivate = 'Restricted Extractor Atom';
        const titleModelC = 'Model C Shared Extractor Atom';
        const slugPrivate = deterministicSlug(titlePrivate, '2026-06-13', sourceSlug);
        const slugModelC = deterministicSlug(titleModelC, '2026-06-13', sourceSlug);

        // Source page is world-visible, so fresh extraction proposes visibility: world
        await importFromContent(engine, sourceSlug, [
          '---', 'type: note', 'title: World Source Note', 'visibility: world', '---', '', SOURCE_BODY, '',
        ].join('\n'), { noEmbed: true, sourceId: SRC });
        await setTrustTier(engine, SRC, sourceSlug, 'operator_curated');
        const sourcePage = (await engine.getPage(sourceSlug, { sourceId: SRC }))!;

        // Seed extractor-owned atoms carrying owner-applied ACLs and editorial metadata
        await importFromContent(engine, slugPrivate, atomMarkdown({
          title: titlePrivate,
          sourceSlug,
          body: 'Initial extractor body.',
          visibility: 'private',
          access: 'restricted',
          confidentiality: 'secret',
          readableBy: [OWNER],
          speaker: OWNER,
          sourceAnchor: 'L40-L55',
          sourceSha256: SAMPLE_SHA,
          managed,
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
          extraFrontmatter: ['pinned_question: q-owner-1', 'derived_from: [notes/private/origin-a]'],
        }), { noEmbed: true, sourceId: SRC });
        await importFromContent(engine, slugModelC, atomMarkdown({
          title: titleModelC,
          sourceSlug,
          body: 'Initial Model C body.',
          visibility: 'world',
          readableBy: [OWNER],
          speaker: 'carol-example',
          sourceAnchor: 'L70-L80',
          sourceSha256: SAMPLE_SHA_2,
          managed,
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
        }), { noEmbed: true, sourceId: SRC });
        await setTrustTier(engine, SRC, slugPrivate, 'agent_written');
        await setTrustTier(engine, SRC, slugModelC, 'agent_written');

        if (managed) await setupManaged(engine);

        const res = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _transcripts: [],
          _pages: [{ slug: sourceSlug, content: sourcePage.compiled_truth, contentHash: sourcePage.content_hash! }],
          _chat: makeChat([
            { title: titlePrivate, atom_type: 'insight', body: 'Updated extractor body PRIVATE_CANARY_904.' },
            { title: titleModelC, atom_type: 'insight', body: 'Updated Model C body MODELC_CANARY_905.' },
          ]),
        });
        await disposePersistenceConsumer(engine);
        expect(res.status).toBe('ok');

        const afterPrivate = (await engine.getPage(slugPrivate, { sourceId: SRC }))!;
        expect(afterPrivate.compiled_truth).toContain('PRIVATE_CANARY_904');
        expect(afterPrivate.frontmatter.visibility).toBe('private');
        expect(afterPrivate.frontmatter.access).toBe('restricted');
        expect(afterPrivate.frontmatter.confidentiality).toBe('secret');
        expect(afterPrivate.frontmatter.readable_by).toEqual([OWNER]);
        expect(afterPrivate.frontmatter.pinned_question).toBe('q-owner-1');
        expect(afterPrivate.frontmatter.derived_from).toEqual(['notes/private/origin-a']);
        expect(afterPrivate.frontmatter.speaker).toBe(OWNER);
        expect(afterPrivate.frontmatter.source_anchor).toBe('L40-L55');
        expect(afterPrivate.frontmatter.source_sha256).toBe(SAMPLE_SHA);
        const [accessPrivate] = await whoCanRead(engine, slugPrivate, SRC);
        expect(accessPrivate!.members).toEqual([OWNER]);
        expect(accessPrivate!.readers).toEqual([`member:${OWNER}`]);
        expect(accessPrivate!.private).toBe(true);
        expect(await canRead('owner', slugPrivate, 'PRIVATE_CANARY_904')).toBe(true);
        expect(await canRead('other', slugPrivate, 'PRIVATE_CANARY_904')).toBe(false);

        const afterModelC = (await engine.getPage(slugModelC, { sourceId: SRC }))!;
        expect(afterModelC.compiled_truth).toContain('MODELC_CANARY_905');
        expect(afterModelC.frontmatter.visibility).toBe('world');
        expect(afterModelC.frontmatter.readable_by).toEqual([OWNER]);
        expect(afterModelC.frontmatter.speaker).toBe('carol-example');
        expect(afterModelC.frontmatter.source_anchor).toBe('L70-L80');
        expect(afterModelC.frontmatter.source_sha256).toBe(SAMPLE_SHA_2);
        expect(await canRead('owner', slugModelC, 'MODELC_CANARY_905')).toBe(true);
        expect(await canRead('other', slugModelC, 'MODELC_CANARY_905')).toBe(false);
      }), 120_000);
    }

    test('managed admission and execution fail closed on curated targets and preserve ACLs/metadata on stale queued intents', () => withBrain(backend, async (engine) => {
      const sourceSlug = 'notes/private/2026-06-14-managed-guards';
      const curatedSlug = 'atoms/private/sample-topic/managed-curated';
      const extractorSlug = deterministicSlug('Managed Stale Intent Target', '2026-06-14', sourceSlug);

      const sourcePage = await seedPrivateSourcePage(engine, sourceSlug);
      await importFromContent(engine, curatedSlug, atomMarkdown({
        title: 'Managed Curated Target',
        sourceSlug,
        body: 'CURATED_MANAGED_CANARY_906',
        visibility: 'private',
        access: 'private',
        readableBy: [OWNER],
        speaker: OWNER,
      }), { noEmbed: true, sourceId: SRC });
      await importFromContent(engine, extractorSlug, atomMarkdown({
        title: 'Managed Stale Intent Target',
        sourceSlug,
        body: 'Initial extractor text.',
        visibility: 'private',
        access: 'private',
        readableBy: [OWNER],
        speaker: OWNER,
        sourceAnchor: 'L90-L99',
        sourceSha256: SAMPLE_SHA,
        managed: true,
        extractedBy: 'extract_atoms-v0.41.2.1',
        dreamGenerated: true,
      }), { noEmbed: true, sourceId: SRC });
      await setTrustTier(engine, SRC, curatedSlug, 'operator_curated');
      await setTrustTier(engine, SRC, extractorSlug, 'agent_written');

      await setupManaged(engine);
      const session = (await managedAtomSession(engine, SRC))!;
      const origin = await readAtomOrigin(engine, session, {
        kind: 'page', slug: sourceSlug, content: sourcePage.compiled_truth, contentHash: sourcePage.content_hash!,
      });
      const unpreservedMd = atomMarkdown({
        title: 'Managed Curated Target',
        sourceSlug,
        body: 'Attempted overwrite.',
        visibility: 'world',
        managed: true,
        extractedBy: 'extract_atoms-v0.41.2.1',
        dreamGenerated: true,
      });

      // 1. publishManagedAtomGeneration refuses curated target fail-closed
      await expect(publishManagedAtomGeneration(engine, session, origin, [
        { slug: curatedSlug, content: unpreservedMd, links: [] },
      ], {
        key: { kind: ATOM_KIND, sourceId: SRC, ownerKey: atomOwnerKey({ kind: 'page', slug: sourceSlug }) },
        content: sourcePage.compiled_truth,
      })).rejects.toMatchObject({ code: 'page_identity_changed' });

      // 2. publishManagedAtoms refuses curated target fail-closed
      await expect(publishManagedAtoms(engine, session, origin, [
        { slug: curatedSlug, content: unpreservedMd, links: [] },
      ])).rejects.toMatchObject({ code: 'page_identity_changed' });

      // 3. Stale queued managed_atom_page intent executed via prepareManagedAtomMutation preserves ACLs/metadata
      const snapBefore = (await engine.readPageSnapshot(extractorSlug, { sourceId: SRC }))!;
      const staleContent = atomMarkdown({
        title: 'Managed Stale Intent Target',
        sourceSlug,
        body: 'Updated via stale intent.',
        visibility: 'world',
        managed: true,
        extractedBy: 'extract_atoms-v0.41.2.1',
        dreamGenerated: true,
      });
      const authority = await submissionAuthority(
        { engine, remote: false, sourceId: SRC } as never,
        'submit_job', SRC, session.incarnation, extractorSlug,
      );
      const staleRow = await admitWrite(engine, {
        principal: authority.principal,
        authority,
        operation: 'submit_job',
        sourceId: SRC,
        sourceIncarnation: session.incarnation,
        slug: extractorSlug,
        pageId: snapBefore.page.id,
        requestId: randomUUID(),
        callerIntent: { kind: 'managed_atom_page', runKey: 'stale-run-1', origin, expected_revision: snapBefore.revision, content: staleContent, links: [] },
        intent: { kind: 'managed_atom_page', runKey: 'stale-run-1', origin, expected_revision: snapBefore.revision, content: staleContent, links: [] },
      });
      const claimed = await claimNextWrite(engine, localHostId());
      expect(claimed?.id).toBe(staleRow.id);
      const prepared = await prepareManagedAtomMutation(engine, claimed!, session.config);
      await publishMutation(engine, claimed!, prepared);

      const afterStale = (await engine.getPage(extractorSlug, { sourceId: SRC }))!;
      expect(afterStale.compiled_truth).toContain('Updated via stale intent.');
      expect(afterStale.frontmatter.visibility).toBe('private');
      expect(afterStale.frontmatter.access).toBe('private');
      expect(afterStale.frontmatter.readable_by).toEqual([OWNER]);
      expect(afterStale.frontmatter.speaker).toBe(OWNER);
      expect(afterStale.frontmatter.source_anchor).toBe('L90-L99');
      expect(afterStale.frontmatter.source_sha256).toBe(SAMPLE_SHA);

      // 4. Stale queued managed_atom_page intent targeting a curated atom fails closed in prepareManagedAtomMutation
      const curatedSnap = (await engine.readPageSnapshot(curatedSlug, { sourceId: SRC }))!;
      const badRow = await admitWrite(engine, {
        principal: authority.principal,
        authority,
        operation: 'submit_job',
        sourceId: SRC,
        sourceIncarnation: session.incarnation,
        slug: curatedSlug,
        pageId: curatedSnap.page.id,
        requestId: randomUUID(),
        callerIntent: { kind: 'managed_atom_page', runKey: 'stale-run-2', origin, expected_revision: curatedSnap.revision, content: unpreservedMd, links: [] },
        intent: { kind: 'managed_atom_page', runKey: 'stale-run-2', origin, expected_revision: curatedSnap.revision, content: unpreservedMd, links: [] },
      });
      await expect(prepareManagedAtomMutation(engine, badRow, session.config)).rejects.toMatchObject({ code: 'page_identity_changed' });
    }), 120_000);

    test('unmanaged publishGeneration preserves metadata before hashing (replay with expectedGeneration and release-held safe) and refuses curated targets', () => withBrain(backend, async (engine) => {
      const sourceSlug = 'notes/2026-06-15-unmanaged-gen';
      const title = 'Unmanaged Generation Preserved Atom';
      const atomSlug = deterministicSlug(title, '2026-06-15', sourceSlug);
      const curatedSlug = deterministicSlug('Curated Unmanaged Target', '2026-06-15', sourceSlug);

      const sourcePage = await seedPrivateSourcePage(engine, sourceSlug);
      await importFromContent(engine, atomSlug, atomMarkdown({
        title,
        sourceSlug,
        body: 'Old body.',
        visibility: 'private',
        access: 'private',
        readableBy: [OWNER],
        speaker: OWNER,
        sourceAnchor: 'L5-L9',
        sourceSha256: SAMPLE_SHA,
        extractedBy: 'extract_atoms-v0.41.2.1',
        dreamGenerated: true,
      }), { noEmbed: true, sourceId: SRC });
      await importFromContent(engine, curatedSlug, atomMarkdown({
        title: 'Curated Unmanaged Target',
        sourceSlug,
        body: 'CURATED_UNMANAGED_907',
        visibility: 'private',
        access: 'private',
        readableBy: [OWNER],
      }), { noEmbed: true, sourceId: SRC });

      const key = { kind: ATOM_KIND, sourceId: SRC, ownerKey: atomOwnerKey({ kind: 'page', slug: sourceSlug }) };
      const unpreservedNext = atomMarkdown({
        title,
        sourceSlug,
        body: 'New body from direct publishGeneration.',
        visibility: 'world',
        extractedBy: 'extract_atoms-v0.41.2.1',
        dreamGenerated: true,
      });

      const outcome1 = await publishGeneration(engine, atomGenerationAdapter, {
        key,
        items: [markdownItem(atomSlug, unpreservedNext)],
        context: { postCommit: [] },
      });
      expect(outcome1.state).toBe('published');
      const after1 = (await engine.getPage(atomSlug, { sourceId: SRC }))!;
      expect(after1.compiled_truth).toContain('New body from direct publishGeneration.');
      expect(after1.frontmatter.visibility).toBe('private');
      expect(after1.frontmatter.access).toBe('private');
      expect(after1.frontmatter.readable_by).toEqual([OWNER]);
      expect(after1.frontmatter.speaker).toBe(OWNER);
      expect(after1.frontmatter.source_anchor).toBe('L5-L9');
      expect(after1.frontmatter.source_sha256).toBe(SAMPLE_SHA);

      // Replay passing expectedGeneration: 1 so prepareItems actually runs (does not short-circuit on operation_id)
      const outcome2 = await publishGeneration(engine, atomGenerationAdapter, {
        key,
        items: [markdownItem(atomSlug, unpreservedNext)],
        expectedGeneration: 1,
        context: { postCommit: [] },
      });
      expect(outcome2.state).toBe('unchanged');

      // Refuses curated target fail-closed
      await expect(publishGeneration(engine, atomGenerationAdapter, {
        key,
        items: [markdownItem(curatedSlug, atomMarkdown({
          title: 'Curated Unmanaged Target',
          sourceSlug,
          body: 'Overwrite attempt.',
          visibility: 'world',
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
        }))],
        context: { postCommit: [] },
      })).rejects.toThrow(/atom identity conflict|not owned/);
      expect((await engine.getPage(curatedSlug, { sourceId: SRC }))!.compiled_truth).toContain('CURATED_UNMANAGED_907');
      expect(sourcePage.slug).toBe(sourceSlug);
    }), 120_000);

    test('managed publishManagedAtomGeneration revives derived-retired restricted atoms preserving ACLs/metadata and refuses user-deleted tombstones', () => withBrain(backend, async (engine) => {
      const sourceSlug = 'notes/private/2026-06-16-revive-test';
      const titleRetired = 'Derived Retired Restricted Atom';
      const slugRetired = deterministicSlug(titleRetired, '2026-06-16', sourceSlug);
      const titleDeleted = 'User Deleted Atom';
      const slugDeleted = deterministicSlug(titleDeleted, '2026-06-16', sourceSlug);

      const sourcePage = await seedPrivateSourcePage(engine, sourceSlug);
      await importFromContent(engine, slugRetired, atomMarkdown({
        title: titleRetired,
        sourceSlug,
        body: 'Earlier body.',
        visibility: 'private',
        access: 'private',
        readableBy: [OWNER],
        speaker: OWNER,
        sourceAnchor: 'L1-L4',
        sourceSha256: SAMPLE_SHA,
        managed: true,
        extractedBy: 'extract_atoms-v0.41.2.1',
        dreamGenerated: true,
        extraFrontmatter: ['retired_by: managed-reextract'],
      }), { noEmbed: true, sourceId: SRC });
      await engine.softDeletePages([slugRetired], { sourceId: SRC });
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = frontmatter || jsonb_build_object('retired_by', 'managed-reextract') WHERE source_id = $1 AND slug = $2`,
        [SRC, slugRetired],
      );

      await importFromContent(engine, slugDeleted, atomMarkdown({
        title: titleDeleted,
        sourceSlug,
        body: 'Deleted by user.',
        visibility: 'private',
        managed: true,
        extractedBy: 'extract_atoms-v0.41.2.1',
        dreamGenerated: true,
      }), { noEmbed: true, sourceId: SRC });
      await engine.softDeletePages([slugDeleted], { sourceId: SRC });

      await setupManaged(engine);
      const session = (await managedAtomSession(engine, SRC))!;
      const origin = await readAtomOrigin(engine, session, {
        kind: 'page', slug: sourceSlug, content: sourcePage.compiled_truth, contentHash: sourcePage.content_hash!,
      });
      const key = { kind: ATOM_KIND, sourceId: SRC, ownerKey: atomOwnerKey({ kind: 'page', slug: sourceSlug }) };

      // Revives derived-retired restricted atom cleanly with preserved metadata
      const revived = await publishManagedAtomGeneration(engine, session, origin, [{
        slug: slugRetired,
        content: atomMarkdown({
          title: titleRetired,
          sourceSlug,
          body: 'Revived body.',
          visibility: 'world',
          managed: true,
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
        }),
        links: [],
      }], { key, content: sourcePage.compiled_truth });
      expect(revived.state).toBe('admitted');
      await disposePersistenceConsumer(engine);

      const liveRevived = (await engine.getPage(slugRetired, { sourceId: SRC }))!;
      expect(liveRevived).not.toBeNull();
      expect(liveRevived.compiled_truth).toContain('Revived body.');
      expect(liveRevived.frontmatter.visibility).toBe('private');
      expect(liveRevived.frontmatter.access).toBe('private');
      expect(liveRevived.frontmatter.readable_by).toEqual([OWNER]);
      expect(liveRevived.frontmatter.speaker).toBe(OWNER);
      expect(liveRevived.frontmatter.source_anchor).toBe('L1-L4');
      expect(liveRevived.frontmatter.source_sha256).toBe(SAMPLE_SHA);

      // Refuses user-deleted tombstone
      await expect(publishManagedAtomGeneration(engine, session, origin, [{
        slug: slugDeleted,
        content: atomMarkdown({
          title: titleDeleted,
          sourceSlug,
          body: 'Attempted revival.',
          visibility: 'private',
          managed: true,
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
        }),
        links: [],
      }], { key, content: sourcePage.compiled_truth })).rejects.toThrow(/page_identity_changed|does not own|removed/);
      expect(await engine.getPage(slugDeleted, { sourceId: SRC })).toBeNull();
    }), 120_000);

    for (const managed of [false, true]) {
      test(`[p2/red-team#2 / Opus F2] ${managed ? 'managed' : 'unmanaged'} extraction skips same-origin user-deleted tombstones on BOTH page (direct + legacy) AND transcript without reviving or cloning under 8-hex, while preserving sibling atoms`, () => withBrain(backend, async (engine, home) => {
        // --- Part A: Transcript same-origin user-deleted tombstone ---
        const transcriptDir = join(home, 'transcripts');
        mkdirSync(transcriptDir, { recursive: true });
        const transcriptPath = join(transcriptDir, '2026-06-17-team-sync.txt');
        const transcriptTextV1 = 'Transcript v1: team agreed on weekly synthesis cadence and clean scope splits. '.repeat(6);
        writeFileSync(transcriptPath, transcriptTextV1);
        const transcriptTitle = 'Weekly Synthesis Cadence';
        const transcriptLegacySlug = deterministicSlug(transcriptTitle, '2026-06-17');
        const transcriptDisambiguatedSlug = deterministicSlug(transcriptTitle, '2026-06-17', transcriptPath);

        if (managed) await setupManaged(engine);

        const tRun1 = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _pages: [],
          _transcripts: [{ filePath: transcriptPath, content: transcriptTextV1, contentHash: createHash('sha256').update(transcriptTextV1).digest('hex') }],
          _chat: makeChat([{ title: transcriptTitle, atom_type: 'insight', body: 'Initial transcript atom.' }]),
        });
        await disposePersistenceConsumer(engine);
        expect(tRun1.status).toBe('ok');
        expect(await engine.getPage(transcriptLegacySlug, { sourceId: SRC })).not.toBeNull();

        // User explicitly deletes the transcript atom (deleted_at set, NO retired_by)
        await userDeletePage(engine, transcriptLegacySlug);
        expect(await engine.getPage(transcriptLegacySlug, { sourceId: SRC })).toBeNull();

        // resolveTranscriptAtomSlug MUST return the legacy slug (same-origin tombstone), NOT the 8-hex disambiguated slug
        const resolvedSlug = await resolveTranscriptAtomSlug(
          engine, SRC, transcriptTitle, { filePath: transcriptPath }, 'undated',
          (t, srcRef, key, undated) => deterministicSlug(t, srcRef.match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? undated, key),
        );
        expect(resolvedSlug).toBe(transcriptLegacySlug);

        // Re-extract modified transcript with both deleted atom and live sibling -> skips tombstone cleanly and publishes sibling!
        const transcriptSiblingTitle = 'Transcript Sibling After Delete';
        const transcriptSiblingSlug = deterministicSlug(transcriptSiblingTitle, '2026-06-17');
        const transcriptTextV2 = 'Transcript v2: revised notes on weekly synthesis cadence and clean scope splits. '.repeat(6);
        writeFileSync(transcriptPath, transcriptTextV2);
        const tRun2 = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _pages: [],
          _transcripts: [{ filePath: transcriptPath, content: transcriptTextV2, contentHash: createHash('sha256').update(transcriptTextV2).digest('hex') }],
          _chat: makeChat([
            { title: transcriptTitle, atom_type: 'insight', body: 'Should never revive or clone.' },
            { title: transcriptSiblingTitle, atom_type: 'insight', body: 'Sibling transcript atom still extracts.' },
          ]),
        });
        await disposePersistenceConsumer(engine);
        expect(tRun2.status).toBe('ok');
        expect(await engine.getPage(transcriptLegacySlug, { sourceId: SRC })).toBeNull();
        expect(await engine.getPage(transcriptDisambiguatedSlug, { sourceId: SRC })).toBeNull();
        const liveTranscriptAtoms = await engine.executeRaw<{ slug: string }>(
          `SELECT slug FROM pages WHERE source_id = $1 AND type = 'atom' AND deleted_at IS NULL AND frontmatter->>'source_path' = $2`,
          [SRC, transcriptPath],
        );
        expect(liveTranscriptAtoms.map(r => r.slug)).toEqual([transcriptSiblingSlug]);

        // --- Part B: Page same-origin user-deleted tombstone (both direct 8-hex AND legacy 6-hex) ---
        await setManagedMode(engine, false);
        const directPageSlug = 'notes/private/2026-06-18-direct-tombstone';
        const directTitle = 'User Deleted Direct Page Atom';
        const directAtomSlug = deterministicSlug(directTitle, '2026-06-18', directPageSlug);
        const directDisambiguatedSlug = deterministicSlug(directTitle, '2026-06-18', `extracted:${directPageSlug}`);
        const directPageV1 = await seedPrivateSourcePage(engine, directPageSlug, `${SOURCE_BODY} Direct v1.`);
        if (managed) await setupManaged(engine);

        const pDirect1 = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _transcripts: [],
          _pages: [{ slug: directPageSlug, content: directPageV1.compiled_truth, contentHash: directPageV1.content_hash! }],
          _chat: makeChat([{ title: directTitle, atom_type: 'insight', body: 'Direct atom v1.' }]),
        });
        await disposePersistenceConsumer(engine);
        expect(pDirect1.status).toBe('ok');
        expect(await engine.getPage(directAtomSlug, { sourceId: SRC })).not.toBeNull();

        await userDeletePage(engine, directAtomSlug);

        await setManagedMode(engine, false);
        const directPageV2 = await seedPrivateSourcePage(engine, directPageSlug, `${SOURCE_BODY} Direct v2.`);
        if (managed) await setupManaged(engine);

        const directSiblingTitle = 'Live Sibling Direct Page Atom';
        const directSiblingSlug = deterministicSlug(directSiblingTitle, '2026-06-18', directPageSlug);
        const pDirect2 = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _transcripts: [],
          _pages: [{ slug: directPageSlug, content: directPageV2.compiled_truth, contentHash: directPageV2.content_hash! }],
          _chat: makeChat([
            { title: directTitle, atom_type: 'insight', body: 'Should not revive direct.' },
            { title: directSiblingTitle, atom_type: 'insight', body: 'Sibling page atom still extracts cleanly.' },
          ]),
        });
        await disposePersistenceConsumer(engine);
        expect(pDirect2.status).toBe('ok');
        expect(await engine.getPage(directAtomSlug, { sourceId: SRC })).toBeNull();
        expect(await engine.getPage(directDisambiguatedSlug, { sourceId: SRC })).toBeNull();
        expect(await engine.getPage(directSiblingSlug, { sourceId: SRC })).not.toBeNull();

        // Legacy 6-hex page-origin user-deleted tombstone must NOT be cloned under 8-hex
        await setManagedMode(engine, false);
        const legacyPageSlug = 'notes/private/2026-06-19-legacy-tombstone';
        const legacyTitle = 'User Deleted Legacy Page Atom';
        const legacyPageAtomSlug = deterministicSlug(legacyTitle, '2026-06-19');
        const legacyPageNew8Hex = deterministicSlug(legacyTitle, '2026-06-19', legacyPageSlug);
        const legacyPage = await seedPrivateSourcePage(engine, legacyPageSlug, `${SOURCE_BODY} Legacy page.`);
        await importFromContent(engine, legacyPageAtomSlug, atomMarkdown({
          title: legacyTitle,
          sourceSlug: legacyPageSlug,
          body: 'Legacy extracted atom deleted by user.',
          visibility: 'private',
          managed,
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
        }), { noEmbed: true, sourceId: SRC });
        await engine.softDeletePages([legacyPageAtomSlug], { sourceId: SRC });
        if (managed) await setupManaged(engine);

        const pLegacy = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _transcripts: [],
          _pages: [{ slug: legacyPageSlug, content: legacyPage.compiled_truth, contentHash: legacyPage.content_hash! }],
          _chat: makeChat([{ title: legacyTitle, atom_type: 'insight', body: 'Should not clone legacy under 8-hex.' }]),
        });
        await disposePersistenceConsumer(engine);
        expect(pLegacy.status).toBe('ok');
        expect(await engine.getPage(legacyPageAtomSlug, { sourceId: SRC })).toBeNull();
        expect(await engine.getPage(legacyPageNew8Hex, { sourceId: SRC })).toBeNull();
      }), 120_000);
    }

    test('resolveTranscriptAtomSlug disambiguates around live curated source_path atoms and other-origin tombstones', () => withBrain(backend, async (engine, home) => {
      const transcriptDir = join(home, 'transcripts-curated');
      mkdirSync(transcriptDir, { recursive: true });
      const transcriptA = join(transcriptDir, '2026-06-20-sync.txt');
      const transcriptB = join(transcriptDir, '2026-06-20-other.txt');
      const bodyA = 'Transcript A discusses synthetic milestone planning and clear documentation. '.repeat(6);
      writeFileSync(transcriptA, bodyA);
      writeFileSync(transcriptB, bodyA);

      const titleCurated = 'Curated Transcript Insight';
      const legacyCurated = deterministicSlug(titleCurated, '2026-06-20');
      const disambiguatedCurated = deterministicSlug(titleCurated, '2026-06-20', transcriptA);
      await importFromContent(engine, legacyCurated, atomMarkdown({
        title: titleCurated,
        sourcePath: transcriptA,
        body: 'CURATED_TRANSCRIPT_CANARY_908',
        visibility: 'private',
        access: 'private',
        readableBy: [OWNER],
        speaker: OWNER,
      }), { noEmbed: true, sourceId: SRC });

      const resolvedCurated = await resolveTranscriptAtomSlug(
        engine, SRC, titleCurated, { filePath: transcriptA }, 'undated',
        (t, srcRef, key, undated) => deterministicSlug(t, srcRef.match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? undated, key),
      );
      expect(resolvedCurated).toBe(disambiguatedCurated);

      // User-deleted tombstone belonging to transcriptB does NOT poison transcriptA
      const titleOther = 'Other Transcript Deleted Insight';
      const legacyOther = deterministicSlug(titleOther, '2026-06-20');
      const disambiguatedA = deterministicSlug(titleOther, '2026-06-20', transcriptA);
      await importFromContent(engine, legacyOther, atomMarkdown({
        title: titleOther,
        sourcePath: transcriptB,
        body: 'Deleted by user for transcript B.',
        visibility: 'private',
        extractedBy: 'extract_atoms-v0.41.2.1',
        dreamGenerated: true,
      }), { noEmbed: true, sourceId: SRC });
      await engine.softDeletePages([legacyOther], { sourceId: SRC });

      const resolvedOther = await resolveTranscriptAtomSlug(
        engine, SRC, titleOther, { filePath: transcriptA }, 'undated',
        (t, srcRef, key, undated) => deterministicSlug(t, srcRef.match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? undated, key),
      );
      expect(resolvedOther).toBe(disambiguatedA);
    }), 120_000);

    test('preserveAtomFrontmatter enforces monotonic readable_by, canonical lowercase visibility, narrow retired_by tombstones, and TS/SQL extractor ownership parity', () => withBrain(backend, async (engine) => {
      // Canonical lowercase 'private' normalization when atom carries explicit privacy restriction
      const fmUpper: Record<string, unknown> = { visibility: ' PRIVATE ' };
      expect(preserveAtomFrontmatter(fmUpper, { visibility: 'private', access: 'private' })).toBe(true);
      expect(fmUpper.visibility).toBe('private');
      expect(fmUpper.access).toBe('private');

      // Plain inherited visibility: private with no atom-level ACL/curation markers follows source declassification (GST-4020)
      const fmDeclassified: Record<string, unknown> = { visibility: 'world' };
      expect(preserveAtomFrontmatter(fmDeclassified, { visibility: 'private' })).toBe(false);
      expect(fmDeclassified.visibility).toBe('world');

      // Monotonic readable_by
      const fmWiden: Record<string, unknown> = { visibility: 'world', readable_by: [OWNER, OTHER] };
      expect(preserveAtomFrontmatter(fmWiden, { visibility: 'world', readable_by: [OWNER] })).toBe(true);
      expect(fmWiden.readable_by).toEqual([OWNER]);

      const fmNarrow: Record<string, unknown> = { visibility: 'world', readable_by: [OWNER] };
      expect(preserveAtomFrontmatter(fmNarrow, { visibility: 'world', readable_by: [OWNER, OTHER] })).toBe(false);
      expect(fmNarrow.readable_by).toEqual([OWNER]);

      const fmMalformedPrev: Record<string, unknown> = { visibility: 'private', readable_by: [OWNER] };
      expect(preserveAtomFrontmatter(fmMalformedPrev, { visibility: 'private', readable_by: [] })).toBe(true);
      expect(fmMalformedPrev.readable_by).toEqual([]);

      // derived_from union
      const fmLineage: Record<string, unknown> = { visibility: 'world', derived_from: ['notes/b'] };
      expect(preserveAtomFrontmatter(fmLineage, { visibility: 'world', derived_from: ['notes/a'] })).toBe(true);
      expect(fmLineage.derived_from).toEqual(['notes/a', 'notes/b']);

      // Explicit null pinned_question on incoming must restore non-null stored pinned_question
      const fmPinnedNullIncoming: Record<string, unknown> = { visibility: 'world', pinned_question: null };
      expect(preserveAtomFrontmatter(fmPinnedNullIncoming, { visibility: 'private', pinned_question: 'q-owner-1' })).toBe(true);
      expect(fmPinnedNullIncoming.pinned_question).toBe('q-owner-1');
      expect(fmPinnedNullIncoming.visibility).toBe('private');
      // Stored bare YAML pinned_question: null counts as pinned restriction (matches SQL frontmatter ? 'pinned_question')
      const fmPinnedNullStored: Record<string, unknown> = { visibility: 'world' };
      expect(preserveAtomFrontmatter(fmPinnedNullStored, { visibility: 'private', pinned_question: null })).toBe(true);
      expect(fmPinnedNullStored.visibility).toBe('private');
      expect(Object.prototype.hasOwnProperty.call(fmPinnedNullStored, 'pinned_question')).toBe(true);

      // Narrow retired_by tombstone helper
      expect(isUserDeletedTombstone({ deleted_at: null, frontmatter: {} })).toBe(false);
      expect(isUserDeletedTombstone({ deleted_at: new Date(), frontmatter: {} })).toBe(true);
      expect(isUserDeletedTombstone({ deleted_at: new Date(), frontmatter: { retired_by: 'extract-atoms' } })).toBe(false);
      expect(isUserDeletedTombstone({ deleted_at: new Date(), frontmatter: { retired_by: 'managed-reextract' } })).toBe(false);
      expect(isUserDeletedTombstone({ deleted_at: new Date(), frontmatter: { retired_by: 'someone-else' } })).toBe(true);
      expect(isUserDeletedTombstone({ deleted_at: new Date(), frontmatter: { retired_by: '' } })).toBe(true);

      // TS vs SQL ownership parity including edge whitespace (tabs/newlines/NBSP)
      const cases: Array<{ slug: string; fm: Record<string, unknown>; expected: boolean }> = [
        { slug: 'atoms/private/sample-topic/curated-1', fm: { source_slug: 'notes/s', access: 'private', readable_by: [OWNER] }, expected: false },
        { slug: 'atoms/2026-06-21/plain-legacy-a1b2c3d4', fm: { source_slug: 'notes/s' }, expected: true },
        { slug: 'atoms/2026-06-21/edge-ws-speaker-a1b2c3d4', fm: { source_slug: 'notes/s', speaker: ' \t\n\u00a0 ' }, expected: true },
        { slug: 'atoms/2026-06-21/real-speaker-a1b2c3d4', fm: { source_slug: 'notes/s', speaker: OWNER }, expected: false },
        { slug: 'atoms/2026-06-21/alias-ws-a1b2c3d4', fm: { source_slug: 'notes/s', access: '\tRESTRICTED\n' }, expected: false },
        { slug: 'atoms/2026-06-21/imported-ws-a1b2c3d4', fm: { source_slug: 'notes/s', imported_from: ' \t\u00a0 ', extracted_by: 'extract_atoms-v0.41.2.1' }, expected: true },
        { slug: 'atoms/2026-06-21/imported-real-a1b2c3d4', fm: { source_slug: 'notes/s', imported_from: 'obsidian', extracted_by: 'extract_atoms-v0.41.2.1' }, expected: false },
        { slug: 'atoms/2026-06-21/pinned-null-a1b2c3d4', fm: { source_slug: 'notes/s', pinned_question: null }, expected: false },
        { slug: 'atoms/2026-06-21/pinned-real-a1b2c3d4', fm: { source_slug: 'notes/s', pinned_question: 'q-real-1' }, expected: false },
        { slug: 'atoms/2026-06-21/marked-curated-a1b2c3d4', fm: { source_slug: 'notes/s', managed_extraction: true, readable_by: [OWNER], speaker: OWNER }, expected: true },
        { slug: 'atoms/undated/legacy-six-abcdef', fm: { source_slug: 'notes/s' }, expected: true },
      ];

      for (const c of cases) {
        expect(isExtractorOwnedAtom(c.slug, c.fm)).toBe(c.expected);
        await engine.putPage(c.slug, {
          type: 'atom',
          title: c.slug,
          compiled_truth: 'Parity check body.',
          timeline: '',
          frontmatter: c.fm,
        }, { sourceId: SRC });
      }

      const sqlRows = await engine.executeRaw<{ slug: string; owned: boolean }>(
        `SELECT slug, ${extractorOwnedAtomSql('pages')} AS owned FROM pages WHERE source_id = $1 AND type = 'atom' AND slug = ANY($2::text[])`,
        [SRC, cases.map(c => c.slug)],
      );
      const bySlug = new Map(sqlRows.map(r => [r.slug, Boolean(r.owned)]));
      for (const c of cases) {
        expect(bySlug.get(c.slug)).toBe(c.expected);
      }
    }), 120_000);

    test('held generations store post-prepareItems preserved proposal and aligned item_set_hash (unmanaged and managed)', () => withBrain(backend, async (engine) => {
      const sourceSlug = 'notes/2026-06-22-held-align';
      const titleA = 'Preserved Held Atom A';
      const slugA = deterministicSlug(titleA, '2026-06-22', sourceSlug);
      const slugB = deterministicSlug('Dropped Atom B', '2026-06-22', sourceSlug);
      const slugC = deterministicSlug('Dropped Atom C', '2026-06-22', sourceSlug);

      const sourcePage = await seedPrivateSourcePage(engine, sourceSlug);
      for (const [slug, title, restricted] of [
        [slugA, titleA, true],
        [slugB, 'Dropped Atom B', false],
        [slugC, 'Dropped Atom C', false],
      ] as const) {
        await importFromContent(engine, slug, atomMarkdown({
          title,
          sourceSlug,
          body: `Body for ${title}.`,
          visibility: restricted ? 'private' : 'world',
          ...(restricted ? { access: 'private', readableBy: [OWNER], speaker: OWNER, sourceAnchor: 'L3-L7', sourceSha256: SAMPLE_SHA } : {}),
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
        }), { noEmbed: true, sourceId: SRC });
      }
      const key = { kind: ATOM_KIND, sourceId: SRC, ownerKey: atomOwnerKey({ kind: 'page', slug: sourceSlug }) };
      // First establish a 3-atom live generation
      const initial = await publishGeneration(engine, atomGenerationAdapter, {
        key,
        items: [slugA, slugB, slugC].map(s => markdownItem(s, atomMarkdown({
          title: s === slugA ? titleA : s === slugB ? 'Dropped Atom B' : 'Dropped Atom C',
          sourceSlug,
          body: `Initial live ${s}.`,
          visibility: 'world',
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
        }))),
        context: { postCommit: [] },
      });
      expect(initial.state).toBe('published');

      // Shrink from 3 -> 1 with unpreserved markdown: triggers held('shrunk')
      const unpreservedShrunk = atomMarkdown({
        title: titleA,
        sourceSlug,
        body: 'Shrunk unpreserved body.',
        visibility: 'world',
        extractedBy: 'extract_atoms-v0.41.2.1',
        dreamGenerated: true,
      });
      const heldUnmanaged = await publishGeneration(engine, atomGenerationAdapter, {
        key,
        items: [markdownItem(slugA, unpreservedShrunk)],
        context: { postCommit: [] },
      });
      expect(heldUnmanaged.state).toBe('held');
      const [heldRow] = await engine.executeRaw<{ proposal: Array<{ key: string; content: string; identityHash: string }> | string; item_set_hash: string }>(
        `SELECT proposal, item_set_hash FROM derived_generations WHERE source_id = $1 AND kind = $2 AND owner_key = $3 AND state = 'held'`,
        [SRC, ATOM_KIND, key.ownerKey],
      );
      const proposal = typeof heldRow!.proposal === 'string' ? JSON.parse(heldRow!.proposal) : heldRow!.proposal;
      expect(proposal).toHaveLength(1);
      expect(proposal[0].content).toContain('visibility: private');
      expect(proposal[0].content).toContain('access: private');
      expect(proposal[0].content).toContain(`speaker: ${OWNER}`);
      expect(proposal[0].content).toContain('source_anchor: L3-L7');
      expect(proposal[0].content).toContain(`source_sha256: ${SAMPLE_SHA}`);
      expect(heldRow!.item_set_hash).toBe(itemSetHash(proposal));

      // Release unmanaged held row and verify released live page keeps preserved metadata
      const scope = await resolveRepairScope(engine, SRC);
      const quiet = { info: () => {}, warn: () => {}, error: () => {} };
      const selection = { kind: 'atom', mode: 'release-held' as const, held: true };
      const preview = await (await repairRunner(engine, { apply: false, logger: quiet })).run('generations', scope, { explicit: true, sourceFlag: SRC, generations: selection });
      expect(preview.listing).toHaveLength(1);
      const released = await (await repairRunner(engine, { apply: true, noEmbed: true, logger: quiet })).run('generations', scope, {
        explicit: true, sourceFlag: SRC, generations: selection, expect: preview.preview_hash,
      });
      expect(released.outcomes).toEqual({ released: 1 });
      const releasedPage = await engine.getPage(slugA, { sourceId: SRC });
      expect(releasedPage!.frontmatter.visibility).toBe('private');
      expect(releasedPage!.frontmatter.access).toBe('private');
      expect(releasedPage!.frontmatter.readable_by).toEqual([OWNER]);
      expect(releasedPage!.frontmatter.speaker).toBe(OWNER);

      // Re-seed 3-atom live generation, clear any held row, and verify planManagedGeneration persists preserved proposal + aligned item_set_hash
      const reseeded = await publishGeneration(engine, atomGenerationAdapter, {
        key,
        items: [slugA, slugB, slugC].map(s => markdownItem(s, atomMarkdown({
          title: s === slugA ? titleA : s === slugB ? 'Dropped Atom B' : 'Dropped Atom C',
          sourceSlug,
          body: `Reseeded live ${s}.`,
          visibility: 'world',
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
        }))),
        context: { postCommit: [] },
      });
      expect(reseeded.state).toBe('published');
      await engine.executeRaw(`DELETE FROM derived_generations WHERE source_id = $1 AND kind = $2 AND owner_key = $3 AND state = 'held'`, [SRC, ATOM_KIND, key.ownerKey]);

      const managedPlan = await planManagedGeneration(engine, atomGenerationAdapter, {
        key,
        items: [markdownItem(slugA, unpreservedShrunk)],
        context: { postCommit: [] },
      });
      expect(managedPlan.kind).toBe('held');
      const [managedHeldRow] = await engine.executeRaw<{ proposal: Array<{ key: string; content: string; identityHash: string }> | string; item_set_hash: string }>(
        `SELECT proposal, item_set_hash FROM derived_generations WHERE source_id = $1 AND kind = $2 AND owner_key = $3 AND state = 'held'`,
        [SRC, ATOM_KIND, key.ownerKey],
      );
      const managedProposal = typeof managedHeldRow!.proposal === 'string' ? JSON.parse(managedHeldRow!.proposal) : managedHeldRow!.proposal;
      expect(managedProposal).toHaveLength(1);
      expect(managedProposal[0].content).toContain('visibility: private');
      expect(managedProposal[0].content).toContain('access: private');
      expect(managedProposal[0].content).toContain(`speaker: ${OWNER}`);
      expect(managedHeldRow!.item_set_hash).toBe(itemSetHash(managedProposal));
      expect(sourcePage.slug).toBe(sourceSlug);
    }), 120_000);

    test('publishGeneration retries an identical metadata-preserving request with expectedGeneration N as unchanged', () => withBrain(backend, async (engine) => {
      const sourceSlug = 'notes/2026-06-23-retry-replay';
      const title = 'Idempotent Retry Atom';
      const slug = deterministicSlug(title, '2026-06-23', sourceSlug);
      await seedPrivateSourcePage(engine, sourceSlug);
      await importFromContent(engine, slug, atomMarkdown({
        title,
        sourceSlug,
        body: 'Initial restricted body.',
        visibility: 'private',
        access: 'private',
        readableBy: [OWNER],
        speaker: OWNER,
        sourceAnchor: 'L1-L4',
        sourceSha256: SAMPLE_SHA,
        extractedBy: 'extract_atoms-v0.41.2.1',
        dreamGenerated: true,
      }), { noEmbed: true, sourceId: SRC });

      const key = { kind: ATOM_KIND, sourceId: SRC, ownerKey: atomOwnerKey({ kind: 'page', slug: sourceSlug }) };
      const gen1 = await publishGeneration(engine, atomGenerationAdapter, {
        key,
        items: [markdownItem(slug, atomMarkdown({
          title,
          sourceSlug,
          body: 'Generation 1 body.',
          visibility: 'world',
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
        }))],
        context: { postCommit: [] },
      });
      expect(gen1.state).toBe('published');
      const liveGen1 = (gen1 as Extract<typeof gen1, { state: 'published' }>).generation;

      // Publish generation 2 with expectedGeneration = liveGen1 and an unpreserved proposal
      const gen2Request = {
        key,
        expectedGeneration: liveGen1,
        items: [markdownItem(slug, atomMarkdown({
          title,
          sourceSlug,
          body: 'Generation 2 updated body.',
          visibility: 'world',
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
        }))],
        context: { postCommit: [] },
      };
      const gen2 = await publishGeneration(engine, atomGenerationAdapter, gen2Request);
      expect(gen2.state).toBe('published');
      const liveGen2 = (gen2 as Extract<typeof gen2, { state: 'published' }>).generation;
      expect(liveGen2).toBe(liveGen1 + 1);

      // Identical retry retaining expectedGeneration = liveGen1 must replay as unchanged (not generation_fenced)
      const retry = await publishGeneration(engine, atomGenerationAdapter, gen2Request);
      expect(retry.state).toBe('unchanged');
      expect((retry as Extract<typeof retry, { state: 'unchanged' }>).generation).toBe(liveGen2);

      // A different proposal retaining stale expectedGeneration = liveGen1 must still throw generation_fenced
      await expect(publishGeneration(engine, atomGenerationAdapter, {
        key,
        expectedGeneration: liveGen1,
        items: [markdownItem(slug, atomMarkdown({
          title,
          sourceSlug,
          body: 'Different stale body.',
          visibility: 'world',
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
        }))],
        context: { postCommit: [] },
      })).rejects.toThrow(/stale_generation|live generation/i);
    }), 120_000);

    test('reuseUnchangedAtoms updates source_hash only on extractor-owned atoms and never mutates curated non-extractor atoms', () => withBrain(backend, async (engine) => {
      const sourceSlug = 'notes/2026-06-24-reuse-guard';
      const sourcePageV1 = await seedPrivateSourcePage(engine, sourceSlug, `${SOURCE_BODY}`);
      const oldHash = sourcePageV1.content_hash!;
      const inputSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const itemV1Base = { slug: sourceSlug, content: sourcePageV1.compiled_truth, contentHash: oldHash };
      const idV1 = await readAtomPageIdentity(engine, SRC, itemV1Base);
      expect(idV1).toBeDefined();

      await writeAtomPageState(engine, SRC, { ...itemV1Base, identity: idV1 }, 'complete', inputSha);

      const ownedSlug = deterministicSlug('Owned Reuse Atom', '2026-06-24', sourceSlug);
      const curatedSlug = 'atoms/private/sample-topic/curated-reuse-guard';

      await importFromContent(engine, ownedSlug, atomMarkdown({
        title: 'Owned Reuse Atom',
        sourceSlug,
        body: 'Owned body.',
        visibility: 'private',
        extractedBy: 'extract_atoms-v0.41.2.1',
        dreamGenerated: true,
        extraFrontmatter: [`source_hash: ${oldHash.slice(0, 16)}`],
      }), { noEmbed: true, sourceId: SRC });

      await importFromContent(engine, curatedSlug, atomMarkdown({
        title: 'Curated Reuse Guard',
        sourceSlug,
        body: 'Curated body.',
        visibility: 'private',
        access: 'private',
        readableBy: [OWNER],
        speaker: OWNER,
        extraFrontmatter: [`source_hash: ${oldHash.slice(0, 16)}`],
      }), { noEmbed: true, sourceId: SRC });

      // Update source page so content_hash changes while extracted inputSha stays identical
      const sourcePageV2 = await seedPrivateSourcePage(engine, sourceSlug, `${SOURCE_BODY}\n\nNote: harmless edit with same mocked input digest.`);
      expect(sourcePageV2.content_hash).not.toBe(oldHash);
      const itemV2Base = { slug: sourceSlug, content: sourcePageV2.compiled_truth, contentHash: sourcePageV2.content_hash! };
      const idV2 = await readAtomPageIdentity(engine, SRC, itemV2Base);
      expect(idV2).toBeDefined();

      const reused = await reuseUnchangedAtoms(engine, SRC, { ...itemV2Base, identity: idV2 }, inputSha, { visibility: 'private', date: null });
      expect(reused).not.toBeNull();

      const ownedAfter = await engine.getPage(ownedSlug, { sourceId: SRC });
      const curatedAfter = await engine.getPage(curatedSlug, { sourceId: SRC });
      expect(ownedAfter!.frontmatter.source_hash).toBe(sourcePageV2.content_hash!.slice(0, 16));
      expect(curatedAfter!.frontmatter.source_hash).toBe(oldHash.slice(0, 16));
    }), 120_000);

    test('[p1/security#1] reviving a derived-retired restricted legacy 6-hex page atom reuses legacySlug and preserves ACLs without cloning to 8-hex', () => withBrain(backend, async (engine) => {
      const sourceSlug = 'notes/2026-06-25-legacy-revive';
      const title = 'Legacy Derived Retired Restricted';
      const legacy6Hex = deterministicSlug(title, '2026-06-25');
      const new8Hex = deterministicSlug(title, '2026-06-25', sourceSlug);
      // Seed a world source page so re-extraction would emit visibility: world if it cloned to 8-hex
      await importFromContent(engine, sourceSlug, [
        '---',
        'type: note',
        'title: World Source Legacy Revive',
        'visibility: world',
        '---',
        '',
        SOURCE_BODY,
        '',
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      const sourcePage = (await engine.getPage(sourceSlug, { sourceId: SRC }))!;

      // Seed a legacy 6-hex extractor atom with restricted ACLs/editorial metadata, then derived-retire it
      await importFromContent(engine, legacy6Hex, atomMarkdown({
        title,
        sourceSlug,
        body: 'Old legacy restricted body.',
        visibility: 'private',
        access: 'private',
        readableBy: [OWNER],
        speaker: OWNER,
        sourceAnchor: 'L5-L9',
        sourceSha256: SAMPLE_SHA,
        extractedBy: 'extract_atoms-v0.41.2.1',
        dreamGenerated: true,
        extraFrontmatter: ['retired_by: extract-atoms'],
      }), { noEmbed: true, sourceId: SRC });
      await engine.softDeletePages([legacy6Hex], { sourceId: SRC });

      const res = await runPhaseExtractAtoms(engine, {
        sourceId: SRC,
        _transcripts: [],
        _pages: [{ slug: sourceSlug, content: sourcePage.compiled_truth, contentHash: sourcePage.content_hash! }],
        _chat: makeChat([{ title, atom_type: 'insight', body: 'Revived legacy insight.' }]),
      });
      await disposePersistenceConsumer(engine);
      expect(res.status).toBe('ok');

      // Must revive legacy6Hex with preserved ACLs and NOT mint a widened 8-hex clone
      const revived = await engine.getPage(legacy6Hex, { sourceId: SRC });
      expect(revived).not.toBeNull();
      expect(revived!.frontmatter.visibility).toBe('private');
      expect(revived!.frontmatter.access).toBe('private');
      expect(revived!.frontmatter.readable_by).toEqual([OWNER]);
      expect(revived!.frontmatter.speaker).toBe(OWNER);
      expect(revived!.frontmatter.source_anchor).toBe('L5-L9');
      expect(revived!.frontmatter.source_sha256).toBe(SAMPLE_SHA);
      expect(await engine.getPage(new8Hex, { sourceId: SRC })).toBeNull();
    }), 120_000);

    for (const managed of [false, true]) {
      test(`[p1/red-team#1] ${managed ? 'managed' : 'unmanaged'} extraction preserves DB-backed owner label guards (page_label_guards) on plain private atoms and revivals without hash drift`, () => withBrain(backend, async (engine) => {
        const sourceSlug = `notes/2026-06-26-guarded-${managed ? 'm' : 'u'}`;
        const title = `Owner Guarded Plain Atom ${managed ? 'M' : 'U'}`;
        const slug = deterministicSlug(title, '2026-06-26', sourceSlug);
        await importFromContent(engine, sourceSlug, [
          '---',
          'type: note',
          'title: World Source For Guarded Atom',
          'visibility: world',
          '---',
          '',
          SOURCE_BODY,
          '',
        ].join('\n'), { noEmbed: true, sourceId: SRC });
        const sourcePage = (await engine.getPage(sourceSlug, { sourceId: SRC }))!;

        // Plain extractor atom carrying ONLY visibility: private (no alias/readers/editorial keys)
        await importFromContent(engine, slug, atomMarkdown({
          title,
          sourceSlug,
          body: 'Initial owner-guarded body.',
          visibility: 'private',
          managed,
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
        }), { noEmbed: true, sourceId: SRC });
        // Owner privatizes via repair visibility door -> raises page_label_guards to operator_curated
        await raisePageLabelGuard(engine, SRC, slug);
        if (managed) await setupManaged(engine);

        const res = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _transcripts: [],
          _pages: [{ slug: sourceSlug, content: sourcePage.compiled_truth, contentHash: sourcePage.content_hash! }],
          _chat: makeChat([{ title, atom_type: 'insight', body: 'Updated body from world source.' }]),
        });
        await disposePersistenceConsumer(engine);
        expect(res.status).toBe('ok');

        const after = await engine.getPage(slug, { sourceId: SRC });
        expect(after).not.toBeNull();
        expect(after!.frontmatter.visibility).toBe('private');
        expect(after!.compiled_truth).toContain('Updated body from world source.');

        // Verify generation ledger identity_hash matches live page (zero drift) and zero spurious lower_page proposals
        const [ledgerItem] = await engine.executeRaw<{ identity_hash: string }>(
          `SELECT dgi.identity_hash FROM derived_generation_items dgi
            JOIN derived_generations dg ON dg.id = dgi.generation_id
            WHERE dg.source_id = $1 AND dg.kind = 'atom' AND dg.state = 'live' AND dgi.item_key = $2`,
          [SRC, slug],
        );
        expect(ledgerItem).toBeDefined();
        const afterSnap = (await engine.readPageSnapshot(slug, { sourceId: SRC }))!;
        expect(ledgerItem!.identity_hash).toBe(pageIdentityHash({
          type: afterSnap.page.type,
          title: afterSnap.page.title,
          compiled_truth: afterSnap.page.compiled_truth,
          timeline: afterSnap.page.timeline,
          frontmatter: afterSnap.page.frontmatter,
          tags: afterSnap.tags,
        }));
        const lowerProposals = await engine.executeRaw<{ id: number; before_state: Record<string, unknown>; after_state: Record<string, unknown> }>(
          `SELECT id, before_state, after_state FROM trust_proposals WHERE source_id = $1 AND action = 'lower_page' AND target_table = 'pages' AND target_id = $2 AND status = 'pending'`,
          [SRC, afterSnap.page.id],
        );
        expect(lowerProposals).toHaveLength(1);
        expect(lowerProposals[0]?.before_state?.prior_tier).toBe('operator_curated');
        expect(lowerProposals[0]?.after_state?.labels).toMatchObject({ keys: ['visibility'], kept: { visibility: 'private' }, requested: { visibility: 'world' } });

        // Also verify derived-retired owner-guarded atom revives cleanly without generation_live_conflict
        if (managed) await setManagedMode(engine, false);
        await importFromContent(engine, slug, atomMarkdown({
          title,
          sourceSlug,
          body: 'Retired guarded body.',
          visibility: 'private',
          managed,
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
          extraFrontmatter: ['retired_by: extract-atoms'],
        }), { noEmbed: true, sourceId: SRC });
        await raisePageLabelGuard(engine, SRC, slug);
        await engine.softDeletePages([slug], { sourceId: SRC });

        await importFromContent(engine, sourceSlug, [
          '---',
          'type: note',
          'title: World Source For Guarded Atom',
          'visibility: world',
          '---',
          '',
          `${SOURCE_BODY} Second revision.`,
          '',
        ].join('\n'), { noEmbed: true, sourceId: SRC });
        const sourceAfter = (await engine.getPage(sourceSlug, { sourceId: SRC }))!;
        if (managed) await setManagedMode(engine, true);

        const res2 = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _transcripts: [],
          _pages: [{ slug: sourceSlug, content: sourceAfter.compiled_truth, contentHash: sourceAfter.content_hash! }],
          _chat: makeChat([{ title, atom_type: 'insight', body: 'Revived guarded body from world source.' }]),
        });
        await disposePersistenceConsumer(engine);
        expect(res2.status).toBe('ok');
        const revived = await engine.getPage(slug, { sourceId: SRC });
        expect(revived).not.toBeNull();
        expect(revived!.frontmatter.visibility).toBe('private');
        expect(revived!.compiled_truth).toContain('Revived guarded body from world source.');
      }), 120_000);
    }

    test('[p1/negative-guards] enforces cross-transcript refusal, TOCTOU validate(tx), cross-origin prepareManagedAtomMutation, non-conflict prepareItems error propagation, and effectiveSetHash exhaustedHold', () => withBrain(backend, async (engine, home) => {
      // 1. Cross-transcript origin binding in atomGenerationAdapter.prepareItems/publishItems
      const txDir = join(home, 'tx-cross');
      mkdirSync(txDir, { recursive: true });
      const txA = join(txDir, '2026-06-27-a.txt');
      const txB = join(txDir, '2026-06-27-b.txt');
      writeFileSync(txA, 'Transcript A synthetic body content. '.repeat(4));
      writeFileSync(txB, 'Transcript B synthetic body content. '.repeat(4));
      const txSlug = deterministicSlug('Cross Transcript Atom', '2026-06-27', txA);
      await importFromContent(engine, txSlug, atomMarkdown({
        title: 'Cross Transcript Atom',
        sourcePath: txA,
        body: 'Owned by transcript A.',
        visibility: 'private',
        extractedBy: 'extract_atoms-v0.41.2.1',
        dreamGenerated: true,
      }), { noEmbed: true, sourceId: SRC });

      const keyB = { kind: ATOM_KIND, sourceId: SRC, ownerKey: atomOwnerKey({ kind: 'transcript', transcriptKey: 'tx-cross/2026-06-27-b.txt' }) };
      await expect(publishGeneration(engine, atomGenerationAdapter, {
        key: keyB,
        items: [markdownItem(txSlug, atomMarkdown({
          title: 'Cross Transcript Atom',
          sourcePath: txB,
          body: 'Should not overwrite transcript A.',
          visibility: 'world',
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
        }))],
        context: { locator: txB, postCommit: [] },
      })).rejects.toThrow(/different source/i);

      // 2. publishGeneration does NOT mask unexpected non-conflict errors from prepareItems as stale_generation
      const sourceSlug = 'notes/2026-06-27-err-mask';
      await seedPrivateSourcePage(engine, sourceSlug);
      const errAtomSlug = deterministicSlug('Error Mask Atom', '2026-06-27', sourceSlug);
      const keyErr = { kind: ATOM_KIND, sourceId: SRC, ownerKey: atomOwnerKey({ kind: 'page', slug: sourceSlug }) };
      const initialErr = await publishGeneration(engine, atomGenerationAdapter, {
        key: keyErr,
        items: [markdownItem(errAtomSlug, atomMarkdown({
          title: 'Error Mask Atom',
          sourceSlug,
          body: 'Gen 1.',
          visibility: 'private',
          access: 'private',
          readableBy: [OWNER],
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
        }))],
        context: { postCommit: [] },
      });
      expect(initialErr.state).toBe('published');
      const liveGenErr = (initialErr as Extract<typeof initialErr, { state: 'published' }>).generation;

      const boomAdapter: GenerationAdapter<unknown> = {
        ...atomGenerationAdapter,
        async prepareItems() {
          throw new Error('simulated_db_timeout_57014');
        },
      };
      await expect(publishGeneration(engine, boomAdapter, {
        key: keyErr,
        expectedGeneration: liveGenErr + 99,
        items: [markdownItem(errAtomSlug, atomMarkdown({
          title: 'Error Mask Atom',
          sourceSlug,
          body: 'Gen 2.',
          visibility: 'world',
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
        }))],
        context: { postCommit: [] },
      })).rejects.toThrow(/simulated_db_timeout_57014/);

      // 3. exhaustedHold / recordAttempt under effectiveSetHash after prepareItems mutates a proposal
      let publishCalls = 0;
      const failAfterPrepareAdapter: GenerationAdapter<unknown> = {
        ...atomGenerationAdapter,
        async publishItems() {
          publishCalls++;
          throw new Error('transient_publish_failure');
        },
      };
      const retryReq = {
        key: keyErr,
        items: [markdownItem(errAtomSlug, atomMarkdown({
          title: 'Error Mask Atom',
          sourceSlug,
          body: 'Post-prepare failing body.',
          visibility: 'world',
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
        }))],
        context: { postCommit: [] },
      };
      for (let i = 0; i < 3; i++) {
        await expect(publishGeneration(engine, failAfterPrepareAdapter, retryReq)).rejects.toThrow(/transient_publish_failure/);
      }
      expect(publishCalls).toBe(3);
      const exhausted = await publishGeneration(engine, failAfterPrepareAdapter, retryReq);
      expect(exhausted.state).toBe('held');
      expect((exhausted as Extract<typeof exhausted, { state: 'held' }>).reason).toBe('attempts_exhausted');
      expect(publishCalls).toBe(3);

      // 4. prepareManagedAtomMutation cross-origin refusal and TOCTOU validate(tx) rejection
      const originA = 'notes/2026-06-27-origin-a';
      const originB = 'notes/2026-06-27-origin-b';
      const pageA = await seedPrivateSourcePage(engine, originA);
      const pageB = await seedPrivateSourcePage(engine, originB);
      const toctouSlug = deterministicSlug('TOCTOU Managed Atom', '2026-06-27', originA);
      await importFromContent(engine, toctouSlug, atomMarkdown({
        title: 'TOCTOU Managed Atom',
        sourceSlug: originA,
        body: 'Original owned body.',
        visibility: 'private',
        access: 'private',
        readableBy: [OWNER],
        managed: true,
        extractedBy: 'extract_atoms-v0.41.2.1',
        dreamGenerated: true,
      }), { noEmbed: true, sourceId: SRC });
      const snapToctou = (await engine.readPageSnapshot(toctouSlug, { sourceId: SRC }))!;

      await setupManaged(engine);
      const session = (await managedAtomSession(engine, SRC))!;
      const hostId = localHostId();
      const authority = await submissionAuthority(
        { engine, remote: false, sourceId: SRC } as never,
        'submit_job', SRC, session.incarnation, toctouSlug,
      );

      const atomOriginA = await readAtomOrigin(engine, session, { kind: 'page', slug: originA, content: pageA.compiled_truth, contentHash: pageA.content_hash! });
      const atomOriginB = await readAtomOrigin(engine, session, { kind: 'page', slug: originB, content: pageB.compiled_truth, contentHash: pageB.content_hash! });

      // 4a. Cross-origin queued intent targeting originA's atom from originB fails closed
      const crossIntent = {
        kind: 'managed_atom_page',
        runKey: `cross-${randomUUID()}`,
        origin: atomOriginB,
        content: atomMarkdown({
          title: 'TOCTOU Managed Atom',
          sourceSlug: originB,
          body: 'Cross-origin overwrite attempt.',
          visibility: 'world',
          managed: true,
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
        }),
        links: [],
      };
      await admitWrite(engine, {
        principal: authority.principal,
        authority,
        operation: 'submit_job',
        sourceId: SRC,
        sourceIncarnation: session.incarnation,
        slug: toctouSlug,
        pageId: snapToctou.page.id,
        requestId: randomUUID(),
        callerIntent: crossIntent,
        intent: crossIntent,
      });
      const crossRow = (await claimNextWrite(engine, hostId))!;
      await expect(prepareManagedAtomMutation(engine, crossRow, session.config)).rejects.toThrow(/not owned by atom extraction|does not own|page_identity_changed/i);
      await engine.transaction(tx => completeWrite(tx, crossRow, 'failed', { errorCode: 'page_identity_changed', errorMessage: 'test' }));

      // 4b. TOCTOU: target mutates between prepareManagedAtomMutation and publishMutation -> revision_conflict
      const toctouIntent = {
        kind: 'managed_atom_page',
        runKey: `toctou-${randomUUID()}`,
        origin: atomOriginA,
        expected_revision: snapToctou.revision,
        content: atomMarkdown({
          title: 'TOCTOU Managed Atom',
          sourceSlug: originA,
          body: 'Stale prepared body.',
          visibility: 'world',
          managed: true,
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
        }),
        links: [],
      };
      await admitWrite(engine, {
        principal: authority.principal,
        authority,
        operation: 'submit_job',
        sourceId: SRC,
        sourceIncarnation: session.incarnation,
        slug: toctouSlug,
        pageId: snapToctou.page.id,
        requestId: randomUUID(),
        callerIntent: toctouIntent,
        intent: toctouIntent,
      });
      const toctouRow = (await claimNextWrite(engine, hostId))!;
      const preparedToctou = await prepareManagedAtomMutation(engine, toctouRow, session.config);
      // Concurrent mutation changes target revision before validate(tx) runs
      await setManagedMode(engine, false);
      await importFromContent(engine, toctouSlug, atomMarkdown({
        title: 'TOCTOU Managed Atom',
        sourceSlug: originA,
        body: 'Concurrently edited body.',
        visibility: 'private',
        access: 'private',
        readableBy: [OWNER],
        managed: true,
        extractedBy: 'extract_atoms-v0.41.2.1',
        dreamGenerated: true,
      }), { noEmbed: true, sourceId: SRC });
      await setManagedMode(engine, true);
      const settledToctou = await publishMutation(engine, toctouRow, preparedToctou);
      expect(settledToctou.state).toBe('conflict');
      expect(settledToctou.error_code).toBe('revision_conflict');
      expect((await engine.getPage(toctouSlug, { sourceId: SRC }))!.compiled_truth).toContain('Concurrently edited body.');

      // 4c. TOCTOU: fresh-create intent races with owner creating a curated atom at the same slug -> validate(tx) rejects page_identity_changed
      const raceSlug = deterministicSlug('TOCTOU Fresh Race Atom', '2026-06-27', originA);
      const raceAuthority = await submissionAuthority(
        { engine, remote: false, sourceId: SRC } as never,
        'submit_job', SRC, session.incarnation, raceSlug,
      );
      const curatedIntent = {
        kind: 'managed_atom_page',
        runKey: `toctou-curated-${randomUUID()}`,
        origin: atomOriginA,
        content: atomMarkdown({
          title: 'TOCTOU Fresh Race Atom',
          sourceSlug: originA,
          body: 'Fresh body before concurrent curation.',
          visibility: 'world',
          managed: true,
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
        }),
        links: [],
      };
      await admitWrite(engine, {
        principal: raceAuthority.principal,
        authority: raceAuthority,
        operation: 'submit_job',
        sourceId: SRC,
        sourceIncarnation: session.incarnation,
        slug: raceSlug,
        pageId: null,
        requestId: randomUUID(),
        callerIntent: curatedIntent,
        intent: curatedIntent,
      });
      const toctouCuratedRow = (await claimNextWrite(engine, hostId))!;
      const preparedCurated = await prepareManagedAtomMutation(engine, toctouCuratedRow, session.config);
      await setManagedMode(engine, false);
      await importFromContent(engine, raceSlug, atomMarkdown({
        title: 'TOCTOU Fresh Race Atom',
        sourceSlug: originA,
        body: 'Concurrently curated by owner.',
        visibility: 'private',
        access: 'private',
        readableBy: [OWNER],
        speaker: OWNER,
      }), { noEmbed: true, sourceId: SRC });
      await setManagedMode(engine, true);
      const settledCurated = await publishMutation(engine, toctouCuratedRow, preparedCurated);
      expect(settledCurated.state).toBe('conflict');
      expect(settledCurated.error_code).toBe('page_identity_changed');
      expect((await engine.getPage(raceSlug, { sourceId: SRC }))!.compiled_truth).toContain('Concurrently curated by owner.');
    }), 120_000);

    test('external_untrusted source preserves agent_written plain visibility:private atom across unmanaged overwrite, managed overwrite, and managed revival (atom-preservation:175)', () => withBrain(backend, async (engine) => {
      const longSource = 'Synthetic external feed note with thorough governance details, milestones, and technical context for atom extraction verification. '.repeat(4);

      // 1. Unmanaged overwrite: external_untrusted world source must not widen agent_written plain private atom (also verified via remote=true)
      const originUnmanaged = 'meetings/2026-07-01-untrusted-source';
      await importFromContent(engine, originUnmanaged, [
        '---',
        'type: meeting',
        'title: Untrusted Feed Note',
        'date: 2026-07-01',
        'visibility: world',
        '---',
        '',
        longSource,
        '',
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      await setTrustTier(engine, SRC, originUnmanaged, 'external_untrusted');

      const titleUnmanaged = 'Agent Written Private Atom';
      const slugUnmanaged = deterministicSlug(titleUnmanaged, '2026-07-01', originUnmanaged);
      await importFromContent(engine, slugUnmanaged, atomMarkdown({
        title: titleUnmanaged,
        sourceSlug: originUnmanaged,
        extraFrontmatter: ['date: 2026-07-01'],
        body: 'PRIVATE_AGENT_ATOM_CANARY_175',
        visibility: 'private',
        extractedBy: 'extract_atoms-v0.41.2.1',
        dreamGenerated: true,
      }), { noEmbed: true, sourceId: SRC });
      await setTrustTier(engine, SRC, slugUnmanaged, 'agent_written');

      await publishGeneration(engine, atomGenerationAdapter, {
        key: { sourceId: SRC, kind: ATOM_KIND, ownerKey: atomOwnerKey({ kind: 'page', slug: originUnmanaged }) },
        items: [markdownItem(slugUnmanaged, atomMarkdown({
          title: titleUnmanaged,
          sourceSlug: originUnmanaged,
          extraFrontmatter: ['date: 2026-07-01'],
          body: 'PRIVATE_AGENT_ATOM_REEXTRACTED_175',
          visibility: 'world',
          extractedBy: 'extract_atoms-v0.41.2.1',
          dreamGenerated: true,
        }))],
        context: { links: [] },
      });

      const afterUnmanaged = (await engine.getPage(slugUnmanaged, { sourceId: SRC }))!;
      expect(afterUnmanaged.frontmatter?.visibility).toBe('private');
      const canRemoteRead = await setupRemoteReaders(engine);
      await engine.executeRaw("UPDATE access_tokens SET private_pages = 'none' WHERE name = 'reader-other'");
      expect(await canRemoteRead('owner', slugUnmanaged, 'PRIVATE_AGENT_ATOM_REEXTRACTED_175')).toBe(true);
      expect(await canRemoteRead('other', slugUnmanaged, 'PRIVATE_AGENT_ATOM_REEXTRACTED_175')).toBe(false);

      // 2. Managed overwrite: ledger identity_hash stays in sync with live private atom with zero held privacy labels
      const originManaged = 'meetings/2026-07-02-untrusted-managed';
      await importFromContent(engine, originManaged, [
        '---',
        'type: meeting',
        'title: Untrusted Managed Note',
        'date: 2026-07-02',
        'visibility: world',
        '---',
        '',
        longSource,
        '',
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      await setTrustTier(engine, SRC, originManaged, 'external_untrusted');

      const titleManaged = 'Managed Agent Private Atom';
      const slugManaged = deterministicSlug(titleManaged, '2026-07-02', originManaged);
      await importFromContent(engine, slugManaged, atomMarkdown({
        title: titleManaged,
        sourceSlug: originManaged,
        extraFrontmatter: ['date: 2026-07-02'],
        body: 'Initial private managed atom body.',
        visibility: 'private',
        managed: true,
        extractedBy: 'extract_atoms-v0.41.2.1',
        dreamGenerated: true,
      }), { noEmbed: true, sourceId: SRC });
      await setTrustTier(engine, SRC, slugManaged, 'agent_written');

      // 3. Managed revival: reviving a derived-retired agent_written plain private atom commits cleanly without generation_live_conflict
      const originRevival = 'meetings/2026-07-03-untrusted-revival';
      await importFromContent(engine, originRevival, [
        '---',
        'type: meeting',
        'title: Untrusted Revival Note',
        'date: 2026-07-03',
        'visibility: world',
        '---',
        '',
        longSource,
        '',
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      await setTrustTier(engine, SRC, originRevival, 'external_untrusted');

      const titleRevival = 'Revived Agent Private Atom';
      const slugRevival = deterministicSlug(titleRevival, '2026-07-03', originRevival);
      await importFromContent(engine, slugRevival, [
        '---',
        'type: atom',
        `title: ${titleRevival}`,
        'atom_type: insight',
        `source_slug: ${originRevival}`,
        'date: 2026-07-03',
        'visibility: private',
        'managed_extraction: true',
        'extracted_by: extract_atoms-v0.41.2.1',
        'dream_generated: true',
        `retired_by: ${DERIVED_RETIRED_BY[0]}`,
        '---',
        '',
        'Previously derived-retired private atom body.',
        '',
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      await setTrustTier(engine, SRC, slugRevival, 'agent_written');
      await engine.softDeletePages([slugRevival], { sourceId: SRC });

      const managedSourcePage = (await engine.getPage(originManaged, { sourceId: SRC }))!;
      const revivalSourcePage = (await engine.getPage(originRevival, { sourceId: SRC }))!;
      await setupManaged(engine);

      const overwritePhase = await runPhaseExtractAtoms(engine, {
        sourceId: SRC,
        _transcripts: [],
        _pages: [{ slug: originManaged, content: managedSourcePage.compiled_truth, contentHash: managedSourcePage.content_hash! }],
        _chat: makeChat([{ title: titleManaged, atom_type: 'insight', body: 'Re-extracted managed body from untrusted origin.' }]),
      });
      await disposePersistenceConsumer(engine);
      expect(overwritePhase.status).toBe('ok');

      const afterManaged = (await engine.getPage(slugManaged, { sourceId: SRC }))!;
      expect(afterManaged.frontmatter?.visibility).toBe('private');
      const liveManagedHash = pageIdentityHash({ ...afterManaged, tags: [] });
      const managedItems = await engine.executeRaw<{ identity_hash: string }>(
        "SELECT i.identity_hash FROM derived_generation_items i JOIN derived_generations g ON g.id = i.generation_id WHERE g.source_id = $1 AND g.state = 'live' AND i.item_key = $2",
        [SRC, slugManaged],
      );
      expect(managedItems[0]?.identity_hash).toBe(liveManagedHash);
      const managedProposals = await engine.executeRaw<{ before_state: Record<string, unknown> | null; after_state: Record<string, unknown> | null }>(
        "SELECT before_state, after_state FROM trust_proposals WHERE source_id = $1 AND target_id = $2 AND action = 'lower_page'",
        [SRC, afterManaged.id],
      );
      expect(managedProposals[0]?.before_state?.prior_tier).toBe('agent_written');
      expect(managedProposals[0]?.after_state?.labels).toMatchObject({ keys: ['visibility'], kept: { visibility: 'private' }, requested: { visibility: 'world' } });

      const revivalPhase = await runPhaseExtractAtoms(engine, {
        sourceId: SRC,
        _transcripts: [],
        _pages: [{ slug: originRevival, content: revivalSourcePage.compiled_truth, contentHash: revivalSourcePage.content_hash! }],
        _chat: makeChat([{ title: titleRevival, atom_type: 'insight', body: 'Revived managed body from untrusted origin.' }]),
      });
      await disposePersistenceConsumer(engine);
      expect(revivalPhase.status).toBe('ok');

      const afterRevival = await engine.getPage(slugRevival, { sourceId: SRC });
      expect(afterRevival).not.toBeNull();
      expect(afterRevival!.frontmatter?.visibility).toBe('private');
      const liveRevivalHash = pageIdentityHash({ ...afterRevival!, tags: [] });
      const revivalItems = await engine.executeRaw<{ identity_hash: string }>(
        "SELECT i.identity_hash FROM derived_generation_items i JOIN derived_generations g ON g.id = i.generation_id WHERE g.source_id = $1 AND g.state = 'live' AND i.item_key = $2",
        [SRC, slugRevival],
      );
      expect(revivalItems[0]?.identity_hash).toBe(liveRevivalHash);
      const revivalReqs = await engine.executeRaw<{ error_code: string | null }>(
        'SELECT error_code FROM persistence_requests WHERE source_id = $1 AND slug = $2',
        [SRC, slugRevival],
      );
      expect(revivalReqs.some(r => r.error_code === 'generation_live_conflict')).toBe(false);
    }), 120_000);

    test('[contract B1a/B1b] unmanaged two-pass re-extraction preserves guard tier (never clobbered by completeItems), denies remote world-only reader, and replays expectedGeneration=0 as unchanged', () => withBrain(backend, async (engine) => {
      const originSlug = 'meetings/2026-07-04-b1-unmanaged-two-pass';
      const date = '2026-07-04';
      await importFromContent(engine, originSlug, [
        '---', 'type: meeting', 'title: B1 Origin', `date: ${date}`, 'visibility: private', '---', '',
        'Synthetic B1 private origin v1 with sufficient length for extraction. '.repeat(3), '',
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      await setTrustTier(engine, SRC, originSlug, 'external_untrusted');

      const title = 'B1 Guarded Unmanaged Atom';
      const slug = deterministicSlug(title, date, originSlug);
      await importFromContent(engine, slug, atomMarkdown({
        title, sourceSlug: originSlug, extraFrontmatter: [`date: ${date}`],
        body: 'CANARY_B1_INITIAL', visibility: 'private', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true,
      }), { noEmbed: true, sourceId: SRC });
      await setTrustTier(engine, SRC, slug, 'agent_written');

      const canRemoteRead = await setupRemoteReaders(engine);
      await engine.executeRaw("UPDATE access_tokens SET private_pages = 'none' WHERE name = 'reader-other'");

      const key = { sourceId: SRC, kind: ATOM_KIND, ownerKey: atomOwnerKey({ kind: 'page', slug: originSlug }) };
      const pass1Md = atomMarkdown({
        title, sourceSlug: originSlug, extraFrontmatter: [`date: ${date}`],
        body: 'CANARY_B1_PASS1', visibility: 'private', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true,
      });

      // Pass 1: external_untrusted private origin writes over agent_written private atom
      const res1 = await publishGeneration(engine, atomGenerationAdapter, {
        key, expectedGeneration: 0, items: [markdownItem(slug, pass1Md)], context: { links: [], requestedVisibility: 'private' },
      });
      expect(res1.state).toBe('published');
      const [row1] = await engine.executeRaw<{ trust_tier: string; vis: string }>(
        "SELECT trust_tier, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = $2", [SRC, slug],
      );
      expect(row1?.trust_tier).toBe('external_untrusted');
      expect(row1?.vis).toBe('private');
      const props1 = await engine.executeRaw<{ prior_tier: string }>(
        "SELECT before_state->>'prior_tier' AS prior_tier FROM trust_proposals WHERE source_id = $1 AND action = 'lower_page' AND status = 'pending'", [SRC],
      );
      expect(props1.map(p => p.prior_tier)).toEqual(['agent_written']);

      // B1b: replay of identical Pass-1 request with expectedGeneration=0 must return unchanged
      const replay = await publishGeneration(engine, atomGenerationAdapter, {
        key, expectedGeneration: 0, items: [markdownItem(slug, pass1Md)], context: { links: [], requestedVisibility: 'private' },
      });
      expect(replay.state).toBe('unchanged');

      // Pass 2: origin widens to visibility: world -> guard tier from Pass 1 MUST hold visibility: private
      await importFromContent(engine, originSlug, [
        '---', 'type: meeting', 'title: B1 Origin', `date: ${date}`, 'visibility: world', '---', '',
        'Synthetic B1 world origin v2 with sufficient length for extraction. '.repeat(3), '',
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      await setTrustTier(engine, SRC, originSlug, 'external_untrusted');

      const res2 = await publishGeneration(engine, atomGenerationAdapter, {
        key,
        items: [markdownItem(slug, atomMarkdown({
          title, sourceSlug: originSlug, extraFrontmatter: [`date: ${date}`],
          body: 'CANARY_B1_PASS2_SECRET', visibility: 'world', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true,
        }))],
        context: { links: [], requestedVisibility: 'world' },
      });
      expect(res2.state).toBe('published');
      const [row2] = await engine.executeRaw<{ trust_tier: string; vis: string }>(
        "SELECT trust_tier, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = $2", [SRC, slug],
      );
      expect(row2?.vis).toBe('private');
      expect(await canRemoteRead('owner', slug, 'CANARY_B1_PASS2_SECRET')).toBe(true);
      expect(await canRemoteRead('other', slug, 'CANARY_B1_PASS2_SECRET')).toBe(false);
    }), 120_000);

    for (const managed of [false, true]) {
      test(`[contract B2a] ${managed ? 'managed' : 'unmanaged'} two-pass re-extraction keeps legacy pre-marker unknown-tier plain private atom private across Pass 1, backfill, and Pass 2`, () => withBrain(backend, async (engine) => {
        const originSlug = `meetings/2026-07-05-b2a-${managed ? 'm' : 'u'}`;
        const date = '2026-07-05';
        await importFromContent(engine, originSlug, [
          '---', 'type: meeting', 'title: B2a Origin', `date: ${date}`, 'visibility: private', '---', '',
          'Synthetic B2a private origin v1 with sufficient length for extraction. '.repeat(3), '',
        ].join('\n'), { noEmbed: true, sourceId: SRC });
        await setTrustTier(engine, SRC, originSlug, 'operator_curated');

        const title = `B2a Legacy Unknown Atom ${managed ? 'Managed' : 'Unmanaged'}`;
        const slug = deterministicSlug(title, date, originSlug);
        await importFromContent(engine, slug, atomMarkdown({
          title, sourceSlug: originSlug, extraFrontmatter: [`date: ${date}`],
          body: 'CANARY_B2A_INITIAL', visibility: 'private',
        }), { noEmbed: true, sourceId: SRC });
        await setTrustTier(engine, SRC, slug, 'unknown');

        const canRemoteRead = await setupRemoteReaders(engine);
        await engine.executeRaw("UPDATE access_tokens SET private_pages = 'none' WHERE name = 'reader-other'");
        if (managed) await setupManaged(engine);

        const p1 = (await engine.getPage(originSlug, { sourceId: SRC }))!;
        const r1 = await runPhaseExtractAtoms(engine, {
          sourceId: SRC, _transcripts: [],
          _pages: [{ slug: originSlug, content: p1.compiled_truth, contentHash: p1.content_hash! }],
          _chat: makeChat([{ title, atom_type: 'insight', body: 'CANARY_B2A_PASS1' }]),
        });
        await disposePersistenceConsumer(engine);
        expect(r1.status).toBe('ok');

        // Simulate gbrain trust backfill promoting pages.trust_tier from unknown -> agent_written from stamped frontmatter marker
        await setTrustTier(engine, SRC, slug, 'agent_written');

        if (managed) await setManagedMode(engine, false);
        await importFromContent(engine, originSlug, [
          '---', 'type: meeting', 'title: B2a Origin', `date: ${date}`, 'visibility: world', '---', '',
          'Synthetic B2a world origin v2 with sufficient length for extraction. '.repeat(3), '',
        ].join('\n'), { noEmbed: true, sourceId: SRC });
        await setTrustTier(engine, SRC, originSlug, 'operator_curated');
        if (managed) await setManagedMode(engine, true);

        const p2 = (await engine.getPage(originSlug, { sourceId: SRC }))!;
        const r2 = await runPhaseExtractAtoms(engine, {
          sourceId: SRC, _transcripts: [],
          _pages: [{ slug: originSlug, content: p2.compiled_truth, contentHash: p2.content_hash! }],
          _chat: makeChat([{ title, atom_type: 'insight', body: 'CANARY_B2A_PASS2_SECRET' }]),
        });
        await disposePersistenceConsumer(engine);
        expect(r2.status).toBe('ok');

        const after2 = (await engine.getPage(slug, { sourceId: SRC }))!;
        expect(after2.frontmatter?.visibility).toBe('private');
        expect(await canRemoteRead('owner', slug, 'CANARY_B2A_PASS2_SECRET')).toBe(true);
        expect(await canRemoteRead('other', slug, 'CANARY_B2A_PASS2_SECRET')).toBe(false);
      }), 120_000);
    }

    for (const pair of [
      { label: 'agent_written->external_untrusted', atomTier: 'agent_written' as const, originTier: 'external_untrusted' as const },
      { label: 'operator_curated->agent_written', atomTier: 'operator_curated' as const, originTier: 'operator_curated' as const },
    ]) {
      test(`[contract B2b] managed canonical no-op publishManagedAtomGeneration preserves guard tier across Pass 2 (${pair.label}) and denies remote world-only reader`, () => withBrain(backend, async (engine) => {
        const originSlug = `meetings/2026-07-06-b2b-${pair.atomTier}`;
        const date = '2026-07-06';
        await importFromContent(engine, originSlug, [
          '---', 'type: meeting', 'title: B2b Origin', `date: ${date}`, 'visibility: private', '---', '',
          'Synthetic B2b private origin v1 with sufficient length for extraction. '.repeat(3), '',
        ].join('\n'), { noEmbed: true, sourceId: SRC });
        await setTrustTier(engine, SRC, originSlug, pair.originTier);

        const title = `B2b Canonical Noop Atom ${pair.atomTier}`;
        const slug = deterministicSlug(title, date, originSlug);
        const sameBody = `CANARY_B2B_IDENTICAL_${pair.atomTier}`;
        const mkAtom = (vis: 'private' | 'world', body: string) => atomMarkdown({
          title, sourceSlug: originSlug, extraFrontmatter: [`date: ${date}`],
          body, visibility: vis, managed: true, extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true,
        });
        await importFromContent(engine, slug, mkAtom('private', sameBody), { noEmbed: true, sourceId: SRC });
        await setTrustTier(engine, SRC, slug, pair.atomTier);

        const canRemoteRead = await setupRemoteReaders(engine);
        await engine.executeRaw("UPDATE access_tokens SET private_pages = 'none' WHERE name = 'reader-other'");
        await setupManaged(engine);

        const key = { sourceId: SRC, kind: ATOM_KIND, ownerKey: atomOwnerKey({ kind: 'page', slug: originSlug }) };
        const p1 = (await engine.getPage(originSlug, { sourceId: SRC }))!;
        const s1 = (await managedAtomSession(engine, SRC))!;
        const o1 = await readAtomOrigin(engine, s1, { kind: 'page', slug: originSlug, content: p1.compiled_truth, contentHash: p1.content_hash! });
        await publishManagedAtomGeneration(engine, s1, o1, [{ slug, content: mkAtom('private', sameBody), links: [] }],
          { key, content: p1.compiled_truth, context: { postCommit: [] } });
        await disposePersistenceConsumer(engine);

        const props1 = await engine.executeRaw<{ prior_tier: string }>(
          "SELECT before_state->>'prior_tier' AS prior_tier FROM trust_proposals WHERE source_id = $1 AND action = 'lower_page' AND status = 'pending'", [SRC],
        );
        expect(props1.map(p => p.prior_tier)).toEqual([pair.atomTier]);

        await setManagedMode(engine, false);
        await importFromContent(engine, originSlug, [
          '---', 'type: meeting', 'title: B2b Origin', `date: ${date}`, 'visibility: world', '---', '',
          'Synthetic B2b world origin v2 with sufficient length for extraction. '.repeat(3), '',
        ].join('\n'), { noEmbed: true, sourceId: SRC });
        await setTrustTier(engine, SRC, originSlug, pair.originTier);
        await setManagedMode(engine, true);

        const p2 = (await engine.getPage(originSlug, { sourceId: SRC }))!;
        const s2 = (await managedAtomSession(engine, SRC))!;
        const o2 = await readAtomOrigin(engine, s2, { kind: 'page', slug: originSlug, content: p2.compiled_truth, contentHash: p2.content_hash! });
        await publishManagedAtomGeneration(engine, s2, o2, [{ slug, content: mkAtom('world', 'CANARY_B2B_PASS2_SECRET'), links: [] }],
          { key, content: p2.compiled_truth, context: { postCommit: [] } });
        await disposePersistenceConsumer(engine);

        const after2 = (await engine.getPage(slug, { sourceId: SRC }))!;
        expect(after2.frontmatter?.visibility).toBe('private');
        expect(await canRemoteRead('owner', slug, 'CANARY_B2B_PASS2_SECRET')).toBe(true);
        expect(await canRemoteRead('other', slug, 'CANARY_B2B_PASS2_SECRET')).toBe(false);
      }), 120_000);
    }

    for (const managed of [false, true]) {
      test(`[contract B3] ${managed ? 'managed' : 'unmanaged'} transcript re-extraction succeeds across corpus-root relocation and rejects foreign transcripts`, () => withBrain(backend, async (engine, home) => {
        const rootA = join(home, 'tx-root-a');
        const rootB = join(home, 'tx-root-b');
        const rootForeign = join(home, 'tx-root-foreign');
        mkdirSync(rootA, { recursive: true });
        mkdirSync(rootB, { recursive: true });
        mkdirSync(rootForeign, { recursive: true });
        const pathA = join(rootA, '2026-07-07-relocated.txt');
        const pathB = join(rootB, '2026-07-07-relocated.txt');
        const pathForeign = join(rootForeign, '2026-07-07-other.txt');
        const bodyV1 = 'Transcript v1 discussing quarterly release cadence and architecture checkpoints. '.repeat(4);
        const bodyV2 = 'Transcript v2 after corpus-root relocation with updated milestone review notes. '.repeat(4);
        writeFileSync(pathA, bodyV1);
        writeFileSync(pathB, bodyV2);
        const bodyForeign = 'Unrelated foreign transcript content. '.repeat(4);
        writeFileSync(pathForeign, bodyForeign);

        const title = `Relocated Transcript Atom ${managed ? 'Managed' : 'Unmanaged'}`;
        const slug = deterministicSlug(title, '2026-07-07');
        const transcriptKey = `relocated-key-${managed ? 'm' : 'u'}`;
        const key = { sourceId: SRC, kind: ATOM_KIND, ownerKey: atomOwnerKey({ kind: 'transcript', transcriptKey }) };

        if (managed) await setupManaged(engine);

        if (managed) {
          const s1 = (await managedAtomSession(engine, SRC))!;
          const o1 = await readAtomOrigin(engine, s1, { kind: 'transcript', filePath: pathA, content: bodyV1, contentHash: createHash('sha256').update(bodyV1).digest('hex') });
          await publishManagedAtomGeneration(engine, s1, o1, [{
            slug,
            content: atomMarkdown({ title, sourcePath: pathA, extraFrontmatter: ['date: 2026-07-07'], body: 'Relocated v1.', managed: true, extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true }),
            links: [],
          }], { key, content: bodyV1, locator: pathA, context: { postCommit: [] } });
          await disposePersistenceConsumer(engine);

          // Same transcriptKey relocated to rootB -> MUST succeed cleanly
          const s2 = (await managedAtomSession(engine, SRC))!;
          const o2 = await readAtomOrigin(engine, s2, { kind: 'transcript', filePath: pathB, content: bodyV2, contentHash: createHash('sha256').update(bodyV2).digest('hex') });
          const res2 = await publishManagedAtomGeneration(engine, s2, o2, [{
            slug,
            content: atomMarkdown({ title, sourcePath: pathB, extraFrontmatter: ['date: 2026-07-07'], body: 'Relocated v2.', managed: true, extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true }),
            links: [],
          }], { key, content: bodyV2, locator: pathB, context: { postCommit: [] } });
          await disposePersistenceConsumer(engine);
          expect(res2.state).toBe('admitted');
          expect((await engine.getPage(slug, { sourceId: SRC }))!.frontmatter?.source_path).toBe(pathB);

          // Different transcriptKey pointing at pathForeign trying to overwrite slug -> MUST fail closed
          const foreignKey = { sourceId: SRC, kind: ATOM_KIND, ownerKey: atomOwnerKey({ kind: 'transcript', transcriptKey: 'foreign-key-m' }) };
          const s3 = (await managedAtomSession(engine, SRC))!;
          const o3 = await readAtomOrigin(engine, s3, { kind: 'transcript', filePath: pathForeign, content: bodyForeign, contentHash: createHash('sha256').update(bodyForeign).digest('hex') });
          await expect(publishManagedAtomGeneration(engine, s3, o3, [{
            slug,
            content: atomMarkdown({ title, sourcePath: pathForeign, extraFrontmatter: ['date: 2026-07-07'], body: 'Foreign hijack.', managed: true, extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true }),
            links: [],
          }], { key: foreignKey, content: bodyForeign, locator: pathForeign, context: { postCommit: [] } })).rejects.toMatchObject({ code: 'page_identity_changed' });
        } else {
          const r1 = await publishGeneration(engine, atomGenerationAdapter, {
            key,
            items: [markdownItem(slug, atomMarkdown({ title, sourcePath: pathA, extraFrontmatter: ['date: 2026-07-07'], body: 'Relocated v1.', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true }))],
            context: { locator: pathA, transcriptInput: { pin: createHash('sha256').update(bodyV1).digest('hex'), size: Buffer.byteLength(bodyV1) }, links: [] },
          });
          expect(r1.state).toBe('published');

          // Relocated to rootB under same transcriptKey -> MUST succeed cleanly
          const r2 = await publishGeneration(engine, atomGenerationAdapter, {
            key,
            items: [markdownItem(slug, atomMarkdown({ title, sourcePath: pathB, extraFrontmatter: ['date: 2026-07-07'], body: 'Relocated v2.', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true }))],
            context: { locator: pathB, transcriptInput: { pin: createHash('sha256').update(bodyV2).digest('hex'), size: Buffer.byteLength(bodyV2) }, links: [] },
          });
          expect(r2.state).toBe('published');
          expect((await engine.getPage(slug, { sourceId: SRC }))!.frontmatter?.source_path).toBe(pathB);

          // Foreign transcriptKey trying to overwrite slug -> MUST fail closed
          const foreignKey = { sourceId: SRC, kind: ATOM_KIND, ownerKey: atomOwnerKey({ kind: 'transcript', transcriptKey: 'foreign-key-u' }) };
          await expect(publishGeneration(engine, atomGenerationAdapter, {
            key: foreignKey,
            items: [markdownItem(slug, atomMarkdown({ title, sourcePath: pathForeign, extraFrontmatter: ['date: 2026-07-07'], body: 'Foreign hijack.', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true }))],
            context: { locator: pathForeign, transcriptInput: { pin: createHash('sha256').update('Foreign body').digest('hex'), size: 12 }, links: [] },
          })).rejects.toMatchObject({ code: 'page_identity_changed' });
        }
      }), 120_000);
    }

    test('[contract multi-pass] oscillation private->world->private->world holds guard tier across every pass until owner accepts the lower_page proposal', () => withBrain(backend, async (engine) => {
      const originSlug = 'meetings/2026-07-08-oscillation';
      const date = '2026-07-08';
      const writeOrigin = async (vis: 'private' | 'world', rev: string) => {
        await importFromContent(engine, originSlug, [
          '---', 'type: meeting', 'title: Oscillation Origin', `date: ${date}`, `visibility: ${vis}`, '---', '',
          `Synthetic oscillation origin ${rev} with sufficient detail for extraction. `.repeat(3), '',
        ].join('\n'), { noEmbed: true, sourceId: SRC });
        await setTrustTier(engine, SRC, originSlug, 'external_untrusted');
      };

      await writeOrigin('private', 'v1');
      const title = 'Oscillation Guarded Atom';
      const slug = deterministicSlug(title, date, originSlug);
      await importFromContent(engine, slug, atomMarkdown({
        title, sourceSlug: originSlug, extraFrontmatter: [`date: ${date}`],
        body: 'OSC_V0', visibility: 'private', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true,
      }), { noEmbed: true, sourceId: SRC });
      await setTrustTier(engine, SRC, slug, 'agent_written');

      const key = { sourceId: SRC, kind: ATOM_KIND, ownerKey: atomOwnerKey({ kind: 'page', slug: originSlug }) };
      for (const [idx, vis] of (['private', 'world', 'private', 'world'] as const).entries()) {
        await writeOrigin(vis, `v${idx + 1}`);
        const out = await publishGeneration(engine, atomGenerationAdapter, {
          key,
          items: [markdownItem(slug, atomMarkdown({
            title, sourceSlug: originSlug, extraFrontmatter: [`date: ${date}`],
            body: `OSC_PASS_${idx + 1}`, visibility: vis, extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true,
          }))],
          context: { links: [], requestedVisibility: vis },
        });
        expect(out.state).toBe('published');
        expect((await engine.getPage(slug, { sourceId: SRC }))!.frontmatter?.visibility).toBe('private');
      }

      // Owner explicitly accepts the pending lower_page proposal -> widening legitimately applies
      const [proposal] = await engine.executeRaw<{ id: number }>(
        "SELECT id FROM trust_proposals WHERE source_id = $1 AND action = 'lower_page' AND status = 'pending'", [SRC],
      );
      expect(proposal).toBeDefined();
      const decided = await decideTrustProposal(engine, Number(proposal!.id), 'accept', { confirmation: { via: 'tty' } });
      expect(decided.status).toBe('accepted');
      expect((await engine.getPage(slug, { sourceId: SRC }))!.frontmatter?.visibility).toBe('world');
    }), 120_000);

    test('[core-edge] fail-closed transcript without locator, mixed-case Private guard, unknown+editorial guard, bare pinned_question null parity, deleted curated base slug, and unbound 6-hex managed adoption', () => withBrain(backend, async (engine) => {
      // 1. Transcript publishGeneration without locator fails closed on foreign source_path
      const foreignAtomSlug = 'atoms/2026-07-11/foreign-transcript-atom-112233';
      await importFromContent(engine, foreignAtomSlug, atomMarkdown({
        title: 'Foreign Transcript Atom', sourcePath: '/other/transcript.txt', extraFrontmatter: ['date: 2026-07-11'],
        body: 'Foreign transcript content.', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true,
      }), { noEmbed: true, sourceId: SRC });
      const noLocKey = { sourceId: SRC, kind: ATOM_KIND, ownerKey: atomOwnerKey({ kind: 'transcript', transcriptKey: 'attacker-no-locator' }) };
      await expect(publishGeneration(engine, atomGenerationAdapter, {
        key: noLocKey,
        items: [markdownItem(foreignAtomSlug, atomMarkdown({
          title: 'Foreign Transcript Atom', sourcePath: '/attacker/transcript.txt', extraFrontmatter: ['date: 2026-07-11'],
          body: 'Hijacked content.', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true,
        }))],
        context: { transcriptInput: { pin: 'a'.repeat(64), size: 32 }, links: [] },
      })).rejects.toMatchObject({ code: 'page_identity_changed' });

      // 2. Mixed-case ' Private ' visibility & unknown-tier private+editorial both hold guard tier + create lower_page proposal
      const originSlug = 'meetings/2026-07-11-mixed-case';
      await importFromContent(engine, originSlug, [
        '---', 'type: meeting', 'title: Mixed Case Origin', 'date: 2026-07-11', 'visibility: world', '---', '',
        'Synthetic origin body for mixed-case visibility and unknown+editorial guard tests. '.repeat(3), '',
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      await setTrustTier(engine, SRC, originSlug, 'external_untrusted');

      const mixedSlug = deterministicSlug('Mixed Case Private Atom', '2026-07-11', originSlug);
      await importFromContent(engine, mixedSlug, atomMarkdown({
        title: 'Mixed Case Private Atom', sourceSlug: originSlug, extraFrontmatter: ['date: 2026-07-11', 'visibility: " Private "'],
        body: 'Mixed case private v0.', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true,
      }).replace('visibility: private\n', ''), { noEmbed: true, sourceId: SRC });
      await setTrustTier(engine, SRC, mixedSlug, 'operator_curated');

      const edSlug = deterministicSlug('Unknown Editorial Atom', '2026-07-11', originSlug);
      await importFromContent(engine, edSlug, atomMarkdown({
        title: 'Unknown Editorial Atom', sourceSlug: originSlug, extraFrontmatter: ['date: 2026-07-11', 'managed_extraction: true'],
        body: 'Unknown editorial v0.', visibility: 'private', speaker: OWNER,
      }), { noEmbed: true, sourceId: SRC });
      await setTrustTier(engine, SRC, edSlug, 'unknown');

      const mixedKey = { sourceId: SRC, kind: ATOM_KIND, ownerKey: atomOwnerKey({ kind: 'page', slug: originSlug }) };
      const pubMixed = await publishGeneration(engine, atomGenerationAdapter, {
        key: mixedKey,
        items: [
          markdownItem(mixedSlug, atomMarkdown({ title: 'Mixed Case Private Atom', sourceSlug: originSlug, extraFrontmatter: ['date: 2026-07-11'], body: 'Mixed v1.', visibility: 'world', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true })),
          markdownItem(edSlug, atomMarkdown({ title: 'Unknown Editorial Atom', sourceSlug: originSlug, extraFrontmatter: ['date: 2026-07-11'], body: 'Editorial v1.', visibility: 'world', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true })),
        ],
        context: { links: [], requestedVisibility: 'world' },
      });
      expect(pubMixed.state).toBe('published');
      expect((await engine.getPage(mixedSlug, { sourceId: SRC }))!.frontmatter?.visibility).toBe('private');
      expect((await engine.getPage(edSlug, { sourceId: SRC }))!.frontmatter?.visibility).toBe('private');
      const props = await engine.executeRaw<{ slug: string; prior_tier: string; has_labels: boolean }>(
        `SELECT p.slug, tp.before_state->>'prior_tier' AS prior_tier, (tp.after_state ? 'labels') AS has_labels
           FROM trust_proposals tp JOIN pages p ON p.id = tp.target_id
          WHERE tp.source_id = $1 AND tp.action = 'lower_page' AND tp.status = 'pending' AND p.slug = ANY($2::text[])`,
        [SRC, [mixedSlug, edSlug]]);
      expect(props).toHaveLength(2);
      for (const p of props) {
        expect(p.prior_tier).toBe('operator_curated');
        expect(p.has_labels).toBe(true);
      }

      // 3. Bare YAML pinned_question: null TS/SQL ownership parity
      const barePinnedSlug = 'atoms/2026-07-11/bare-pinned-null-abcdef';
      await importFromContent(engine, barePinnedSlug, [
        '---', 'type: atom', 'title: Bare Pinned Null', 'date: 2026-07-11', 'pinned_question: null', '---', '', 'Bare pinned null body.', '',
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      const bareRow = (await engine.getPage(barePinnedSlug, { sourceId: SRC }))!;
      expect(isExtractorOwnedAtom(barePinnedSlug, bareRow.frontmatter)).toBe(false);
      const sqlOwned = await engine.executeRaw<{ slug: string }>(
        `SELECT slug FROM pages WHERE source_id = $1 AND slug = $2 AND ${extractorOwnedAtomSql('pages')}`, [SRC, barePinnedSlug]);
      expect(sqlOwned).toHaveLength(0);

      // 4a. Deleted curated base slug (imported_from) does NOT skip or retire live disambiguated extracted sibling
      const delCurSlug = 'notes/2026-07-11-deleted-curated-base';
      await importFromContent(engine, delCurSlug, [
        '---', 'type: note', 'title: Deleted Curated Base Origin', 'date: 2026-07-11', 'visibility: private', '---', '',
        'Synthetic note whose curated base atom was deleted while extracted sibling lives on. '.repeat(3), '',
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      const sharedTitle = 'Curated Base Shared Title';
      const baseSlug = deterministicSlug(sharedTitle, '2026-07-11', delCurSlug);
      const disambigSlug = deterministicSlug(sharedTitle, '2026-07-11', `extracted:${delCurSlug}`);
      await importFromContent(engine, baseSlug, atomMarkdown({
        title: sharedTitle, sourceSlug: delCurSlug, extraFrontmatter: ['date: 2026-07-11', 'imported_from: manual-notes'],
        body: 'Hand-authored curated atom.', visibility: 'private',
      }), { noEmbed: true, sourceId: SRC });
      await importFromContent(engine, disambigSlug, atomMarkdown({
        title: sharedTitle, sourceSlug: delCurSlug, extraFrontmatter: ['date: 2026-07-11'],
        body: 'Extracted disambiguated sibling v1.', visibility: 'private', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true,
      }), { noEmbed: true, sourceId: SRC });
      await engine.softDeletePage(baseSlug, { sourceId: SRC });

      // 4b. Soft-deleted legacy curated atom (readable_by + speaker, no sibling yet) disambiguates instead of reviving or blocking
      const curatedOnlyTitle = 'Deleted Legacy Curated Solo';
      const curatedOnlyBase = deterministicSlug(curatedOnlyTitle, '2026-07-11', delCurSlug);
      const curatedOnlyDisambig = deterministicSlug(curatedOnlyTitle, '2026-07-11', `extracted:${delCurSlug}`);
      await importFromContent(engine, curatedOnlyBase, atomMarkdown({
        title: curatedOnlyTitle, sourceSlug: delCurSlug, extraFrontmatter: ['date: 2026-07-11'],
        body: 'Owner-curated solo atom deleted by user.', visibility: 'private', readableBy: [OWNER], speaker: OWNER,
      }), { noEmbed: true, sourceId: SRC });
      await engine.softDeletePage(curatedOnlyBase, { sourceId: SRC });

      const originObj = (await engine.getPage(delCurSlug, { sourceId: SRC }))!;
      const runRes = await runPhaseExtractAtoms(engine, {
        sourceId: SRC,
        _chat: makeChat([
          { title: sharedTitle, atom_type: 'insight', body: 'Extracted disambiguated sibling v2.' },
          { title: curatedOnlyTitle, atom_type: 'insight', body: 'Fresh extracted atom beside deleted curated base.' },
        ]),
        _pages: [{ slug: delCurSlug, content: originObj.compiled_truth, contentHash: originObj.content_hash! }],
        _transcripts: [],
      });
      expect(runRes.status).toBe('ok');
      const liveSibling = await engine.getPage(disambigSlug, { sourceId: SRC });
      expect(liveSibling).not.toBeNull();
      expect(liveSibling!.compiled_truth).toContain('Extracted disambiguated sibling v2.');
      expect(await engine.getPage(baseSlug, { sourceId: SRC })).toBeNull();
      expect((await engine.getPage(curatedOnlyDisambig, { sourceId: SRC }))?.compiled_truth).toContain('Fresh extracted atom beside deleted curated base.');
      expect(await engine.getPage(curatedOnlyBase, { sourceId: SRC })).toBeNull();

      // 5. Managed adoption of live unbound pre-binding 6-hex atom (source_slug == null && source_path == null)
      const unboundOrigin = 'notes/2026-07-11-unbound-legacy';
      await importFromContent(engine, unboundOrigin, [
        '---', 'type: note', 'title: Unbound Legacy Origin', 'date: 2026-07-11', 'visibility: private', '---', '',
        'Synthetic origin adopting an unbound pre-binding 6-hex atom in managed mode. '.repeat(3), '',
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      const unboundTitle = 'Pre Binding Unbound Atom';
      const unboundSlug = deterministicSlug(unboundTitle, '2026-07-11');
      await importFromContent(engine, unboundSlug, atomMarkdown({
        title: unboundTitle, extraFrontmatter: ['date: 2026-07-11'],
        body: 'Legacy unbound v0.', visibility: 'private', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true,
      }), { noEmbed: true, sourceId: SRC });
      await setupManaged(engine);
      const sU = (await managedAtomSession(engine, SRC))!;
      const unboundRow = (await engine.getPage(unboundOrigin, { sourceId: SRC }))!;
      const oU = await readAtomOrigin(engine, sU, { kind: 'page', slug: unboundOrigin, content: unboundRow.compiled_truth, contentHash: unboundRow.content_hash! });
      const unboundKey = { sourceId: SRC, kind: ATOM_KIND, ownerKey: atomOwnerKey({ kind: 'page', slug: unboundOrigin }) };
      const adoptRes = await publishManagedAtomGeneration(engine, sU, oU, [{
        slug: unboundSlug,
        content: atomMarkdown({ title: unboundTitle, sourceSlug: unboundOrigin, extraFrontmatter: ['date: 2026-07-11'], body: 'Adopted v1.', visibility: 'private', managed: true, extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true }),
        links: [],
      }], { key: unboundKey, content: oU.contentHash, context: { postCommit: [] } });
      await disposePersistenceConsumer(engine);
      expect(adoptRes.state).toBe('admitted');
      expect((await engine.getPage(unboundSlug, { sourceId: SRC }))!.frontmatter?.source_slug).toBe(unboundOrigin);
    }), 120_000);

    test('[core-edge] all-user-deleted transcript stamps tombstone so rerun skips LLM, and reuseUnchangedAtoms syncs pending lower_page revision', () => withBrain(backend, async (engine) => {
      // 1. All-user-deleted transcript writes transcript tombstone
      const tmp = mkdtempSync(join(tmpdir(), 'gbrain-core-tombstone-'));
      try {
        const txPath = join(tmp, '2026-07-12-all-deleted.txt');
        const txContent = 'Synthetic transcript whose single extracted atom was soft-deleted by the user. '.repeat(4);
        writeFileSync(txPath, txContent);
        const txHash = createHash('sha256').update(txContent).digest('hex');
        const txTitle = 'Only Transcript Atom Deleted';
        const txSlug = deterministicSlug(txTitle, '2026-07-12');
        await importFromContent(engine, txSlug, atomMarkdown({
          title: txTitle, sourcePath: txPath, extraFrontmatter: ['date: 2026-07-12'],
          body: 'User deleted transcript atom.', visibility: 'private', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true,
        }), { noEmbed: true, sourceId: SRC });
        await engine.softDeletePage(txSlug, { sourceId: SRC });

        let calls = 0;
        const chatCounting: () => Promise<ChatResult> = async () => {
          calls++;
          return makeChat([{ title: txTitle, atom_type: 'insight', body: 'Should skip and tombstone.' }])();
        };
        const r1 = await runPhaseExtractAtoms(engine, {
          sourceId: SRC, _chat: chatCounting, _pages: [],
          _transcripts: [{ filePath: txPath, content: txContent, contentHash: txHash }],
        });
        expect(r1.status).toBe('ok');
        expect(calls).toBe(1);
        const [tombRow] = await engine.executeRaw<{ tombstoned: boolean }>(
          `SELECT tombstoned FROM extract_atoms_transcript_state WHERE source_id = $1 AND file_path = $2 AND content_hash = $3`,
          [SRC, txPath, txHash.slice(0, 16)]);
        expect(tombRow?.tombstoned).toBe(true);

        // 2. reuseUnchangedAtoms syncs after_state.revision on a pending lower_page proposal
        const reuseOrigin = 'meetings/2026-07-12-reuse-sync';
        const date = '2026-07-12';
        const writeReuseOrigin = async (tag: string) => {
          await importFromContent(engine, reuseOrigin, [
            '---', 'type: meeting', 'title: Reuse Sync Origin', `date: ${date}`, 'visibility: private', '---', '',
            `Synthetic origin body ${tag} for reuseUnchangedAtoms proposal revision sync. `.repeat(3), '',
          ].join('\n'), { noEmbed: true, sourceId: SRC });
          await setTrustTier(engine, SRC, reuseOrigin, 'external_untrusted');
        };
        await writeReuseOrigin('v1');
        const reuseTitle = 'Reuse Sync Guarded Atom';
        const reuseSlug = deterministicSlug(reuseTitle, date, reuseOrigin);
        await importFromContent(engine, reuseSlug, atomMarkdown({
          title: reuseTitle, sourceSlug: reuseOrigin, extraFrontmatter: [`date: ${date}`],
          body: 'Reuse sync v0.', visibility: 'private', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true,
        }), { noEmbed: true, sourceId: SRC });
        await setTrustTier(engine, SRC, reuseSlug, 'operator_curated');

        const reuseKey = { sourceId: SRC, kind: ATOM_KIND, ownerKey: atomOwnerKey({ kind: 'page', slug: reuseOrigin }) };
        const pubRes = await publishGeneration(engine, atomGenerationAdapter, {
          key: reuseKey,
          input: (await atomGenerationAdapter.readInput(engine, reuseKey, undefined))!,
          items: [markdownItem(reuseSlug, atomMarkdown({
            title: reuseTitle, sourceSlug: reuseOrigin, extraFrontmatter: [`date: ${date}`],
            body: 'Reuse sync v1.', visibility: 'private', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true,
          }))],
          context: { links: [], requestedVisibility: 'private' },
        });
        expect(pubRes.state).toBe('published');
        const [tpBefore] = await engine.executeRaw<{ id: number }>(
          `SELECT tp.id FROM trust_proposals tp JOIN pages p ON p.id = tp.target_id
            WHERE tp.source_id = $1 AND p.slug = $2 AND tp.action = 'lower_page' AND tp.status = 'pending'`,
          [SRC, reuseSlug]);
        expect(tpBefore).toBeDefined();

        const orig1 = (await engine.getPage(reuseOrigin, { sourceId: SRC }))!;
        const id1 = await readAtomPageIdentity(engine, SRC, { slug: reuseOrigin, content: orig1.compiled_truth, contentHash: orig1.content_hash! });
        await writeAtomPageState(engine, SRC, { slug: reuseOrigin, content: orig1.compiled_truth, contentHash: orig1.content_hash!, identity: id1 }, 'complete', 'same-reuse-sha');

        await writeReuseOrigin('v2');
        const orig2 = (await engine.getPage(reuseOrigin, { sourceId: SRC }))!;
        const id2 = await readAtomPageIdentity(engine, SRC, { slug: reuseOrigin, content: orig2.compiled_truth, contentHash: orig2.content_hash! });
        const reused = await reuseUnchangedAtoms(engine, SRC,
          { slug: reuseOrigin, content: orig2.compiled_truth, contentHash: orig2.content_hash!, identity: id2 },
          'same-reuse-sha', { visibility: 'private', date });
        expect(reused).toEqual([reuseSlug]);

        const decided = await decideTrustProposal(engine, Number(tpBefore!.id), 'accept', { confirmation: { via: 'tty' } });
        expect(decided.status).toBe('accepted');
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }), 120_000);

    test('[p1-fix] managed external_untrusted lowering of unknown-tier private atom promotes before_state.prior_tier to operator_curated and resists Pass 2 widening', () => withBrain(backend, async (engine) => {
      const originSlug = 'meetings/2026-07-13-untrusted-unknown-guard';
      const date = '2026-07-13';
      const writeOrigin = async (vis: 'private' | 'world', tier: 'external_untrusted' | 'operator_curated', tag: string) => {
        await importFromContent(engine, originSlug, [
          '---', 'type: meeting', 'title: Untrusted Unknown Origin', `date: ${date}`, `visibility: ${vis}`, '---', '',
          `Synthetic origin body ${tag} testing unknown-tier guard promotion under external_untrusted lowering. `.repeat(3), '',
        ].join('\n'), { noEmbed: true, sourceId: SRC });
        await setTrustTier(engine, SRC, originSlug, tier);
      };

      await writeOrigin('world', 'external_untrusted', 'v1');
      const slugWorld = deterministicSlug('Unknown Private World Origin', date, originSlug);
      const slugPriv = deterministicSlug('Unknown Private Priv Origin', date, originSlug);
      for (const [slug, title] of [[slugWorld, 'Unknown Private World Origin'], [slugPriv, 'Unknown Private Priv Origin']] as const) {
        await importFromContent(engine, slug, [
          '---', 'type: atom', `title: ${title}`, `date: ${date}`, `source_slug: ${originSlug}`, 'visibility: private', '---', '',
          'Legacy unknown-tier private atom v0.', '',
        ].join('\n'), { noEmbed: true, sourceId: SRC });
        await setTrustTier(engine, SRC, slug, 'unknown');
      }

      await setupManaged(engine);
      const session1 = (await managedAtomSession(engine, SRC))!;
      const orig1 = (await engine.getPage(originSlug, { sourceId: SRC }))!;
      const atomOrigin1 = await readAtomOrigin(engine, session1, { kind: 'page', slug: originSlug, content: orig1.compiled_truth, contentHash: orig1.content_hash! });
      const genKey = { sourceId: SRC, kind: ATOM_KIND, ownerKey: atomOwnerKey({ kind: 'page', slug: originSlug }) };
      const pass1 = await publishManagedAtomGeneration(engine, session1, atomOrigin1, [
        {
          slug: slugWorld,
          content: atomMarkdown({ title: 'Unknown Private World Origin', sourceSlug: originSlug, extraFrontmatter: [`date: ${date}`], body: 'Pass 1 untrusted world.', visibility: 'world', managed: true, extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true }),
          links: [],
        },
        {
          slug: slugPriv,
          content: atomMarkdown({ title: 'Unknown Private Priv Origin', sourceSlug: originSlug, extraFrontmatter: [`date: ${date}`], body: 'Pass 1 untrusted private.', visibility: 'private', managed: true, extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true }),
          links: [],
        },
      ], { key: genKey, content: atomOrigin1.contentHash, context: { postCommit: [] } });
      await disposePersistenceConsumer(engine);
      expect(pass1.state).toBe('admitted');

      const props1 = await engine.executeRaw<{ id: number; slug: string; prior_tier: string; has_labels: boolean }>(
        `SELECT tp.id, p.slug, tp.before_state->>'prior_tier' AS prior_tier, (tp.after_state ? 'labels') AS has_labels
           FROM trust_proposals tp JOIN pages p ON p.id = tp.target_id
          WHERE tp.source_id = $1 AND tp.action = 'lower_page' AND tp.status = 'pending' AND p.slug = ANY($2::text[])
          ORDER BY p.slug`,
        [SRC, [slugWorld, slugPriv]],
      );
      expect(props1).toHaveLength(2);
      for (const p of props1) expect(p.prior_tier).toBe('operator_curated');
      expect(props1.find(p => p.slug === slugWorld)?.has_labels).toBe(true);

      // Even after rejecting Pass 1's proposal, Pass 2 (operator_curated/world origin -> agent_written) must stay private
      const tpWorld = props1.find(p => p.slug === slugWorld)!;
      const rej = await decideTrustProposal(engine, Number(tpWorld.id), 'reject', { confirmation: { via: 'tty' } });
      expect(rej.status).toBe('rejected');

      // Update the origin body via put_page and confirm it to user_confirmed so Pass 2 has a fresh content_hash and derives at agent_written (> unknown, < operator_curated)
      const origSnap0 = (await engine.readPageSnapshot(originSlug, { sourceId: SRC }))!;
      await operationsByName.put_page!.handler(
        { engine, remote: false, dryRun: false, sourceId: SRC, config: { engine: engine.kind, embedding_disabled: true } as never, logger: { info() {}, warn() {}, error() {} } },
        {
          slug: originSlug, source_id: SRC, expected_revision: origSnap0.revision, request_id: randomUUID(), wait_ms: 30_000,
          content: [
            '---', 'type: meeting', 'title: Untrusted Unknown Origin', `date: ${date}`, 'visibility: world', '---', '',
            'Synthetic origin body v2 testing unknown-tier guard promotion under external_untrusted lowering. '.repeat(3), '',
          ].join('\n'),
        },
      );
      await disposePersistenceConsumer(engine);
      const origSnap1 = (await engine.readPageSnapshot(originSlug, { sourceId: SRC }))!;
      await confirmPage(engine, { sourceId: SRC, slug: originSlug, expectedRevision: origSnap1.revision, confirmation: { via: 'tty' } });
      await disposePersistenceConsumer(engine);
      // Also test a direct local agent_written put_page trying to widen slugWorld after Pass 1 rejection
      const worldSnap = (await engine.readPageSnapshot(slugWorld, { sourceId: SRC }))!;
      const directPut = await operationsByName.put_page!.handler(
        { engine, remote: false, dryRun: false, sourceId: SRC, config: { engine: engine.kind, embedding_disabled: true } as never, logger: { info() {}, warn() {}, error() {} } },
        {
          slug: slugWorld, source_id: SRC, expected_revision: worldSnap.revision, request_id: randomUUID(), wait_ms: 30_000,
          content: atomMarkdown({ title: 'Unknown Private World Origin', sourceSlug: originSlug, extraFrontmatter: [`date: ${date}`], body: 'Direct local put_page widening attempt.', visibility: 'world', managed: true, extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true }),
        },
      ) as Record<string, any>;
      await disposePersistenceConsumer(engine);
      expect(directPut.privacy_labels_kept?.keys).toContain('visibility');
      expect((await engine.getPage(slugWorld, { sourceId: SRC }))!.frontmatter?.visibility).toBe('private');
      const session2 = (await managedAtomSession(engine, SRC))!;
      const orig2 = (await engine.getPage(originSlug, { sourceId: SRC }))!;
      const atomOrigin2 = await readAtomOrigin(engine, session2, { kind: 'page', slug: originSlug, content: orig2.compiled_truth, contentHash: orig2.content_hash! });
      const pass2 = await publishManagedAtomGeneration(engine, session2, atomOrigin2, [
        {
          slug: slugWorld,
          content: atomMarkdown({ title: 'Unknown Private World Origin', sourceSlug: originSlug, extraFrontmatter: [`date: ${date}`], body: 'Pass 2 agent_written world.', visibility: 'world', managed: true, extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true }),
          links: [],
        },
        {
          slug: slugPriv,
          content: atomMarkdown({ title: 'Unknown Private Priv Origin', sourceSlug: originSlug, extraFrontmatter: [`date: ${date}`], body: 'Pass 2 agent_written world.', visibility: 'world', managed: true, extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true }),
          links: [],
        },
      ], { key: genKey, content: atomOrigin2.contentHash, context: { postCommit: [] } });
      await disposePersistenceConsumer(engine);
      expect(pass2.state).toBe('admitted');
      expect((await engine.getPage(slugWorld, { sourceId: SRC }))!.frontmatter?.visibility).toBe('private');
      expect((await engine.getPage(slugPriv, { sourceId: SRC }))!.frontmatter?.visibility).toBe('private');
    }), 120_000);

    test('[p1-fix] unmanaged Pass 2 content updates keep pending lower_page proposals fresh and supersede withdrawn labels_only proposals', () => withBrain(backend, async (engine) => {
      const originSlug = 'meetings/2026-07-13-unmanaged-pass2-sync';
      const date = '2026-07-13';
      const writeOrigin = async (vis: 'private' | 'world', tag: string) => {
        await importFromContent(engine, originSlug, [
          '---', 'type: meeting', 'title: Unmanaged Pass2 Sync Origin', `date: ${date}`, `visibility: ${vis}`, '---', '',
          `Synthetic origin body ${tag} testing unmanaged Pass 2 pending proposal revision sync. `.repeat(3), '',
        ].join('\n'), { noEmbed: true, sourceId: SRC });
        await setTrustTier(engine, SRC, originSlug, 'operator_curated');
      };

      await writeOrigin('world', 'v1');
      const ownerAtomSlug = deterministicSlug('Owner Tier Pass2 Atom', date, originSlug);
      const labelGuardAtomSlug = deterministicSlug('Label Guard Only Pass2 Atom', date, originSlug);
      await importFromContent(engine, ownerAtomSlug, atomMarkdown({
        title: 'Owner Tier Pass2 Atom', sourceSlug: originSlug, extraFrontmatter: [`date: ${date}`],
        body: 'Owner atom v0.', visibility: 'private', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true,
      }), { noEmbed: true, sourceId: SRC });
      await setTrustTier(engine, SRC, ownerAtomSlug, 'operator_curated');

      await importFromContent(engine, labelGuardAtomSlug, atomMarkdown({
        title: 'Label Guard Only Pass2 Atom', sourceSlug: originSlug, extraFrontmatter: [`date: ${date}`],
        body: 'Agent guarded atom v0.', visibility: 'private', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true,
      }), { noEmbed: true, sourceId: SRC });
      await setTrustTier(engine, SRC, labelGuardAtomSlug, 'agent_written');
      await raisePageLabelGuard(engine, SRC, labelGuardAtomSlug);

      const key = { sourceId: SRC, kind: ATOM_KIND, ownerKey: atomOwnerKey({ kind: 'page', slug: originSlug }) };
      const pass1 = await publishGeneration(engine, atomGenerationAdapter, {
        key,
        input: (await atomGenerationAdapter.readInput(engine, key, undefined))!,
        items: [
          markdownItem(ownerAtomSlug, atomMarkdown({ title: 'Owner Tier Pass2 Atom', sourceSlug: originSlug, extraFrontmatter: [`date: ${date}`], body: 'Owner atom v1.', visibility: 'world', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true })),
          markdownItem(labelGuardAtomSlug, atomMarkdown({ title: 'Label Guard Only Pass2 Atom', sourceSlug: originSlug, extraFrontmatter: [`date: ${date}`], body: 'Agent guarded atom v1.', visibility: 'world', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true })),
        ],
        context: { links: [], requestedVisibility: 'world' },
      });
      expect(pass1.state).toBe('published');

      // Pass 2: origin reverts world -> private and updates both bodies before proposals are reviewed
      await writeOrigin('private', 'v2');
      const pass2 = await publishGeneration(engine, atomGenerationAdapter, {
        key,
        input: (await atomGenerationAdapter.readInput(engine, key, undefined))!,
        items: [
          markdownItem(ownerAtomSlug, atomMarkdown({ title: 'Owner Tier Pass2 Atom', sourceSlug: originSlug, extraFrontmatter: [`date: ${date}`], body: 'Owner atom v2.', visibility: 'private', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true })),
          markdownItem(labelGuardAtomSlug, atomMarkdown({ title: 'Label Guard Only Pass2 Atom', sourceSlug: originSlug, extraFrontmatter: [`date: ${date}`], body: 'Agent guarded atom v2.', visibility: 'private', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true })),
        ],
        context: { links: [], requestedVisibility: 'private' },
      });
      expect(pass2.state).toBe('published');

      // Owner-tier proposal stayed fresh (matching live revision after completeItems) with withdrawn labels cleared -> confirm succeeds
      const [ownerProp] = await engine.executeRaw<{ id: number; status: string; has_labels: boolean; after_rev: string }>(
        `SELECT tp.id, tp.status, (tp.after_state ? 'labels') AS has_labels, tp.after_state->>'revision' AS after_rev
           FROM trust_proposals tp JOIN pages p ON p.id = tp.target_id
          WHERE tp.source_id = $1 AND p.slug = $2 AND tp.action = 'lower_page' ORDER BY tp.id DESC LIMIT 1`,
        [SRC, ownerAtomSlug],
      );
      expect(ownerProp?.status).toBe('pending');
      expect(ownerProp?.has_labels).toBe(false);
      expect(ownerProp?.after_rev).toBe((await engine.readPageSnapshot(ownerAtomSlug, { sourceId: SRC }))!.revision);
      const decided = await decideTrustProposal(engine, Number(ownerProp!.id), 'accept', { confirmation: { via: 'tty' } });
      expect(decided.status).toBe('accepted');

      // Labels-only proposal was superseded on withdrawal (never escalates agent_written -> user_confirmed), and Pass 3 world write is still held private
      const [labelProp] = await engine.executeRaw<{ status: string }>(
        `SELECT tp.status FROM trust_proposals tp JOIN pages p ON p.id = tp.target_id
          WHERE tp.source_id = $1 AND p.slug = $2 AND tp.action = 'lower_page' ORDER BY tp.id DESC LIMIT 1`,
        [SRC, labelGuardAtomSlug],
      );
      expect(labelProp?.status).toBe('superseded');

      await writeOrigin('world', 'v3');
      const pass3 = await publishGeneration(engine, atomGenerationAdapter, {
        key,
        input: (await atomGenerationAdapter.readInput(engine, key, undefined))!,
        items: [
          markdownItem(ownerAtomSlug, atomMarkdown({ title: 'Owner Tier Pass2 Atom', sourceSlug: originSlug, extraFrontmatter: [`date: ${date}`], body: 'Owner atom v3.', visibility: 'world', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true })),
          markdownItem(labelGuardAtomSlug, atomMarkdown({ title: 'Label Guard Only Pass2 Atom', sourceSlug: originSlug, extraFrontmatter: [`date: ${date}`], body: 'Agent guarded atom v3.', visibility: 'world', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true })),
        ],
        context: { links: [], requestedVisibility: 'world' },
      });
      expect(pass3.state).toBe('published');
      expect((await engine.getPage(labelGuardAtomSlug, { sourceId: SRC }))!.frontmatter?.visibility).toBe('private');
    }), 120_000);

    test('[p1-fix] unmanaged transcript release-held without context succeeds over pre-ledger atom, and managed retry preserves requested_visibility and generationKey', () => withBrain(backend, async (engine) => {
      // 1. Unmanaged transcript release-held (no context, no live generation yet) succeeds on pre-ledger extractor-owned transcript atom
      const tmp = mkdtempSync(join(tmpdir(), 'gbrain-p1-fix-tx-'));
      try {
        const txPath = join(tmp, '2026-07-13-held-transcript.txt');
        writeFileSync(txPath, 'Synthetic transcript for unmanaged release-held ownership check. '.repeat(4));
        const txTitle = 'Pre Ledger Transcript Atom';
        const txSlug = deterministicSlug(txTitle, '2026-07-13');
        await importFromContent(engine, txSlug, atomMarkdown({
          title: txTitle, sourcePath: txPath, extraFrontmatter: ['date: 2026-07-13'],
          body: 'Pre-ledger transcript atom v0.', visibility: 'private', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true,
        }), { noEmbed: true, sourceId: SRC });

        const txKey = { sourceId: SRC, kind: ATOM_KIND, ownerKey: `transcript:${createHash('sha256').update(txPath).digest('hex').slice(0, 16)}` };
        const releasedItem = markdownItem(txSlug, atomMarkdown({
          title: txTitle, sourcePath: txPath, extraFrontmatter: ['date: 2026-07-13'],
          body: 'Released held transcript atom v1.', visibility: 'private', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true,
        }));
        const proposalJson = JSON.stringify([releasedItem]);
        await engine.executeRaw(
          `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, run_id, operation_id, hold_id, item_set_hash, held_reason, held_context, proposal, proposal_bytes, attempts)
           VALUES ($1,$2,$3,0,'held','test-run','held:test-hold-1','test-hold-1',$4,'shrunk','{}'::jsonb,$5::text::jsonb,$6,1)`,
          [SRC, ATOM_KIND, txKey.ownerKey, itemSetHash([releasedItem]), proposalJson, Buffer.byteLength(proposalJson)],
        );
        // Publish as release-held without context or input (mirrors repair.ts:329 release-held) when no live generation exists yet
        const relRes = await publishGeneration(engine, atomGenerationAdapter, {
          key: txKey,
          items: [releasedItem],
          runId: 'release:test-hold-1',
          release: { holdId: 'test-hold-1', reason: 'shrunk' },
        });
        expect(relRes.state).toBe('published');
        // #13265: gbrain has no record of this atom, so it can't rule out an owner's edit: the release keeps it and names it.
        expect(relRes).toMatchObject({ edited: [txSlug] });
        expect((await engine.getPage(txSlug, { sourceId: SRC }))!.compiled_truth).toContain('Pre-ledger transcript atom v0.');

        // 2. publishManagedAtoms stamps retainedGenerationKey onto managed_atom_page intent, and retryManagedAtomBatch preserves requested_visibility + generationKey
        const retryOrigin = 'meetings/2026-07-13-managed-retry';
        await importFromContent(engine, retryOrigin, [
          '---', 'type: meeting', 'title: Managed Retry Origin', 'date: 2026-07-13', 'visibility: world', '---', '',
          'Synthetic origin testing managed retry requested_visibility and generationKey preservation. '.repeat(3), '',
        ].join('\n'), { noEmbed: true, sourceId: SRC });
        await setTrustTier(engine, SRC, retryOrigin, 'operator_curated');

        const retryTitle = 'Managed Retry Guarded Atom';
        const retrySlug = deterministicSlug(retryTitle, '2026-07-13', retryOrigin);
        await importFromContent(engine, retrySlug, atomMarkdown({
          title: retryTitle, sourceSlug: retryOrigin, extraFrontmatter: ['date: 2026-07-13'],
          body: 'Managed retry atom v0.', visibility: 'private', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true,
        }), { noEmbed: true, sourceId: SRC });
        await setTrustTier(engine, SRC, retrySlug, 'operator_curated');

        await setupManaged(engine);
        const session = (await managedAtomSession(engine, SRC))!;
        const origRow = (await engine.getPage(retryOrigin, { sourceId: SRC }))!;
        const origin = await readAtomOrigin(engine, session, { kind: 'page', slug: retryOrigin, content: origRow.compiled_truth, contentHash: origRow.content_hash! });
        const retryGenKey = { sourceId: SRC, kind: ATOM_KIND, ownerKey: atomOwnerKey({ kind: 'page', slug: retryOrigin }) };
        const beforeSnap = (await engine.readPageSnapshot(retrySlug, { sourceId: SRC }))!;

        // Simulate a failed managed batch whose admitted managed_atom_page intent had pre-preserved private content + requested_visibility: 'world' + generationKey
        const failedRunKey = `failed-retry-${randomUUID().slice(0, 8)}`;
        const failedAtomReqId = randomUUID();
        const failedCompleteReqId = randomUUID();
        const preservedRetryContent = atomMarkdown({
          title: retryTitle, sourceSlug: retryOrigin, extraFrontmatter: ['date: 2026-07-13'],
          body: 'Managed retry atom v1.', visibility: 'private', managed: true, extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true,
        });
        const atomIntent: AtomIntent = {
          kind: 'managed_atom_page', runKey: failedRunKey, origin, expected_revision: beforeSnap.revision,
          content: preservedRetryContent, links: [], requested_visibility: 'world', generationKey: retryGenKey,
        };
        const admittedAtom = await admitWrite(engine, {
          principal: session.authority.principal, authority: session.authority, operation: 'submit_job',
          sourceId: SRC, sourceIncarnation: session.incarnation, slug: retrySlug, pageId: beforeSnap.page.id,
          requestId: failedAtomReqId, callerIntent: atomIntent, intent: atomIntent,
        });
        await engine.transaction(tx => completeWrite(tx, admittedAtom, 'failed', {}, { code: 'storage_error', message: 'simulated failure before apply' }));
        const completeIntent: AtomIntent = {
          kind: 'managed_atom_complete', runKey: failedRunKey, origin, children: [admittedAtom.id], retainedGenerationKey: retryGenKey,
        };
        const admittedComplete = await admitWrite(engine, {
          principal: session.authority.principal, authority: session.authority, operation: 'submit_job',
          sourceId: SRC, sourceIncarnation: session.incarnation, slug: '__managed_atom_complete__', pageId: null,
          requestId: failedCompleteReqId, callerIntent: completeIntent, intent: completeIntent,
        });
        await engine.transaction(tx => completeWrite(tx, admittedComplete, 'failed', {}, { code: 'storage_error', message: 'simulated batch failure' }));

        const retried = await retryManagedAtomBatch(engine, SRC, failedCompleteReqId, randomUUID());
        await disposePersistenceConsumer(engine);
        expect(retried.status).toBe('completed');
        expect((await engine.getPage(retrySlug, { sourceId: SRC }))!.frontmatter?.visibility).toBe('private');

        // Verify admitted retry intent carried generationKey + requested_visibility and filed the held-visibility lower_page proposal
        const [retriedReq] = await engine.executeRaw<{ intent: AtomIntent }>(
          `SELECT intent FROM persistence_requests WHERE source_id = $1 AND slug = $2 AND state = 'committed' ORDER BY created_at DESC LIMIT 1`,
          [SRC, retrySlug],
        );
        expect(retriedReq?.intent?.generationKey).toEqual(retryGenKey);
        expect(retriedReq?.intent?.requested_visibility).toBe('world');
        const [retryProp] = await engine.executeRaw<{ has_labels: boolean; prior_tier: string }>(
          `SELECT (tp.after_state ? 'labels') AS has_labels, tp.before_state->>'prior_tier' AS prior_tier
             FROM trust_proposals tp JOIN pages p ON p.id = tp.target_id
            WHERE tp.source_id = $1 AND p.slug = $2 AND tp.action = 'lower_page' AND tp.status = 'pending'`,
          [SRC, retrySlug],
        );
        expect(retryProp?.has_labels).toBe(true);
        expect(retryProp?.prior_tier).toBe('operator_curated');
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }), 120_000);

    test('[p2-fix#2] managed Pass 2 private revert supersedes withdrawn labels_only proposal without escalating agent_written to user_confirmed', () => withBrain(backend, async (engine) => {
      const date = '2026-07-14';
      const originSlug = `meetings/${date}-managed-labels-withdraw`;
      const title = 'Managed Labels Only Withdraw Atom';
      const slug = deterministicSlug(title, date, originSlug);
      const writeOrigin = async (visibility: 'world' | 'private', tag: string) => {
        await importFromContent(engine, originSlug, [
          '---', 'type: meeting', 'title: Managed Labels Withdraw Source', `date: ${date}`, `visibility: ${visibility}`, '---', '',
          `Synthetic source note revision ${tag} testing managed labels_only proposal withdrawal and non-escalation. `.repeat(3), '',
        ].join('\n'), { noEmbed: true, sourceId: SRC });
        await setTrustTier(engine, SRC, originSlug, 'operator_curated');
      };

      await writeOrigin('world', 'v1');
      await importFromContent(engine, slug, atomMarkdown({
        title, sourceSlug: originSlug, extraFrontmatter: [`date: ${date}`],
        body: 'Managed agent_written guarded atom v0.', visibility: 'private', managed: true,
        extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true,
      }), { noEmbed: true, sourceId: SRC });
      await setTrustTier(engine, SRC, slug, 'agent_written');
      await raisePageLabelGuard(engine, SRC, slug);
      await setupManaged(engine);

      // Pass 1: source visibility=world -> visibility stays private, pending labels_only lower_page proposal created
      const srcV1 = (await engine.getPage(originSlug, { sourceId: SRC }))!;
      const p1 = await runPhaseExtractAtoms(engine, {
        sourceId: SRC,
        _transcripts: [],
        _pages: [{ slug: originSlug, content: srcV1.compiled_truth, contentHash: srcV1.content_hash! }],
        _chat: makeChat([{ title, atom_type: 'insight', body: 'Managed agent_written guarded atom v1.' }]),
      });
      await disposePersistenceConsumer(engine);
      expect(p1.status).toBe('ok');
      expect((await engine.getPage(slug, { sourceId: SRC }))!.frontmatter?.visibility).toBe('private');

      const [tp1] = await engine.executeRaw<{ id: number; status: string; has_labels: boolean; page_tier: string; prior_tier: string }>(
        `SELECT tp.id, tp.status, (tp.after_state ? 'labels') AS has_labels,
                tp.before_state->>'page_tier' AS page_tier, tp.before_state->>'prior_tier' AS prior_tier
           FROM trust_proposals tp JOIN pages p ON p.id = tp.target_id
          WHERE tp.source_id = $1 AND p.slug = $2 AND tp.action = 'lower_page' ORDER BY tp.id DESC LIMIT 1`,
        [SRC, slug],
      );
      expect(tp1?.status).toBe('pending');
      expect(tp1?.has_labels).toBe(true);
      expect(tp1?.page_tier).toBe('agent_written');
      expect(tp1?.prior_tier).toBe('operator_curated');

      // Pass 2: source reverts world -> private with body update -> labels_only proposal must be superseded (NOT stripped in place)
      await setManagedMode(engine, false);
      await writeOrigin('private', 'v2');
      await setManagedMode(engine, true);
      const srcV2 = (await engine.getPage(originSlug, { sourceId: SRC }))!;
      const p2 = await runPhaseExtractAtoms(engine, {
        sourceId: SRC,
        _transcripts: [],
        _pages: [{ slug: originSlug, content: srcV2.compiled_truth, contentHash: srcV2.content_hash! }],
        _chat: makeChat([{ title, atom_type: 'insight', body: 'Managed agent_written guarded atom v2.' }]),
      });
      await disposePersistenceConsumer(engine);
      expect(p2.status).toBe('ok');

      const [tp1After] = await engine.executeRaw<{ status: string; resolution: string | null; has_labels: boolean }>(
        `SELECT status, after_state->>'resolution' AS resolution, (after_state ? 'labels') AS has_labels
           FROM trust_proposals WHERE id = $1`,
        [Number(tp1!.id)],
      );
      expect(tp1After?.status).toBe('superseded');
      expect(tp1After?.resolution).toBe('labels_withdrawn');
      expect(tp1After?.has_labels).toBe(true);

      const pendingAfter = await engine.executeRaw<{ id: number }>(
        `SELECT tp.id FROM trust_proposals tp JOIN pages p ON p.id = tp.target_id
          WHERE tp.source_id = $1 AND p.slug = $2 AND tp.action = 'lower_page' AND tp.status = 'pending'`,
        [SRC, slug],
      );
      expect(pendingAfter).toHaveLength(0);

      // Attempting to accept the superseded proposal is refused and never promotes agent_written -> user_confirmed
      const acceptAttempt = await decideTrustProposal(engine, Number(tp1!.id), 'accept', { confirmation: { via: 'tty' } });
      expect(acceptAttempt.status).toBe('refused');
      expect(acceptAttempt.reason).toBe('superseded');
      const tierAfter = await engine.readStoredPageTier(SRC, slug);
      expect(tierAfter).toBe('agent_written');

      // Pass 3: source flips back to world -> page_label_guards still holds visibility=private and opens a fresh labels_only proposal
      await setManagedMode(engine, false);
      await writeOrigin('world', 'v3');
      await setManagedMode(engine, true);
      const srcV3 = (await engine.getPage(originSlug, { sourceId: SRC }))!;
      const p3 = await runPhaseExtractAtoms(engine, {
        sourceId: SRC,
        _transcripts: [],
        _pages: [{ slug: originSlug, content: srcV3.compiled_truth, contentHash: srcV3.content_hash! }],
        _chat: makeChat([{ title, atom_type: 'insight', body: 'Managed agent_written guarded atom v3.' }]),
      });
      await disposePersistenceConsumer(engine);
      expect(p3.status).toBe('ok');
      expect((await engine.getPage(slug, { sourceId: SRC }))!.frontmatter?.visibility).toBe('private');
      const [tp3] = await engine.executeRaw<{ id: number; status: string; has_labels: boolean }>(
        `SELECT tp.id, tp.status, (tp.after_state ? 'labels') AS has_labels
           FROM trust_proposals tp JOIN pages p ON p.id = tp.target_id
          WHERE tp.source_id = $1 AND p.slug = $2 AND tp.action = 'lower_page' AND tp.status = 'pending'`,
        [SRC, slug],
      );
      expect(tp3?.status).toBe('pending');
      expect(tp3?.has_labels).toBe(true);
      expect(Number(tp3?.id)).not.toBe(Number(tp1!.id));
    }), 120_000);

    test('[p2-fix#3] relocated transcript preserves superseded user-deleted tombstones and retired atoms across unmanaged and managed re-extraction without duplication or revival', () => withBrain(backend, async (engine) => {
      const tmp = mkdtempSync(join(tmpdir(), 'gbrain-p2-fix3-reloc-'));
      try {
        const oldDir = join(tmp, 'root-old');
        const newDir = join(tmp, 'root-new');
        mkdirSync(oldDir, { recursive: true });
        mkdirSync(newDir, { recursive: true });
        const date = '2026-07-14';

        // 1. User-deleted atom after relocation + intervening generation (Gen 1 superseded, Gen 2 live without deleted atom)
        const delKey = 'sessions/2026-07-14-reloc-del.txt';
        const delOld = join(oldDir, '2026-07-14-reloc-del.txt');
        const delNew = join(newDir, '2026-07-14-reloc-del.txt');
        const delContent1 = 'Transcript gen 1 body covering governance milestones and alpha topic. '.repeat(4);
        writeFileSync(delOld, delContent1);
        const delTitle = 'Deleted After Relocation Atom';
        const keptTitle = 'Kept After Relocation Atom';
        const delLegacySlug = deterministicSlug(delTitle, date);
        const delDisambSlug = deterministicSlug(delTitle, date, delKey);
        const keptLegacySlug = deterministicSlug(keptTitle, date);

        const oldRoot = { path: oldDir, label: 'sessions' };
        const newRoot = { path: newDir, label: 'sessions' };
        const g1 = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _pages: [],
          _transcripts: [{ filePath: delOld, root: oldRoot, content: delContent1, contentHash: createHash('sha256').update(delContent1).digest('hex') }],
          _chat: makeChat([
            { title: delTitle, atom_type: 'insight', body: 'Atom the user will delete.' },
            { title: keptTitle, atom_type: 'insight', body: 'Sibling atom v1.' },
          ]),
        });
        expect(g1.status).toBe('ok');
        expect(await engine.getPage(delLegacySlug, { sourceId: SRC })).not.toBeNull();

        // User soft-deletes delLegacySlug (no retired_by -> user tombstone with source_path = delOld)
        await engine.softDeletePages([delLegacySlug], { sourceId: SRC });

        // Relocate transcript to delNew and publish Gen 2 with only keptTitle (Gen 1 -> superseded; Gen 2 -> live without delLegacySlug)
        const delContent2 = 'Transcript gen 2 body relocated to new root with sibling edit. '.repeat(4);
        writeFileSync(delNew, delContent2);
        const g2 = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _pages: [],
          _transcripts: [{ filePath: delNew, root: newRoot, content: delContent2, contentHash: createHash('sha256').update(delContent2).digest('hex') }],
          _chat: makeChat([{ title: keptTitle, atom_type: 'insight', body: 'Sibling atom v2.' }]),
        });
        expect(g2.status).toBe('ok');

        // Gen 3 at delNew re-emits delTitle -> must recognize ownership via superseded Gen 1, keep delLegacySlug tombstoned, and NOT mint delDisambSlug
        const delContent3 = 'Transcript gen 3 body relocated re-emitting deleted title and sibling. '.repeat(4);
        writeFileSync(delNew, delContent3);
        const resolvedDelSlug = await resolveTranscriptAtomSlug(
          engine, SRC, delTitle, { filePath: delNew, transcriptKey: delKey }, date,
          (t, _src, scope, d) => deterministicSlug(t, d, scope),
        );
        expect(resolvedDelSlug).toBe(delLegacySlug);
        expect(await shouldSkipUserDeletedAtom(engine, SRC, delLegacySlug, { kind: 'transcript', filePath: delNew, transcriptKey: delKey })).toBe(true);

        const g3 = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _pages: [],
          _transcripts: [{ filePath: delNew, root: newRoot, content: delContent3, contentHash: createHash('sha256').update(delContent3).digest('hex') }],
          _chat: makeChat([
            { title: delTitle, atom_type: 'insight', body: 'Must never revive under disambiguated slug.' },
            { title: keptTitle, atom_type: 'insight', body: 'Sibling atom v3.' },
          ]),
        });
        expect(g3.status).toBe('ok');
        expect(await engine.getPage(delLegacySlug, { sourceId: SRC })).toBeNull();
        expect(await engine.getPage(delDisambSlug, { sourceId: SRC })).toBeNull();
        expect((await engine.getPage(keptLegacySlug, { sourceId: SRC }))!.compiled_truth).toContain('Sibling atom v3.');

        // 2. Retired atom re-extracted after relocation (unmanaged): must revive original slug without duplicating or throwing page_identity_changed
        const retKey = 'sessions/2026-07-14-reloc-retire.txt';
        const retOld = join(oldDir, '2026-07-14-reloc-retire.txt');
        const retNew = join(newDir, '2026-07-14-reloc-retire.txt');
        const retC1 = 'Transcript retire gen 1 body with two insights for relocation test. '.repeat(4);
        writeFileSync(retOld, retC1);
        const retTitle = 'Retired After Relocation Atom';
        const sibTitle = 'Sibling Retire Relocation Atom';
        const retLegacySlug = deterministicSlug(retTitle, date);
        const retDisambSlug = deterministicSlug(retTitle, date, retKey);

        const r1 = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _pages: [],
          _transcripts: [{ filePath: retOld, root: oldRoot, content: retC1, contentHash: createHash('sha256').update(retC1).digest('hex') }],
          _chat: makeChat([
            { title: retTitle, atom_type: 'insight', body: 'Retired candidate v1.' },
            { title: sibTitle, atom_type: 'insight', body: 'Retire sibling v1.' },
          ]),
        });
        expect(r1.status).toBe('ok');

        // Gen 2 retires retLegacySlug (action='retired', deleted_at!=null, source_path=retOld)
        const retC2 = 'Transcript retire gen 2 body dropping first insight while keeping sibling. '.repeat(4);
        writeFileSync(retOld, retC2);
        const r2 = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _pages: [],
          _transcripts: [{ filePath: retOld, root: oldRoot, content: retC2, contentHash: createHash('sha256').update(retC2).digest('hex') }],
          _chat: makeChat([{ title: sibTitle, atom_type: 'insight', body: 'Retire sibling v2.' }]),
        });
        expect(r2.status).toBe('ok');
        expect(await engine.getPage(retLegacySlug, { sourceId: SRC })).toBeNull();

        // Relocate transcript to retNew and re-extract retTitle + sibTitle -> revives retLegacySlug in place (no duplicate retDisambSlug, no page_identity_changed)
        const retC3 = 'Transcript retire gen 3 relocated body reviving retired atom cleanly. '.repeat(4);
        writeFileSync(retNew, retC3);
        const r3 = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _pages: [],
          _transcripts: [{ filePath: retNew, root: newRoot, content: retC3, contentHash: createHash('sha256').update(retC3).digest('hex') }],
          _chat: makeChat([
            { title: retTitle, atom_type: 'insight', body: 'Revived after relocation v3.' },
            { title: sibTitle, atom_type: 'insight', body: 'Retire sibling v3.' },
          ]),
        });
        expect(r3.status).toBe('ok');
        const revivedRet = await engine.getPage(retLegacySlug, { sourceId: SRC });
        expect(revivedRet).not.toBeNull();
        expect(revivedRet!.compiled_truth).toContain('Revived after relocation v3.');
        expect(await engine.getPage(retDisambSlug, { sourceId: SRC })).toBeNull();

        // 3. Managed retired atom re-extracted after relocation also revives cleanly at its original slug
        await setupManaged(engine);
        const mKey = 'sessions/2026-07-14-managed-reloc-retire.txt';
        const mOld = join(oldDir, '2026-07-14-managed-reloc-retire.txt');
        const mNew = join(newDir, '2026-07-14-managed-reloc-retire.txt');
        const mC1 = 'Managed transcript gen 1 body for relocation retirement revival test. '.repeat(4);
        writeFileSync(mOld, mC1);
        const mRetTitle = 'Managed Retired Relocation Atom';
        const mSibTitle = 'Managed Sibling Relocation Atom';
        const mRetLegacySlug = deterministicSlug(mRetTitle, date);
        const mRetDisambSlug = deterministicSlug(mRetTitle, date, mKey);

        const mr1 = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _pages: [],
          _transcripts: [{ filePath: mOld, root: oldRoot, content: mC1, contentHash: createHash('sha256').update(mC1).digest('hex') }],
          _chat: makeChat([
            { title: mRetTitle, atom_type: 'insight', body: 'Managed retired candidate v1.' },
            { title: mSibTitle, atom_type: 'insight', body: 'Managed sibling v1.' },
          ]),
        });
        await disposePersistenceConsumer(engine);
        expect(mr1.status).toBe('ok');

        const mC2 = 'Managed transcript gen 2 body retiring first atom cleanly before move. '.repeat(4);
        writeFileSync(mOld, mC2);
        const mr2 = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _pages: [],
          _transcripts: [{ filePath: mOld, root: oldRoot, content: mC2, contentHash: createHash('sha256').update(mC2).digest('hex') }],
          _chat: makeChat([{ title: mSibTitle, atom_type: 'insight', body: 'Managed sibling v2.' }]),
        });
        await disposePersistenceConsumer(engine);
        expect(mr2.status).toBe('ok');
        expect(await engine.getPage(mRetLegacySlug, { sourceId: SRC })).toBeNull();

        const mC3 = 'Managed transcript gen 3 relocated body reviving retired atom cleanly. '.repeat(4);
        writeFileSync(mNew, mC3);
        const mr3 = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _pages: [],
          _transcripts: [{ filePath: mNew, root: newRoot, content: mC3, contentHash: createHash('sha256').update(mC3).digest('hex') }],
          _chat: makeChat([
            { title: mRetTitle, atom_type: 'insight', body: 'Managed revived after relocation v3.' },
            { title: mSibTitle, atom_type: 'insight', body: 'Managed sibling v3.' },
          ]),
        });
        await disposePersistenceConsumer(engine);
        expect(mr3.status).toBe('ok');
        const revivedManaged = await engine.getPage(mRetLegacySlug, { sourceId: SRC });
        expect(revivedManaged).not.toBeNull();
        expect(revivedManaged!.compiled_truth).toContain('Managed revived after relocation v3.');
        expect(await engine.getPage(mRetDisambSlug, { sourceId: SRC })).toBeNull();

        // 4. Stale superseded locator veto: Transcript A leaves path L (superseded), Transcript B publishes atom-b at L and moves away unmodified -> A cannot steal B's live atom-b
        await setManagedMode(engine, false);
        const sharedPath = join(oldDir, '2026-07-14-shared.txt');
        const aFinalPath = join(newDir, '2026-07-14-a-final.txt');
        const bFinalPath = join(newDir, '2026-07-14-b-final.txt');
        const aC1 = 'Transcript A gen 1 at shared path before moving away. '.repeat(4);
        writeFileSync(sharedPath, aC1);
        const aKey = 'sessions/2026-07-14-a.txt';
        const bKey = 'sessions/2026-07-14-b.txt';
        const aOnlyTitle = 'Transcript A Own Atom';
        const bStealTitle = 'Transcript B Protected Live Atom';
        const bLegacySlug = deterministicSlug(bStealTitle, date);

        const aKeyObj = { sourceId: SRC, kind: ATOM_KIND, ownerKey: atomOwnerKey({ kind: 'transcript', transcriptKey: aKey }) };
        const aSlug = deterministicSlug(aOnlyTitle, date);
        const a1Input = { pin: createHash('sha256').update(aC1).digest('hex'), size: Buffer.byteLength(aC1) };
        const a1 = await publishGeneration(engine, atomGenerationAdapter, {
          key: aKeyObj,
          input: a1Input,
          items: [markdownItem(aSlug, atomMarkdown({ title: aOnlyTitle, sourcePath: sharedPath, extraFrontmatter: [`date: ${date}`], body: 'A v1.', visibility: 'private', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true }))],
          locator: sharedPath,
          context: { locator: sharedPath, transcriptInput: a1Input, postCommit: [] },
        });
        expect(a1.state).toBe('published');

        const aC2 = 'Transcript A gen 2 moved to a-final leaving shared path behind. '.repeat(4);
        writeFileSync(aFinalPath, aC2);
        const a2Input = { pin: createHash('sha256').update(aC2).digest('hex'), size: Buffer.byteLength(aC2) };
        const a2 = await publishGeneration(engine, atomGenerationAdapter, {
          key: aKeyObj,
          input: a2Input,
          items: [markdownItem(aSlug, atomMarkdown({ title: aOnlyTitle, sourcePath: aFinalPath, extraFrontmatter: [`date: ${date}`], body: 'A v2.', visibility: 'private', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true }))],
          locator: aFinalPath,
          context: { locator: aFinalPath, transcriptInput: a2Input, postCommit: [] },
        });
        expect(a2.state).toBe('published');

        const bC1 = 'Transcript B gen 1 at reused shared path owning atom-b. '.repeat(4);
        writeFileSync(sharedPath, bC1);
        const bKeyObj = { sourceId: SRC, kind: ATOM_KIND, ownerKey: atomOwnerKey({ kind: 'transcript', transcriptKey: bKey }) };
        const b1Input = { pin: createHash('sha256').update(bC1).digest('hex'), size: Buffer.byteLength(bC1) };
        const b1 = await publishGeneration(engine, atomGenerationAdapter, {
          key: bKeyObj,
          input: b1Input,
          items: [markdownItem(bLegacySlug, atomMarkdown({ title: bStealTitle, sourcePath: sharedPath, extraFrontmatter: [`date: ${date}`], body: 'B protected live body.', visibility: 'private', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true }))],
          locator: sharedPath,
          context: { locator: sharedPath, transcriptInput: b1Input, postCommit: [] },
        });
        expect(b1.state).toBe('published');
        writeFileSync(bFinalPath, bC1);
        await engine.executeRaw(
          `UPDATE derived_generations SET locator = $2 WHERE source_id = $1 AND kind = $3 AND owner_key = $4 AND state = 'live'`,
          [SRC, bFinalPath, ATOM_KIND, bKeyObj.ownerKey],
        );

        const aResolvedB = await resolveTranscriptAtomSlug(
          engine, SRC, bStealTitle, { filePath: aFinalPath, transcriptKey: aKey }, date,
          (t, _src, scope, d) => deterministicSlug(t, d, scope),
        );
        expect(aResolvedB).toBe(deterministicSlug(bStealTitle, date, aKey));
        const aStealInput = { pin: createHash('sha256').update('A steal attempt').digest('hex'), size: 15 };
        await expect(publishGeneration(engine, atomGenerationAdapter, {
          key: aKeyObj,
          input: aStealInput,
          items: [markdownItem(bLegacySlug, atomMarkdown({ title: bStealTitle, sourcePath: aFinalPath, extraFrontmatter: [`date: ${date}`], body: 'A steal attempt.', visibility: 'world', extractedBy: 'extract_atoms-v0.41.2.1', dreamGenerated: true }))],
          locator: aFinalPath,
          context: { locator: aFinalPath, transcriptInput: aStealInput, postCommit: [] },
        })).rejects.toThrow(/different source/i);
        expect((await engine.getPage(bLegacySlug, { sourceId: SRC }))!.compiled_truth).toContain('B protected live body.');
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }), 120_000);
  });
}


