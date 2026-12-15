import { describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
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
import { managedAtomSession, publishManagedAtoms, readAtomOrigin } from '../src/core/persistence/atom-maintenance.ts';
import { extractorOwnedAtomSql, isExtractorOwnedAtom, preserveAtomFrontmatter } from '../src/core/persistence/atom-preservation.ts';
import { claimNextWrite, admitWrite } from '../src/core/persistence/journal.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { prepareManagedAtomMutation } from '../src/core/persistence/atom-maintenance.ts';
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

    test('resolveTranscriptAtomSlug disambiguates around a non-extractor curated atom at the legacy slug', () => withBrain(backend, async (engine) => {
      const title = 'Transcript Private Claim';
      const filePath = '/sessions/2026-09-07-example.jsonl';
      const legacyHash = createHash('sha256').update(title).digest('hex').slice(0, 6);
      const legacySlug = `atoms/2026-09-07/transcript-private-claim-${legacyHash}`;
      await importFromContent(engine, legacySlug, curatedAtomMarkdown({
        title,
        sourceSlug: 'notes/private/unrelated-source',
        body: 'Curated owner-only atom occupying legacy transcript slug.',
      }), { noEmbed: true, sourceId: SRC });

      const resolved = await resolveTranscriptAtomSlug(
        engine,
        SRC,
        title,
        { filePath, transcriptKey: 'sessions/2026-09-07-example.jsonl' },
        '2026-09-07',
        (t, _src, scope, date) => {
          const hash = scope !== undefined
            ? createHash('sha256').update(`${scope}\0${t}`).digest('hex').slice(0, 8)
            : createHash('sha256').update(t).digest('hex').slice(0, 6);
          const stem = t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
          return `atoms/${date}/${stem}-${hash}`;
        },
      );
      expect(resolved).not.toBe(legacySlug);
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
  });
}
