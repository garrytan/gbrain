import { describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { operations } from '../src/core/operations.ts';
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
import { managedAtomSession, prepareManagedAtomMutation, publishManagedAtomGeneration, publishManagedAtoms, readAtomOrigin } from '../src/core/persistence/atom-maintenance.ts';
import { extractorOwnedAtomSql, hasCuratedAtomMarkers, isExtractorOwnedAtom, isRetirableOwnedAtom, preserveAtomFrontmatter, retirableAtomSql } from '../src/core/persistence/atom-preservation.ts';
import { claimNextWrite, admitWrite } from '../src/core/persistence/journal.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { ATOM_KIND, atomGenerationAdapter, atomOwnerKey } from '../src/core/generations/adapters/atoms.ts';
import { markdownItem } from '../src/core/generations/adapters/page.ts';
import { publishGeneration } from '../src/core/generations/publish.ts';
import { staleAtoms } from '../src/core/repair/stale-atoms.ts';
import { readAtomPageIdentity, withdrawnQuoteAtoms } from '../src/core/cycle/extract-atoms-page-state.ts';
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

async function setTrustTier(engine: BrainEngine, sourceId: string, slug: string, tier: 'agent_written' | 'operator_curated'): Promise<void> {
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

async function withBrain(backend: TestBackend, fn: (engine: BrainEngine, home: string) => Promise<void>): Promise<void> {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const home = mkdtempSync(join(tmpdir(), 'gbrain-atom-acl-'));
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

function curatedAtomMarkdown(opts: {
  title: string;
  sourceSlug: string;
  body: string;
  managed?: boolean;
  sourceSha256?: string;
  extraFrontmatter?: string[];
}): string {
  return [
    '---',
    'type: atom',
    `title: ${opts.title}`,
    'atom_type: insight',
    `source_slug: ${opts.sourceSlug}`,
    'access: private',
    'visibility: private',
    'readable_by:',
    `  - ${OWNER}`,
    `speaker: ${OWNER}`,
    'source_anchor: L12-L18',
    `source_sha256: ${opts.sourceSha256 ?? SAMPLE_SHA}`,
    ...(opts.managed ? ['managed_extraction: true', 'extracted_by: extract_atoms-v0.41.2.1', 'dream_generated: true'] : []),
    ...(opts.extraFrontmatter ?? []),
    '---',
    '',
    opts.body,
    '',
  ].join('\n');
}

function deterministicSlug(title: string, sourceSlug: string, date: string): string {
  const hash = createHash('sha256').update(`${sourceSlug}\0${title}`).digest('hex').slice(0, 8);
  const stem = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return `atoms/${date}/${stem}-${hash}`;
}

for (const backend of testBackends()) {
  describe(`[${backend}] atom extraction preserves restricted ACLs and editorial metadata`, () => {
    for (const managed of [true, false] as const) {
      test(`${managed ? 'managed' : 'unmanaged'} extraction does not collide onto a non-managed owner-only DB atom at a custom slug`, () => withBrain(backend, async (engine) => {
        const reads = await setupRemoteReaders(engine);
        const sourceSlug = 'notes/private/2026-09-03-sample-source';
        const customAtomSlug = 'atoms/private/sample-topic/example-atom';
        const canary = 'canarycuratedprivateatom01';
        await importFromContent(engine, sourceSlug, [
          '---',
          'type: note',
          'title: Private Source Note',
          'visibility: private',
          '---',
          '',
          'A private operational note with enough words for atom extraction. '.repeat(25),
        ].join('\n'), { noEmbed: true, sourceId: SRC });
        await importFromContent(engine, customAtomSlug, curatedAtomMarkdown({
          title: 'Example Private Claim',
          sourceSlug,
          body: `Curated owner-only atom body ${canary}.`,
        }), { noEmbed: true, sourceId: SRC });

        await setTrustTier(engine, SRC, sourceSlug, 'operator_curated');
        await setTrustTier(engine, SRC, customAtomSlug, 'agent_written');
        const beforePage = (await engine.getPage(customAtomSlug, { sourceId: SRC }))!;
        const beforeSnap = (await engine.readPageSnapshot(customAtomSlug, { sourceId: SRC }))!;
        const [beforeAccess] = await whoCanRead(engine, customAtomSlug, SRC);
        expect(beforeAccess?.members).toEqual([OWNER]);
        expect(beforeAccess?.readers).toEqual([`member:${OWNER}`]);
        expect(await reads('owner', customAtomSlug, canary)).toBe(true);
        expect(await reads('other', customAtomSlug, canary)).toBe(false);

        if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        const sourcePage = (await engine.getPage(sourceSlug, { sourceId: SRC }))!;
        const result = await runPhaseExtractAtoms(engine, {
          _transcripts: [],
          _pages: [{ slug: sourcePage.slug, content: sourcePage.compiled_truth, contentHash: sourcePage.content_hash! }],
          _chat: makeChat([{ title: 'example private claim', atom_type: 'insight', body: 'Re-extracted body that must land separately.' }]),
        });
        expect(result.status).toBe('ok');

        const afterPage = (await engine.getPage(customAtomSlug, { sourceId: SRC }))!;
        const afterSnap = (await engine.readPageSnapshot(customAtomSlug, { sourceId: SRC }))!;
        expect(afterSnap.revision).toBe(beforeSnap.revision);
        expect(afterPage.compiled_truth).toContain(canary);
        expect(afterPage.frontmatter).toMatchObject({
          access: 'private',
          visibility: 'private',
          readable_by: [OWNER],
          speaker: OWNER,
          source_anchor: 'L12-L18',
          source_sha256: SAMPLE_SHA,
        });
        expect(afterPage.frontmatter.managed_extraction).toBeUndefined();

        const [afterAccess] = await whoCanRead(engine, customAtomSlug, SRC);
        expect(afterAccess?.members).toEqual([OWNER]);
        expect(afterAccess?.readers).toEqual([`member:${OWNER}`]);
        expect(afterAccess?.private).toBe(true);
        expect(await reads('owner', customAtomSlug, canary)).toBe(true);
        expect(await reads('other', customAtomSlug, canary)).toBe(false);

        const expectedSlug = deterministicSlug('example private claim', sourceSlug, '2026-09-03');
        const extracted = await engine.getPage(expectedSlug, { sourceId: SRC });
        expect(extracted).not.toBeNull();
        expect(extracted?.frontmatter.visibility).toBe('private');
        expect(beforePage.slug).not.toBe(expectedSlug);
      }), 120_000);

      test(`${managed ? 'managed' : 'unmanaged'} extraction disambiguates instead of overwriting a non-managed owner-only atom at the exact deterministic slug`, () => withBrain(backend, async (engine) => {
        const reads = await setupRemoteReaders(engine);
        const sourceSlug = 'notes/private/2026-09-04-deterministic-source';
        const title = 'Direct Slug Private Claim';
        const exactSlug = deterministicSlug(title, sourceSlug, '2026-09-04');
        const canary = 'canarydirectslugprivate02';
        await importFromContent(engine, sourceSlug, [
          '---',
          'type: note',
          'title: Deterministic Source Note',
          'visibility: private',
          '---',
          '',
          'Private source material that triggers a direct deterministic slug hit. '.repeat(25),
        ].join('\n'), { noEmbed: true, sourceId: SRC });
        await importFromContent(engine, exactSlug, curatedAtomMarkdown({
          title,
          sourceSlug,
          body: `Curated owner-only direct-slug atom ${canary}.`,
        }), { noEmbed: true, sourceId: SRC });

        if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        const beforeSnap = (await engine.readPageSnapshot(exactSlug, { sourceId: SRC }))!;
        const sourcePage = (await engine.getPage(sourceSlug, { sourceId: SRC }))!;
        const chat = makeChat([{ title, atom_type: 'insight', body: 'Extracted claim routed around curated direct-slug atom.' }]);
        const first = await runPhaseExtractAtoms(engine, {
          _transcripts: [],
          _pages: [{ slug: sourcePage.slug, content: sourcePage.compiled_truth, contentHash: sourcePage.content_hash! }],
          _chat: chat,
        });
        expect(first.status).toBe('ok');

        const afterSnap = (await engine.readPageSnapshot(exactSlug, { sourceId: SRC }))!;
        expect(afterSnap.revision).toBe(beforeSnap.revision);
        expect(afterSnap.page.compiled_truth).toContain(canary);
        expect(afterSnap.page.frontmatter).toMatchObject({
          access: 'private',
          visibility: 'private',
          readable_by: [OWNER],
          speaker: OWNER,
          source_anchor: 'L12-L18',
          source_sha256: SAMPLE_SHA,
        });
        const [afterAccess] = await whoCanRead(engine, exactSlug, SRC);
        expect(afterAccess?.members).toEqual([OWNER]);
        expect(await reads('owner', exactSlug, canary)).toBe(true);
        expect(await reads('other', exactSlug, canary)).toBe(false);

        const allAtoms = await engine.executeRaw<{ slug: string }>(
          `SELECT slug FROM pages WHERE source_id = $1 AND type = 'atom' AND deleted_at IS NULL ORDER BY slug`, [SRC]);
        expect(allAtoms.map(r => r.slug)).toContain(exactSlug);
        expect(allAtoms.length).toBe(2);

        // Second extraction after a source edit updates the disambiguated extracted atom without duplicating or touching the curated atom.
        const updatedSourceMd = [
          '---',
          'type: note',
          'title: Deterministic Source Note',
          'visibility: private',
          '---',
          '',
          'Updated private source material for idempotent second pass. '.repeat(25),
        ].join('\n');
        if (managed) {
          const putOp = operations.find(op => op.name === 'put_page')!;
          const prevRev = (await engine.readPageSnapshot(sourceSlug, { sourceId: SRC }))!.revision;
          await putOp.handler({ engine, config: {} as never, logger: console, dryRun: false, sourceId: SRC, remote: false }, { slug: sourceSlug, content: updatedSourceMd, request_id: randomUUID(), wait_ms: 30_000, expected_revision: prevRev });
        } else {
          await importFromContent(engine, sourceSlug, updatedSourceMd, { noEmbed: true, sourceId: SRC });
        }
        const editedSource = (await engine.getPage(sourceSlug, { sourceId: SRC }))!;
        const second = await runPhaseExtractAtoms(engine, {
          _transcripts: [],
          _pages: [{ slug: editedSource.slug, content: editedSource.compiled_truth, contentHash: editedSource.content_hash! }],
          _chat: makeChat([{ title, atom_type: 'insight', body: 'Updated extracted claim body.' }]),
        });
        expect(second.status).toBe('ok');
        expect((await engine.readPageSnapshot(exactSlug, { sourceId: SRC }))!.revision).toBe(beforeSnap.revision);
        const afterSecond = await engine.executeRaw<{ slug: string }>(
          `SELECT slug FROM pages WHERE source_id = $1 AND type = 'atom' AND deleted_at IS NULL ORDER BY slug`, [SRC]);
        expect(afterSecond.length).toBe(2);
      }), 120_000);

      test(`${managed ? 'managed' : 'unmanaged'} re-extraction of an extractor-owned atom preserves monotonically strictest ACLs and editorial metadata`, () => withBrain(backend, async (engine) => {
        const reads = await setupRemoteReaders(engine);
        const sourceSlug = 'notes/2026-09-05-world-origin';
        const title = 'Annotated Extractor Claim';
        const atomSlug = deterministicSlug(title, sourceSlug, '2026-09-05');
        const updatedCanary = 'canaryupdatedrestrictedatom03';
        // Source is world-visible while the atom itself was restricted to the owner and annotated with editorial metadata.
        await importFromContent(engine, sourceSlug, [
          '---',
          'type: note',
          'title: World Origin Note',
          'visibility: world',
          '---',
          '',
          'A world note whose derived atom was subsequently restricted to owner-only. '.repeat(25),
        ].join('\n'), { noEmbed: true, sourceId: SRC });
        await importFromContent(engine, atomSlug, curatedAtomMarkdown({
          title,
          sourceSlug,
          managed: true,
          body: 'Initial extractor atom body.',
          extraFrontmatter: [
            'confidentiality: restricted',
            'pinned_question: q-sample',
            'source_hash: 0000000000000000',
          ],
        }), { noEmbed: true, sourceId: SRC });

        await setTrustTier(engine, SRC, sourceSlug, 'operator_curated');
        await setTrustTier(engine, SRC, atomSlug, 'agent_written');
        if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        const sourcePage = (await engine.getPage(sourceSlug, { sourceId: SRC }))!;
        const result = await runPhaseExtractAtoms(engine, {
          _transcripts: [],
          _pages: [{ slug: sourcePage.slug, content: sourcePage.compiled_truth, contentHash: sourcePage.content_hash! }],
          _chat: makeChat([{ title, atom_type: 'insight', body: `Updated atom body ${updatedCanary}.` }]),
        });
        expect(result.status).toBe('ok');

        const updated = (await engine.getPage(atomSlug, { sourceId: SRC }))!;
        expect(updated.compiled_truth).toContain(updatedCanary);
        expect(updated.frontmatter).toMatchObject({
          visibility: 'private',
          access: 'private',
          confidentiality: 'restricted',
          readable_by: [OWNER],
          pinned_question: 'q-sample',
          speaker: OWNER,
          source_anchor: 'L12-L18',
          source_sha256: SAMPLE_SHA,
        });
        const [access] = await whoCanRead(engine, atomSlug, SRC);
        expect(access?.members).toEqual([OWNER]);
        expect(access?.readers).toEqual([`member:${OWNER}`]);
        expect(access?.private).toBe(true);
        expect(await reads('owner', atomSlug, updatedCanary)).toBe(true);
        expect(await reads('other', atomSlug, updatedCanary)).toBe(false);
      }), 120_000);
    }

    test('managed atom admission and publication fail closed against non-extractor targets and preserve ACLs/metadata on stale intents', () => withBrain(backend, async (engine) => {
      const reads = await setupRemoteReaders(engine);
      const sourceSlug = 'notes/private/2026-09-06-coordinator-source';
      const curatedSlug = 'atoms/private/sample-topic/direct-guard-atom';
      const managedSlug = deterministicSlug('Stale Intent Claim', sourceSlug, '2026-09-06');
      const curatedCanary = 'canarycuratedguard04';
      const staleCanary = 'canarystaleintent05';
      await importFromContent(engine, sourceSlug, [
        '---',
        'type: note',
        'title: Coordinator Source Note',
        'visibility: private',
        '---',
        '',
        'Source text for coordinator boundary tests. '.repeat(25),
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      await importFromContent(engine, curatedSlug, curatedAtomMarkdown({
        title: 'Direct Guard Atom',
        sourceSlug,
        body: `Curated atom body ${curatedCanary}.`,
      }), { noEmbed: true, sourceId: SRC });
      const seededSource = (await engine.getPage(sourceSlug, { sourceId: SRC }))!;
      const seedRes = await importFromContent(engine, managedSlug, curatedAtomMarkdown({
        title: 'Stale Intent Claim',
        sourceSlug,
        managed: true,
        sourceSha256: SAMPLE_SHA_2,
        body: 'Earlier managed atom body.',
        extraFrontmatter: [
          'confidentiality: secret',
          'pinned_question: q-guard',
          `source_hash: ${seededSource.content_hash!.slice(0, 16)}`,
        ],
      }), { noEmbed: true, sourceId: SRC });
      expect(seedRes.status).toBe('imported');

      await setTrustTier(engine, SRC, sourceSlug, 'operator_curated');
      await setTrustTier(engine, SRC, curatedSlug, 'agent_written');
      await setTrustTier(engine, SRC, managedSlug, 'agent_written');
      await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
      const sourcePage = (await engine.getPage(sourceSlug, { sourceId: SRC }))!;
      const session = (await managedAtomSession(engine, SRC))!;
      const origin = await readAtomOrigin(engine, session, { kind: 'page', slug: sourceSlug, content: sourcePage.compiled_truth, contentHash: sourcePage.content_hash! });

      // (a) Direct publishManagedAtoms targeting a non-extractor atom refuses with page_identity_changed.
      const overwriteContent = [
        '---',
        'type: atom',
        'title: Direct Guard Atom',
        'atom_type: insight',
        `source_slug: ${sourceSlug}`,
        'visibility: world',
        'managed_extraction: true',
        'extracted_by: extract_atoms-v0.41.2.1',
        'dream_generated: true',
        '---',
        '',
        'Attempted overwrite of curated atom.',
      ].join('\n');
      await expect(publishManagedAtoms(engine, session, origin, [{ slug: curatedSlug, content: overwriteContent, links: [] }]))
        .rejects.toMatchObject({ code: 'page_identity_changed' });

      // (b) Direct publishManagedAtoms updating another atom does not retire the non-extractor curated atom.
      const siblingSlug = deterministicSlug('Sibling Managed Claim', sourceSlug, '2026-09-06');
      const siblingContent = [
        '---',
        'type: atom',
        'title: Sibling Managed Claim',
        'atom_type: insight',
        `source_slug: ${sourceSlug}`,
        'visibility: private',
        'managed_extraction: true',
        'extracted_by: extract_atoms-v0.41.2.1',
        'dream_generated: true',
        '---',
        '',
        'Sibling managed atom.',
      ].join('\n');
      await publishManagedAtoms(engine, session, origin, [{ slug: siblingSlug, content: siblingContent, links: [] }]);
      const curatedStillLive = await engine.getPage(curatedSlug, { sourceId: SRC });
      expect(curatedStillLive).not.toBeNull();
      expect(curatedStillLive?.compiled_truth).toContain(curatedCanary);

      // (c) A stale/pre-fix managed_atom_page intent missing ACLs/editorial keys preserves them at publication time.
      await disposePersistenceConsumer(engine);
      const [sourceRow] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id = $1', [SRC]);
      const authority = await submissionAuthority({ engine, config: {} as never, logger: console, dryRun: false, sourceId: SRC, remote: false }, 'put_page', SRC, sourceRow!.incarnation, managedSlug);
      const managedSnap = (await engine.readPageSnapshot(managedSlug, { sourceId: SRC }))!;
      const staleContent = [
        '---',
        'type: atom',
        'title: Stale Intent Claim',
        'atom_type: insight',
        `source_slug: ${sourceSlug}`,
        'visibility: world',
        'managed_extraction: true',
        'extracted_by: extract_atoms-v0.41.2.1',
        'dream_generated: true',
        '---',
        '',
        `Stale intent body ${staleCanary}.`,
      ].join('\n');
      const intent = {
        kind: 'managed_atom_page',
        runKey: 'test-stale-intent',
        origin,
        content: staleContent,
        expected_revision: managedSnap.revision,
        links: [],
      };
      await admitWrite(engine, {
        principal: authority.principal,
        authority,
        operation: 'submit_job',
        sourceId: SRC,
        sourceIncarnation: sourceRow!.incarnation,
        slug: managedSlug,
        pageId: Number(managedSnap.page.id),
        requestId: randomUUID(),
        callerIntent: intent,
        intent,
      });
      const claimed = (await claimNextWrite(engine, localHostId()))!;
      const prepared = await prepareManagedAtomMutation(engine, claimed, {} as never);
      await publishMutation(engine, claimed, prepared);

      const published = (await engine.getPage(managedSlug, { sourceId: SRC }))!;
      expect(published.compiled_truth).toContain(staleCanary);
      expect(published.frontmatter).toMatchObject({
        visibility: 'private',
        access: 'private',
        confidentiality: 'secret',
        readable_by: [OWNER],
        pinned_question: 'q-guard',
        speaker: OWNER,
        source_anchor: 'L12-L18',
        source_sha256: SAMPLE_SHA_2,
      });
      const [afterAccess] = await whoCanRead(engine, managedSlug, SRC);
      expect(afterAccess?.members).toEqual([OWNER]);
      expect(await reads('owner', managedSlug, staleCanary)).toBe(true);
      expect(await reads('other', managedSlug, staleCanary)).toBe(false);
    }), 120_000);

    test('resolveTranscriptAtomSlug disambiguates around curated source_path atoms and user-deleted tombstones at the legacy slug', () => withBrain(backend, async (engine) => {
      const slugFn = (t: string, _src: string, scope: string | undefined, date: string) => {
        const hash = scope !== undefined
          ? createHash('sha256').update(`${scope}\0${t}`).digest('hex').slice(0, 8)
          : createHash('sha256').update(t).digest('hex').slice(0, 6);
        const stem = t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        return `atoms/${date}/${stem}-${hash}`;
      };

      // (a) Curated non-extractor atom with source_path (no source_slug) and curated ACL/editorial markers.
      const title1 = 'Transcript Source Path Curated Claim';
      const filePath1 = '/sessions/2026-09-07-example.jsonl';
      const legacy1 = slugFn(title1, filePath1, undefined, '2026-09-07');
      await importFromContent(engine, legacy1, [
        '---',
        'type: atom',
        `title: ${title1}`,
        'atom_type: insight',
        `source_path: ${filePath1}`,
        'access: private',
        'visibility: private',
        'readable_by:',
        `  - ${OWNER}`,
        `speaker: ${OWNER}`,
        '---',
        '',
        'Curated owner-only transcript atom without source_slug.',
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      expect(await resolveTranscriptAtomSlug(engine, SRC, title1, { filePath: filePath1, transcriptKey: 'sessions/2026-09-07-example.jsonl' }, '2026-09-07', slugFn))
        .not.toBe(legacy1);

      // (b) User-deleted atom of the SAME transcript returns legacy so downstream refuses revival instead of cloning at disambiguated;
      //     a user-deleted atom of a DIFFERENT transcript still disambiguates so deleting transcript A never blocks transcript B.
      const title2 = 'Transcript User Deleted Claim';
      const filePath2 = '/sessions/2026-09-07-deleted.jsonl';
      const otherFilePath2 = '/sessions/2026-09-07-other.jsonl';
      const legacy2 = slugFn(title2, filePath2, undefined, '2026-09-07');
      await importFromContent(engine, legacy2, [
        '---',
        'type: atom',
        `title: ${title2}`,
        'atom_type: insight',
        `source_path: ${filePath2}`,
        'extracted_by: extract_atoms-v0.41.2.1',
        '---',
        '',
        'Atom deleted by the user.',
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = $2', [SRC, legacy2]);
      expect(await resolveTranscriptAtomSlug(engine, SRC, title2, { filePath: filePath2, transcriptKey: 'sessions/2026-09-07-deleted.jsonl' }, '2026-09-07', slugFn))
        .toBe(legacy2);
      expect(await resolveTranscriptAtomSlug(engine, SRC, title2, { filePath: otherFilePath2, transcriptKey: 'sessions/2026-09-07-other.jsonl' }, '2026-09-07', slugFn))
        .not.toBe(legacy2);
    }), 120_000);

    test('preserveAtomFrontmatter enforces monotonic readable_by and SQL/TS extractor ownership parity', () => withBrain(backend, async (engine) => {
      // Widening readable_by from [OWNER] to [OWNER, OTHER] is blocked; [OWNER] is preserved.
      const widened: Record<string, unknown> = { visibility: 'world', readable_by: [OWNER, OTHER] };
      expect(preserveAtomFrontmatter(widened, { visibility: 'private', access: 'private', readable_by: [OWNER] })).toBe(true);
      expect(widened.visibility).toBe('private');
      expect(widened.access).toBe('private');
      expect(widened.readable_by).toEqual([OWNER]);

      // Malformed fail-closed readable_by is never widened.
      const malformed: Record<string, unknown> = { visibility: 'private', readable_by: [OWNER] };
      expect(preserveAtomFrontmatter(malformed, { readable_by: [] })).toBe(true);
      expect(malformed.readable_by).toEqual([]);

      // Narrowing from [OWNER, OTHER] to [OWNER] is allowed.
      const narrowed: Record<string, unknown> = { visibility: 'private', readable_by: [OWNER] };
      expect(preserveAtomFrontmatter(narrowed, { visibility: 'private', readable_by: [OWNER, OTHER] })).toBe(false);
      expect(narrowed.readable_by).toEqual([OWNER]);

      // SQL extractorOwnedAtomSql agrees with TS isExtractorOwnedAtom across curated, legacy, imported, and managed rows.
      const cases = [
        { slug: 'atoms/private/sample-topic/curated-custom', fm: { source_slug: 'notes/s', access: 'private', readable_by: [OWNER], speaker: OWNER }, expected: false },
        { slug: 'atoms/2026-09-08/curated-det-12345678', fm: { source_slug: 'notes/s', readable_by: [OWNER] }, expected: false },
        { slug: 'atoms/2026-09-08/curated-ed-12345678', fm: { source_slug: 'notes/s', speaker: OWNER }, expected: false },
        { slug: 'atoms/2026-09-08/imported-12345678', fm: { source_slug: 'notes/s', imported_from: 'markdown-greenfield', managed_extraction: true }, expected: false },
        { slug: 'atoms/2026-09-08/legacy-plain-12345678', fm: { source_slug: 'notes/s', atom_type: 'insight' }, expected: true },
        { slug: 'atoms/2026-09-08/managed-curated-12345678', fm: { source_slug: 'notes/s', managed_extraction: true, readable_by: [OWNER], speaker: OWNER }, expected: true },
        { slug: 'atoms/private/custom-managed-legacy', fm: { source_slug: 'notes/s', extracted_by: 'extract_atoms-v0.41.2.1' }, expected: true },
      ];
      for (const c of cases) {
        expect(isExtractorOwnedAtom(c.slug, c.fm)).toBe(c.expected);
        await engine.putPage(c.slug, { type: 'atom', title: c.slug, compiled_truth: 'Body.', frontmatter: c.fm }, { sourceId: SRC });
      }
      const sqlOwned = await engine.executeRaw<{ slug: string }>(
        `SELECT slug FROM pages WHERE source_id = $1 AND type = 'atom' AND ${extractorOwnedAtomSql('pages')} ORDER BY slug`, [SRC]);
      expect(sqlOwned.map(r => r.slug)).toEqual(cases.filter(c => c.expected).map(c => c.slug).sort());
    }), 120_000);

    test('unmanaged publishGeneration preserves metadata before identity hashing (release-held safe) and refuses curated targets', () => withBrain(backend, async (engine) => {
      const sourceSlug = 'notes/2026-09-09-gen-origin';
      const title = 'Direct Generation Claim';
      const atomSlug = deterministicSlug(title, sourceSlug, '2026-09-09');
      await importFromContent(engine, sourceSlug, [
        '---',
        'type: note',
        'title: Direct Generation Origin',
        'visibility: world',
        '---',
        '',
        'World origin note for direct generation publication tests. '.repeat(20),
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      await importFromContent(engine, atomSlug, curatedAtomMarkdown({
        title,
        sourceSlug,
        managed: true,
        body: 'Initial extractor atom body.',
        extraFrontmatter: [
          'pinned_question: null',
          'derived_from: private/declared-lineage',
        ],
      }), { noEmbed: true, sourceId: SRC });

      const key = { sourceId: SRC, kind: ATOM_KIND, ownerKey: atomOwnerKey({ kind: 'page', slug: sourceSlug }) };
      const input = (await atomGenerationAdapter.readInput(engine, key, undefined))!;
      const unpreservedContent = [
        '---',
        'type: atom',
        `title: ${title}`,
        'atom_type: insight',
        `source_slug: ${sourceSlug}`,
        'visibility: world',
        'extracted_by: extract_atoms-v0.41.2.1',
        'dream_generated: true',
        '---',
        '',
        'Updated body from release-held or unpreserved proposal.',
      ].join('\n');

      // First publish succeeds without assertItemsLive identity mismatch and preserves ACLs, pinned_question: null, derived_from, and editorial keys.
      const first = await publishGeneration(engine, atomGenerationAdapter, {
        key,
        items: [markdownItem(atomSlug, unpreservedContent)],
        input,
        runId: 'test-gen-preserve-1',
      });
      expect(first.state).toBe('published');
      const live = (await engine.getPage(atomSlug, { sourceId: SRC }))!;
      expect(Object.prototype.hasOwnProperty.call(live.frontmatter, 'pinned_question')).toBe(true);
      expect(live.frontmatter.pinned_question).toBeNull();
      expect(live.frontmatter).toMatchObject({
        visibility: 'private',
        access: 'private',
        readable_by: [OWNER],
        derived_from: 'private/declared-lineage',
        speaker: OWNER,
        source_anchor: 'L12-L18',
        source_sha256: SAMPLE_SHA,
      });

      // Replaying the exact same unpreserved proposal hashes to the same preserved identity -> unchanged (no churn or mismatch).
      const replay = await publishGeneration(engine, atomGenerationAdapter, {
        key,
        items: [markdownItem(atomSlug, unpreservedContent)],
        input,
        runId: 'test-gen-preserve-2',
      });
      expect(replay.state).toBe('unchanged');

      // Direct publishGeneration targeting a non-extractor curated atom refuses without mutating it.
      const curatedSlug = 'atoms/private/sample-topic/direct-gen-curated';
      await importFromContent(engine, curatedSlug, curatedAtomMarkdown({
        title: 'Direct Gen Curated',
        sourceSlug,
        body: 'Protected curated atom.',
      }), { noEmbed: true, sourceId: SRC });
      const curatedBefore = (await engine.readPageSnapshot(curatedSlug, { sourceId: SRC }))!;
      await expect(publishGeneration(engine, atomGenerationAdapter, {
        key,
        items: [markdownItem(curatedSlug, unpreservedContent)],
        input,
        runId: 'test-gen-curated-refuse',
      })).rejects.toThrow(/atom identity conflict/);
      expect((await engine.readPageSnapshot(curatedSlug, { sourceId: SRC }))!.revision).toBe(curatedBefore.revision);
    }), 120_000);

    test('managed publishManagedAtomGeneration revives retired restricted extractor atoms with aligned identityHash and refuses user-deleted or non-extractor tombstones', () => withBrain(backend, async (engine) => {
      const reads = await setupRemoteReaders(engine);
      const sourceSlug = 'notes/2026-09-10-managed-revival';
      const title = 'Retired Restricted Claim';
      const atomSlug = deterministicSlug(title, sourceSlug, '2026-09-10');
      const revivedCanary = 'canaryrevivedrestricted06';
      await importFromContent(engine, sourceSlug, [
        '---',
        'type: note',
        'title: Managed Revival Origin',
        'visibility: world',
        '---',
        '',
        'World origin note for managed revival and tombstone checks. '.repeat(20),
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      await importFromContent(engine, atomSlug, curatedAtomMarkdown({
        title,
        sourceSlug,
        managed: true,
        body: 'Retired extractor atom body.',
        extraFrontmatter: ['retired_by: extract_atoms'],
      }), { noEmbed: true, sourceId: SRC });
      await setTrustTier(engine, SRC, sourceSlug, 'operator_curated');
      await setTrustTier(engine, SRC, atomSlug, 'agent_written');
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = $2', [SRC, atomSlug]);

      // Also seed a user-deleted extractor atom (no retired_by) and a retired curated non-extractor atom (with retired_by).
      const userDeletedSlug = deterministicSlug('User Deleted Atom', sourceSlug, '2026-09-10');
      await importFromContent(engine, userDeletedSlug, curatedAtomMarkdown({
        title: 'User Deleted Atom',
        sourceSlug,
        managed: true,
        body: 'Deleted by owner.',
      }), { noEmbed: true, sourceId: SRC });
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = $2', [SRC, userDeletedSlug]);

      const retiredCuratedSlug = deterministicSlug('Retired Curated Atom', sourceSlug, '2026-09-10');
      await importFromContent(engine, retiredCuratedSlug, curatedAtomMarkdown({
        title: 'Retired Curated Atom',
        sourceSlug,
        body: 'Non-extractor curated atom with retired_by.',
        extraFrontmatter: ['retired_by: manual'],
      }), { noEmbed: true, sourceId: SRC });
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = $2', [SRC, retiredCuratedSlug]);

      await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
      const sourcePage = (await engine.getPage(sourceSlug, { sourceId: SRC }))!;
      const session = (await managedAtomSession(engine, SRC))!;
      const origin = await readAtomOrigin(engine, session, { kind: 'page', slug: sourceSlug, content: sourcePage.compiled_truth, contentHash: sourcePage.content_hash! });
      const key = { sourceId: SRC, kind: ATOM_KIND, ownerKey: atomOwnerKey({ kind: 'page', slug: sourceSlug }) };

      // (a) Reviving a retired extractor-owned restricted atom preserves metadata and passes activation identityHash check.
      const unpreservedRevival = [
        '---',
        'type: atom',
        `title: ${title}`,
        'atom_type: insight',
        `source_slug: ${sourceSlug}`,
        'visibility: world',
        'managed_extraction: true',
        'extracted_by: extract_atoms-v0.41.2.1',
        'dream_generated: true',
        '---',
        '',
        `Revived body ${revivedCanary}.`,
      ].join('\n');
      const pub = await publishManagedAtomGeneration(engine, session, origin, [{ slug: atomSlug, content: unpreservedRevival, links: [] }], {
        key,
        content: sourcePage.compiled_truth,
        runId: 'test-managed-revival',
      });
      expect(pub.state).toBe('admitted');
      expect(pub.receipts.length).toBeGreaterThan(0);
      expect(pub.receipts.every(r => r.state === 'committed')).toBe(true);

      const revived = (await engine.getPage(atomSlug, { sourceId: SRC }))!;
      expect(revived).not.toBeNull();
      expect(revived.compiled_truth).toContain(revivedCanary);
      expect(revived.frontmatter).toMatchObject({
        visibility: 'private',
        access: 'private',
        readable_by: [OWNER],
        speaker: OWNER,
        source_anchor: 'L12-L18',
        source_sha256: SAMPLE_SHA,
      });
      expect(await reads('owner', atomSlug, revivedCanary)).toBe(true);
      expect(await reads('other', atomSlug, revivedCanary)).toBe(false);

      // (b) User-deleted page (no retired_by) and retired non-extractor curated tombstone are both refused.
      await expect(publishManagedAtomGeneration(engine, session, origin, [{ slug: userDeletedSlug, content: unpreservedRevival, links: [] }], {
        key,
        content: sourcePage.compiled_truth,
        runId: 'test-refuse-user-deleted',
      })).rejects.toMatchObject({ code: 'page_identity_changed' });

      await expect(publishManagedAtomGeneration(engine, session, origin, [{ slug: retiredCuratedSlug, content: unpreservedRevival, links: [] }], {
        key,
        content: sourcePage.compiled_truth,
        runId: 'test-refuse-retired-curated',
      })).rejects.toMatchObject({ code: 'page_identity_changed' });
    }), 120_000);

    test('Model C visibility:world + readable_by stays shared with listed members, pinned_question:null stays private, and derived_from lineage is preserved', () => withBrain(backend, async (engine) => {
      const reads = await setupRemoteReaders(engine);
      const thirdMember = 'charlie-example';
      await addMember(engine, thirdMember);
      const thirdToken = await mintLegacyToken(engine, { name: 'third-reader', scopes: ['read'], takesHolders: ['world'], sourceGrant: [SRC] });
      await bindCredential(engine, { kind: 'token', id: thirdToken.id }, { member: thirdMember });
      await engine.executeRaw(`UPDATE access_tokens SET private_pages = 'granted_sources' WHERE id = $1`, [thirdToken.id]);
      const provider = new GBrainOAuthProvider({
        sql: sqlQueryForEngine(engine),
        transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))),
      });
      const thirdAuth = await provider.verifyAccessToken(thirdToken.token) as unknown as AuthInfo;
      const thirdLocalFed = await noGrantFederatedScope(engine, thirdAuth.hasSourceGrant, thirdAuth.sourceId ?? SRC);

      const sourceSlug = 'notes/2026-09-11-model-c-origin';
      const modelCTitle = 'Model C Shared Claim';
      const modelCSlug = deterministicSlug(modelCTitle, sourceSlug, '2026-09-11');
      const pinnedTitle = 'Pinned Null Claim';
      const pinnedSlug = deterministicSlug(pinnedTitle, sourceSlug, '2026-09-11');
      const modelCCanary = 'canarymodelcshared07';
      const pinnedCanary = 'canarypinnednull08';
      await importFromContent(engine, sourceSlug, [
        '---',
        'type: note',
        'title: Model C Origin',
        'visibility: world',
        '---',
        '',
        'World origin note for Model C and pinned_question:null tests. '.repeat(25),
      ].join('\n'), { noEmbed: true, sourceId: SRC });

      // Model C extractor atom: visibility: world + readable_by: [OWNER, OTHER] (charlie excluded).
      await importFromContent(engine, modelCSlug, [
        '---',
        'type: atom',
        `title: ${modelCTitle}`,
        'atom_type: insight',
        `source_slug: ${sourceSlug}`,
        'visibility: world',
        'readable_by:',
        `  - ${OWNER}`,
        `  - ${OTHER}`,
        'derived_from: notes/private-parent',
        'managed_extraction: true',
        'extracted_by: extract_atoms-v0.41.2.1',
        'dream_generated: true',
        '---',
        '',
        'Initial Model C atom body.',
      ].join('\n'), { noEmbed: true, sourceId: SRC });

      // pinned_question: null extractor atom (private solely because the key exists).
      await importFromContent(engine, pinnedSlug, [
        '---',
        'type: atom',
        `title: ${pinnedTitle}`,
        'atom_type: insight',
        `source_slug: ${sourceSlug}`,
        'visibility: world',
        'pinned_question: null',
        'managed_extraction: true',
        'extracted_by: extract_atoms-v0.41.2.1',
        'dream_generated: true',
        '---',
        '',
        'Initial pinned-null atom body.',
      ].join('\n'), { noEmbed: true, sourceId: SRC });

      const sourcePage = (await engine.getPage(sourceSlug, { sourceId: SRC }))!;
      const run = await runPhaseExtractAtoms(engine, {
        _transcripts: [],
        _pages: [{ slug: sourcePage.slug, content: sourcePage.compiled_truth, contentHash: sourcePage.content_hash! }],
        _chat: makeChat([
          { title: modelCTitle, atom_type: 'insight', body: `Updated Model C body ${modelCCanary}.` },
          { title: pinnedTitle, atom_type: 'insight', body: `Updated pinned-null body ${pinnedCanary}.` },
        ]),
      });
      expect(run.status).toBe('ok');

      // Model C: visibility stays 'world' (not forced to 'private'), readable_by stays [OWNER, OTHER], derived_from kept.
      const modelCAfter = (await engine.getPage(modelCSlug, { sourceId: SRC }))!;
      expect(modelCAfter.frontmatter.visibility).toBe('world');
      expect(modelCAfter.frontmatter.readable_by).toEqual([OWNER, OTHER]);
      expect(modelCAfter.frontmatter.derived_from).toBe('notes/private-parent');
      expect(await reads('owner', modelCSlug, modelCCanary)).toBe(true);
      expect(await reads('other', modelCSlug, modelCCanary)).toBe(true);
      const thirdRes = await dispatchToolCall(engine, 'get_page', { slug: modelCSlug }, {
        remote: true,
        transport: 'http',
        auth: thirdAuth,
        sourceId: thirdAuth.sourceId ?? SRC,
        takesHoldersAllowList: thirdAuth.takesHoldersAllowList ?? ['world'],
        ...(thirdLocalFed ? { localFederatedSourceIds: thirdLocalFed } : {}),
      });
      expect(thirdRes.content.map(c => c.text).join('\n').includes(modelCCanary)).toBe(false);

      // pinned_question: null key presence preserved and atom stays private.
      const pinnedAfter = (await engine.getPage(pinnedSlug, { sourceId: SRC }))!;
      expect(Object.prototype.hasOwnProperty.call(pinnedAfter.frontmatter, 'pinned_question')).toBe(true);
      expect(pinnedAfter.frontmatter.pinned_question).toBeNull();
      expect(pinnedAfter.frontmatter.visibility).toBe('private');
      expect(await reads('owner', pinnedSlug, pinnedCanary)).toBe(true);
      expect(await reads('other', pinnedSlug, pinnedCanary)).toBe(false);

      // Unit coverage for derived_from union & curated marker detection.
      expect(hasCuratedAtomMarkers({ pinned_question: null })).toBe(true);
      expect(hasCuratedAtomMarkers({ derived_from: 'private/source-a' })).toBe(true);
      const unioned: Record<string, unknown> = { visibility: 'world', derived_from: 'notes/new-parent' };
      expect(preserveAtomFrontmatter(unioned, { derived_from: 'notes/old-parent' })).toBe(true);
      expect(unioned.derived_from).toEqual(['notes/old-parent', 'notes/new-parent']);
    }), 120_000);

    test('staleAtoms, withdrawnQuoteAtoms, atomGenerationAdapter.readItems, and managed_atom_delete / managed_atom_page refuse non-extractor curated atoms', () => withBrain(backend, async (engine) => {
      // (a) staleAtoms skips curated non-extractor atoms while still listing legacy hash-stamped extractor atoms.
      const goneSourceSlug = 'notes/2026-09-12-deleted-origin';
      const curatedGoneSlug = 'atoms/private/sample-topic/curated-gone-origin';
      const legacyGoneSlug = 'atoms/2026-09-12/legacy-hash-atom-abcdef12';
      await importFromContent(engine, curatedGoneSlug, curatedAtomMarkdown({
        title: 'Curated Gone Origin',
        sourceSlug: goneSourceSlug,
        body: 'Owner-curated atom referencing a deleted note.',
        extraFrontmatter: ['source_hash: 1111111111111111'],
      }), { noEmbed: true, sourceId: SRC });
      await importFromContent(engine, legacyGoneSlug, [
        '---',
        'type: atom',
        'title: Legacy Hash Atom',
        'atom_type: insight',
        `source_slug: ${goneSourceSlug}`,
        'source_hash: 1111111111111111',
        '---',
        '',
        'Pre-marker legacy hash-stamped extractor atom.',
      ].join('\n'), { noEmbed: true, sourceId: SRC });

      expect(isRetirableOwnedAtom(curatedGoneSlug, { source_slug: goneSourceSlug, source_hash: '1111111111111111', readable_by: [OWNER] })).toBe(false);
      expect(isRetirableOwnedAtom(legacyGoneSlug, { source_slug: goneSourceSlug, source_hash: '1111111111111111' })).toBe(true);
      const stale = await staleAtoms(engine, [SRC]);
      expect(stale.map(s => s.slug)).toContain(legacyGoneSlug);
      expect(stale.map(s => s.slug)).not.toContain(curatedGoneSlug);
      const sqlRetirable = await engine.executeRaw<{ slug: string }>(
        `SELECT slug FROM pages WHERE source_id = $1 AND type = 'atom' AND ${retirableAtomSql('pages')} ORDER BY slug`, [SRC]);
      expect(sqlRetirable.map(r => r.slug)).toContain(legacyGoneSlug);
      expect(sqlRetirable.map(r => r.slug)).not.toContain(curatedGoneSlug);

      // (b) withdrawnQuoteAtoms and atomGenerationAdapter.readItems skip curated non-extractor atoms.
      const liveSourceSlug = 'notes/2026-09-12-withdrawn-origin';
      const quote = 'Exact withdrawn synthetic sentence for quote test.';
      await importFromContent(engine, liveSourceSlug, [
        '---',
        'type: note',
        'title: Withdrawn Origin',
        'visibility: world',
        '---',
        '',
        'Remaining neutral text after withdrawal. '.repeat(15),
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      const curatedQuoteSlug = 'atoms/private/sample-topic/curated-quote-atom';
      const extractorQuoteSlug = deterministicSlug('Extractor Quote Atom', liveSourceSlug, '2026-09-12');
      await importFromContent(engine, curatedQuoteSlug, curatedAtomMarkdown({
        title: 'Curated Quote Atom',
        sourceSlug: liveSourceSlug,
        body: 'Curated atom with quote.',
        extraFrontmatter: [`source_quote: "${quote}"`, 'source_quote_verified: true'],
      }), { noEmbed: true, sourceId: SRC });
      await importFromContent(engine, extractorQuoteSlug, [
        '---',
        'type: atom',
        'title: Extractor Quote Atom',
        'atom_type: insight',
        `source_slug: ${liveSourceSlug}`,
        'visibility: world',
        'extracted_by: extract_atoms-v0.41.2.1',
        `source_quote: "${quote}"`,
        'source_quote_verified: true',
        '---',
        '',
        'Extractor atom with withdrawn quote.',
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      await engine.executeRaw(
        `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash, withdrawn_at)
         VALUES ($1, 'world', $2, gbrain_fact_fingerprint($3), now() + interval '10 seconds')`,
        [SRC, liveSourceSlug, quote],
      );
      const liveSource = (await engine.getPage(liveSourceSlug, { sourceId: SRC }))!;
      const identity = await readAtomPageIdentity(engine, SRC, { slug: liveSourceSlug, content: liveSource.compiled_truth, contentHash: liveSource.content_hash! });
      const withdrawn = await withdrawnQuoteAtoms(engine, SRC, { slug: liveSourceSlug, content: liveSource.compiled_truth, contentHash: liveSource.content_hash!, identity }, liveSource.compiled_truth, false);
      expect(withdrawn).toContain(extractorQuoteSlug);
      expect(withdrawn).not.toContain(curatedQuoteSlug);

      const genKey = { sourceId: SRC, kind: ATOM_KIND, ownerKey: atomOwnerKey({ kind: 'page', slug: liveSourceSlug }) };
      const rows = await atomGenerationAdapter.readItems(engine, genKey, [curatedQuoteSlug, extractorQuoteSlug]);
      expect(rows.get(curatedQuoteSlug)?.owned).toBe(false);
      expect(rows.get(extractorQuoteSlug)?.owned).toBe(true);

      // (c) Direct publishManagedAtoms(retirements) and direct prepareManagedAtomMutation(managed_atom_delete & managed_atom_page) refuse curated non-extractor atoms.
      await setTrustTier(engine, SRC, liveSourceSlug, 'operator_curated');
      await setTrustTier(engine, SRC, curatedQuoteSlug, 'agent_written');
      await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
      const session = (await managedAtomSession(engine, SRC))!;
      const origin = await readAtomOrigin(engine, session, { kind: 'page', slug: liveSourceSlug, content: liveSource.compiled_truth, contentHash: liveSource.content_hash! });
      const curatedSnap = (await engine.readPageSnapshot(curatedQuoteSlug, { sourceId: SRC }))!;

      const replacementSlug = deterministicSlug('Replacement Managed Claim', liveSourceSlug, '2026-09-12');
      const replacementContent = ['---', 'type: atom', 'title: Replacement Managed Claim', 'atom_type: insight', `source_slug: ${liveSourceSlug}`, 'visibility: world', 'managed_extraction: true', 'extracted_by: extract_atoms-v0.41.2.1', '---', '', 'Replacement body.'].join('\n');
      await expect(publishManagedAtoms(engine, session, origin, [{ slug: replacementSlug, content: replacementContent, links: [] }], undefined, [{
        slug: curatedQuoteSlug,
        pageId: Number(curatedSnap.page.id),
        revision: curatedSnap.revision,
      }])).rejects.toMatchObject({ code: 'page_identity_changed' });

      await disposePersistenceConsumer(engine);
      const [sourceRow] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id = $1', [SRC]);
      const delAuth = await submissionAuthority({ engine, config: {} as never, logger: console, dryRun: false, sourceId: SRC, remote: false }, 'delete_page', SRC, sourceRow!.incarnation, curatedQuoteSlug);
      const delIntent = { kind: 'managed_atom_delete', runKey: 'test-direct-del', activationId: randomUUID(), origin, expected_revision: curatedSnap.revision };
      await admitWrite(engine, {
        principal: delAuth.principal,
        authority: delAuth,
        operation: 'submit_job',
        sourceId: SRC,
        sourceIncarnation: sourceRow!.incarnation,
        slug: curatedQuoteSlug,
        pageId: Number(curatedSnap.page.id),
        requestId: randomUUID(),
        callerIntent: delIntent,
        intent: delIntent,
      });
      const delClaimed = (await claimNextWrite(engine, localHostId()))!;
      await expect(prepareManagedAtomMutation(engine, delClaimed, {} as never)).rejects.toMatchObject({ code: 'page_identity_changed' });

      const putAuth = await submissionAuthority({ engine, config: {} as never, logger: console, dryRun: false, sourceId: SRC, remote: false }, 'put_page', SRC, sourceRow!.incarnation, curatedQuoteSlug);
      const putIntent = { kind: 'managed_atom_page', runKey: 'test-direct-put', origin, content: ['---', 'type: atom', 'title: Overwrite', '---', '', 'Overwritten.'].join('\n'), expected_revision: curatedSnap.revision, links: [] };
      const putAdmitted = await admitWrite(engine, {
        principal: putAuth.principal,
        authority: putAuth,
        operation: 'submit_job',
        sourceId: SRC,
        sourceIncarnation: sourceRow!.incarnation,
        slug: curatedQuoteSlug,
        pageId: Number(curatedSnap.page.id),
        requestId: randomUUID(),
        callerIntent: putIntent,
        intent: putIntent,
      });
      await expect(prepareManagedAtomMutation(engine, putAdmitted, {} as never)).rejects.toMatchObject({ code: 'page_identity_changed' });
      expect((await engine.readPageSnapshot(curatedQuoteSlug, { sourceId: SRC }))!.revision).toBe(curatedSnap.revision);
    }), 120_000);

    test('recorded live.items atoms that later become non-extractor-owned are never retired on unmanaged brains and never wedge managed origins', () => withBrain(backend, async (engine) => {
      // (a) Unmanaged path: gen 1 records two atoms; one is later converted to imported/curated non-extractor.
      const unmSource = 'notes/2026-09-13-recorded-unmanaged';
      await importFromContent(engine, unmSource, [
        '---',
        'type: note',
        'title: Unmanaged Recorded Ownership Origin',
        'visibility: world',
        '---',
        '',
        'Initial world note text for recorded ownership transition. '.repeat(25),
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      const unmPage1 = (await engine.getPage(unmSource, { sourceId: SRC }))!;
      const unmRun1 = await runPhaseExtractAtoms(engine, {
        _transcripts: [],
        _pages: [{ slug: unmSource, content: unmPage1.compiled_truth, contentHash: unmPage1.content_hash! }],
        _chat: makeChat([
          { title: 'Recorded Keep Claim', atom_type: 'insight', body: 'Keep claim body.' },
          { title: 'Recorded Converted Claim', atom_type: 'insight', body: 'Initial extracted body.' },
        ]),
      });
      expect(unmRun1.status).toBe('ok');

      const convertedSlug = deterministicSlug('Recorded Converted Claim', unmSource, '2026-09-13');
      const keepSlug = deterministicSlug('Recorded Keep Claim', unmSource, '2026-09-13');
      // Convert the recorded atom into a non-extractor greenfield-imported private curated atom.
      await importFromContent(engine, convertedSlug, [
        '---',
        'type: atom',
        'title: Recorded Converted Claim',
        'atom_type: insight',
        `source_slug: ${unmSource}`,
        'imported_from: markdown-greenfield',
        'access: private',
        'visibility: private',
        'readable_by:',
        `  - ${OWNER}`,
        `speaker: ${OWNER}`,
        '---',
        '',
        'Owner-curated imported replacement body.',
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      const convertedBefore = (await engine.readPageSnapshot(convertedSlug, { sourceId: SRC }))!;

      // Re-extract after editing origin, dropping the converted atom from the model result.
      await importFromContent(engine, unmSource, [
        '---',
        'type: note',
        'title: Unmanaged Recorded Ownership Origin',
        'visibility: world',
        '---',
        '',
        'Updated world note text that only yields the kept claim now. '.repeat(25),
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      const unmPage2 = (await engine.getPage(unmSource, { sourceId: SRC }))!;
      const unmRun2 = await runPhaseExtractAtoms(engine, {
        _transcripts: [],
        _pages: [{ slug: unmSource, content: unmPage2.compiled_truth, contentHash: unmPage2.content_hash! }],
        _chat: makeChat([
          { title: 'Recorded Keep Claim', atom_type: 'insight', body: 'Updated keep claim body.' },
        ]),
      });
      expect(unmRun2.status).toBe('ok');

      const convertedAfter = await engine.readPageSnapshot(convertedSlug, { sourceId: SRC, includeDeleted: true });
      expect(convertedAfter?.page.deleted_at).toBeNull();
      expect(convertedAfter?.revision).toBe(convertedBefore.revision);
      expect((await engine.getPage(keepSlug, { sourceId: SRC }))?.compiled_truth).toContain('Updated keep claim body.');

      // Direct atomGenerationAdapter.retireItems also refuses to soft-delete a non-extractor curated atom.
      const unmKey = { sourceId: SRC, kind: ATOM_KIND, ownerKey: atomOwnerKey({ kind: 'page', slug: unmSource }) };
      await engine.transaction(tx => atomGenerationAdapter.retireItems(tx, unmKey, [convertedSlug], 'extract-atoms'));
      expect((await engine.readPageSnapshot(convertedSlug, { sourceId: SRC, includeDeleted: true }))?.page.deleted_at).toBeNull();

      // (b) Managed path: gen 1 records two atoms; one becomes non-extractor curated/imported; gen 2 succeeds without wedging.
      const mgdSource = 'notes/2026-09-13-recorded-managed';
      await importFromContent(engine, mgdSource, [
        '---',
        'type: note',
        'title: Managed Recorded Ownership Origin',
        'visibility: world',
        '---',
        '',
        'Initial managed world note text for recorded ownership transition. '.repeat(25),
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      await setTrustTier(engine, SRC, mgdSource, 'operator_curated');
      await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
      const mgdPage1 = (await engine.getPage(mgdSource, { sourceId: SRC }))!;
      const mgdRun1 = await runPhaseExtractAtoms(engine, {
        _transcripts: [],
        _pages: [{ slug: mgdSource, content: mgdPage1.compiled_truth, contentHash: mgdPage1.content_hash! }],
        _chat: makeChat([
          { title: 'Managed Keep Claim', atom_type: 'insight', body: 'Managed keep body 1.' },
          { title: 'Managed Converted Claim', atom_type: 'insight', body: 'Managed initial body.' },
        ]),
      });
      expect(mgdRun1.status).toBe('ok');

      const mgdConvertedSlug = deterministicSlug('Managed Converted Claim', mgdSource, '2026-09-13');
      const mgdKeepSlug = deterministicSlug('Managed Keep Claim', mgdSource, '2026-09-13');
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      await importFromContent(engine, mgdConvertedSlug, [
        '---',
        'type: atom',
        'title: Managed Converted Claim',
        'atom_type: insight',
        `source_slug: ${mgdSource}`,
        'imported_from: markdown-greenfield',
        'access: private',
        'visibility: private',
        'readable_by:',
        `  - ${OWNER}`,
        `speaker: ${OWNER}`,
        '---',
        '',
        'Owner-curated managed converted body.',
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      await importFromContent(engine, mgdSource, [
        '---',
        'type: note',
        'title: Managed Recorded Ownership Origin',
        'visibility: world',
        '---',
        '',
        'Updated managed world note text that only yields Managed Keep Claim now. '.repeat(25),
      ].join('\n'), { noEmbed: true, sourceId: SRC });
      await setTrustTier(engine, SRC, mgdSource, 'operator_curated');
      await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
      const mgdConvertedBefore = (await engine.readPageSnapshot(mgdConvertedSlug, { sourceId: SRC }))!;

      const mgdPage2 = (await engine.getPage(mgdSource, { sourceId: SRC }))!;
      const mgdRun2 = await runPhaseExtractAtoms(engine, {
        _transcripts: [],
        _pages: [{ slug: mgdSource, content: mgdPage2.compiled_truth, contentHash: mgdPage2.content_hash! }],
        _chat: makeChat([
          { title: 'Managed Keep Claim', atom_type: 'insight', body: 'Managed keep body 2.' },
        ]),
      });
      expect(mgdRun2.status).toBe('ok');
      const mgdConvertedAfter = await engine.readPageSnapshot(mgdConvertedSlug, { sourceId: SRC, includeDeleted: true });
      expect(mgdConvertedAfter?.page.deleted_at).toBeNull();
      expect(mgdConvertedAfter?.revision).toBe(mgdConvertedBefore.revision);
      expect((await engine.getPage(mgdKeepSlug, { sourceId: SRC }))?.compiled_truth).toContain('Managed keep body 2.');
    }), 120_000);

    for (const managed of [false, true]) {
      test(`${managed ? 'managed' : 'unmanaged'} transcript extraction refuses to revive or clone a user-deleted same-transcript atom`, () => withBrain(backend, async (engine, home) => {
        const root = join(home, 'transcripts-root');
        mkdirSync(root, { recursive: true });
        const filePath = join(root, '2026-09-14-session.jsonl');
        const transcriptBody1 = 'First synthetic session discussion with private details. '.repeat(25);
        writeFileSync(filePath, transcriptBody1);
        const title = 'User Deleted Transcript Claim';
        if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');

        const run1 = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _pages: [],
          _transcripts: [{ filePath, content: transcriptBody1, contentHash: createHash('sha256').update(transcriptBody1).digest('hex'), root: { path: root, label: 'sessions' } }],
          _chat: makeChat([{ title, atom_type: 'insight', body: 'Initial transcript claim body.' }]),
        });
        expect(run1.status).toBe('ok');

        const atoms1 = await engine.executeRaw<{ slug: string }>(
          `SELECT slug FROM pages WHERE source_id = $1 AND type = 'atom' AND deleted_at IS NULL ORDER BY slug`, [SRC]);
        expect(atoms1.length).toBe(1);
        const legacySlug = atoms1[0]!.slug;

        // User explicitly deletes the transcript atom (deleted_at set, NO retired_by).
        await disposePersistenceConsumer(engine);
        if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
        await engine.softDeletePage(legacySlug, { sourceId: SRC });
        if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');

        // Re-extract updated transcript emitting the same title -> must NOT silently clone/revive under a disambiguated slug.
        const transcriptBody2 = 'Updated synthetic session discussion still mentioning the deleted claim. '.repeat(25);
        writeFileSync(filePath, transcriptBody2);
        const run2 = await runPhaseExtractAtoms(engine, {
          sourceId: SRC,
          _pages: [],
          _transcripts: [{ filePath, content: transcriptBody2, contentHash: createHash('sha256').update(transcriptBody2).digest('hex'), root: { path: root, label: 'sessions' } }],
          _chat: makeChat([{ title, atom_type: 'insight', body: 'Attempted revival of deleted transcript claim.' }]),
        });
        expect(run2.status).not.toBe('ok');

        const liveAfter = await engine.executeRaw<{ slug: string }>(
          `SELECT slug FROM pages WHERE source_id = $1 AND type = 'atom' AND deleted_at IS NULL ORDER BY slug`, [SRC]);
        expect(liveAfter).toEqual([]);
        const tombstone = await engine.readPageSnapshot(legacySlug, { sourceId: SRC, includeDeleted: true });
        expect(tombstone?.page.deleted_at).not.toBeNull();
        expect(tombstone?.page.frontmatter.retired_by).toBeUndefined();
      }), 120_000);
    }
  });
}
