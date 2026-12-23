/**
 * Page purge must not destroy surviving facts owned by other live pages:
 *
 * 1. Explicit `delete_page --purge` must not write a `fact_purges` tombstone (or mirror
 *    entry) for a claim that still has a live, non-rederive-marked copy outside the purged
 *    page for the covered subject — otherwise `dropPurgedFenceRows` strips the surviving
 *    fact on read, drops it from the other page's file on the next edit, and blocks
 *    `remember` with `purged_content`. Unique claims on the purged page and purely derived
 *    facts scrubbed from other pages remain tombstoned.
 * 2. Managed 72-hour retention purge (`purgeDeletedPagesCoordinated`) must keep ontology
 *    observations (`dimension IS NOT NULL AND row_num IS NULL`) about another live entity
 *    whose `source_markdown_slug` merely names the expired note, matching unmanaged
 *    `expireFactsOfGonePages`.
 *
 * Dual-engine (PGLite + Postgres via `testBackends()`) and includes `remote: true` reads.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { purgeMirrorPath, readPurgeMirror, type PurgeMirrorIntent } from '../src/core/belief/purge-mirror.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { contentHash } from '../src/core/utils.ts';
import { segmentedPageRow } from './helpers/segmented-page-checks.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

const pageDoc = (type: string, title: string, body: string) =>
  `---\ntype: ${type}\ntitle: ${title}\n---\n# ${title}\n\n${body}\n`;

const textOf = (out: { content: Array<{ text: string }> }) =>
  out.content.map(c => c.text).join('\n');

async function fixtureSql(engine: BrainEngine, sql: string, params: unknown[]): Promise<void> {
  await engine.transaction(async tx => {
    await tx.executeRaw('SET LOCAL session_replication_role = replica');
    await tx.executeRaw(sql, params);
  });
}

async function callLocal(engine: BrainEngine, op: string, params: Record<string, unknown>) {
  const out = await dispatchToolCall(engine, op, params, {
    remote: false,
    sourceId: 'default',
    writeWaitMs: 30_000,
  } as never) as { isError?: boolean; content: Array<{ text: string }> };
  if (out.isError) throw new Error(`${op}: ${textOf(out)}`);
  return textOf(out);
}

async function callRemote(engine: BrainEngine, token: string, op: string, params: Record<string, unknown>) {
  const provider = new GBrainOAuthProvider({
    sql: sqlQueryForEngine(engine),
    transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))),
  });
  const auth = await provider.verifyAccessToken(token) as unknown as AuthInfo;
  return dispatchToolCall(engine, op, params, {
    remote: true,
    transport: 'http',
    auth,
    sourceId: auth.sourceId ?? 'default',
    takesHoldersAllowList: ['world'],
    sessionId: 'page-purge-surviving-facts',
    writeWaitMs: 30_000,
  } as never) as Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
}

const putManaged = (ctx: OperationContext, slug: string, content: string, rev?: string) =>
  submitPageMutation(ctx, {
    operation: 'put_page',
    params: {
      slug,
      source_id: 'default',
      request_id: randomUUID(),
      content,
      ...(rev ? { expected_revision: rev } : {}),
    },
  });

async function deleteManaged(engine: BrainEngine, ctx: OperationContext, slug: string, purge: boolean) {
  const snap = await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true });
  return submitPageMutation(ctx, {
    operation: 'delete_page',
    params: {
      slug,
      source_id: 'default',
      request_id: randomUUID(),
      expected_revision: snap!.revision,
      ...(purge ? { purge: true } : {}),
    },
  });
}

for (const kind of testBackends()) {
  const opts = kind === 'postgres' ? { databaseUrl: process.env.DATABASE_URL! } : {};

  describe(`page purge preserves surviving facts on other pages (${kind})`, () => {
    test('explicit delete --purge keeps a duplicate live fact saved on another person page while tombstoning unique and purely-derived claims', () =>
      managedBrain(async ({ engine, ctx, root }) => {
        __resetPrivateVisibilityCacheForTests();
        const ALICE = 'people/alice-example';
        const BOB = 'people/bob-example';
        const CHAT = 'chats/2026-09-01-example';
        const SHARED_CLAIM = 'Alice Example prefers morning meetings.';
        const UNIQUE_CLAIM = 'Chat only scheduling detail alpha.';
        const WILDCARD_SHARED = 'Acme Example hosts quarterly reviews in March.';
        const DERIVED_ONLY = 'Alice Example joined the harbor working group.';
        const OTHER_SUBJECT_CLAIM = 'Bob Example works in Portland.';

        await putManaged(ctx, ALICE, pageDoc('person', 'Alice Example', 'Notes.'));
        await putManaged(ctx, BOB, pageDoc('person', 'Bob Example', 'Bob notes.'));
        await putManaged(ctx, CHAT, pageDoc('conversation', 'Chat', 'A synthetic chat.'));

        await callLocal(engine, 'remember', {
          fact: SHARED_CLAIM,
          entity: ALICE,
          provenance: 'user stated directly',
          visibility: 'world',
        });
        await callLocal(engine, 'remember', {
          fact: WILDCARD_SHARED,
          entity: ALICE,
          provenance: 'user stated directly',
          visibility: 'world',
        });
        await callLocal(engine, 'remember', {
          fact: DERIVED_ONLY,
          entity: ALICE,
          provenance: 'derived from chat',
          visibility: 'world',
        });

        // Link DERIVED_ONLY on Alice solely to CHAT so scrubDerivedPageFacts expires it.
        const [chatPage] = await engine.executeRaw<{ id: number }>(
          'SELECT id FROM pages WHERE source_id = $1 AND slug = $2', ['default', CHAT],
        );
        const [derivedFact] = await engine.executeRaw<{ id: number }>(
          'SELECT id FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND fact = $3',
          ['default', ALICE, DERIVED_ONLY],
        );
        await engine.transaction(tx => recordDerivationInputs(
          tx,
          { table: 'facts', id: Number(derivedFact!.id), sourceId: 'default' },
          [{ table: 'pages', id: Number(chatPage!.id) }],
        ));

        // Duplicate, wildcard-duplicate, unique, derived-duplicate, and different-subject facts filed on CHAT.
        await fixtureSql(engine, `INSERT INTO facts
          (source_id, entity_slug, fact, kind, visibility, notability, source, source_markdown_slug, row_num, valid_from)
          VALUES
            ('default', $1, $2, 'fact', 'world', 'high', 'cli:extract-conversation-facts', $3, 1, now()),
            ('default', $1, $4, 'fact', 'world', 'high', 'cli:extract-conversation-facts', $3, 2, now()),
            ('default', NULL, $5, 'fact', 'world', 'high', 'cli:extract-conversation-facts', $3, 3, now()),
            ('default', $1, $6, 'fact', 'world', 'high', 'cli:extract-conversation-facts', $3, 4, now()),
            ('default', $7, $8, 'fact', 'world', 'high', 'cli:extract-conversation-facts', $3, 5, now())`,
          [ALICE, SHARED_CLAIM, CHAT, UNIQUE_CLAIM, WILDCARD_SHARED, DERIVED_ONLY, BOB, OTHER_SUBJECT_CLAIM]);

        const token = (await mintLegacyToken(engine, {
          name: 'reader',
          scopes: ['read', 'write'],
          takesHolders: ['world'],
          sourceGrant: ['default'],
        })).token;

        await deleteManaged(engine, ctx, CHAT, true);

        // Surviving claims must NOT be tombstoned; unique, different-subject, and purely-derived claims MUST be.
        const tombs = await engine.executeRaw<{ subject: string; fact_hash: string }>(
          'SELECT subject, fact_hash FROM fact_purges WHERE source_id = $1', ['default'],
        );
        const fp = async (claim: string) =>
          (await engine.executeRaw<{ h: string }>('SELECT gbrain_fact_fingerprint($1) AS h', [claim]))[0]!.h;
        const tombSet = new Set(tombs.map(t => `${t.subject}:${t.fact_hash}`));
        expect(tombSet.has(`${ALICE}:${await fp(SHARED_CLAIM)}`)).toBe(false);
        expect(tombSet.has(`*:${await fp(WILDCARD_SHARED)}`)).toBe(false);
        expect(tombSet.has(`${ALICE}:${await fp(UNIQUE_CLAIM)}`)).toBe(true);
        expect(tombSet.has(`${BOB}:${await fp(OTHER_SUBJECT_CLAIM)}`)).toBe(true);
        expect(tombSet.has(`${ALICE}:${await fp(DERIVED_ONLY)}`)).toBe(true);

        // Purge mirror intent must also omit the skipped tombstones so restore replay stays consistent.
        const mirrorIntents = (readPurgeMirror(purgeMirrorPath()) ?? []).filter((l): l is PurgeMirrorIntent => l.kind === 'intent' && l.scope === 'page' && l.slug === CHAT);
        expect(mirrorIntents.length).toBeGreaterThan(0);
        const mirrored = new Set(mirrorIntents.flatMap(i => i.facts.map(f => `${f.subject}:${f.fact_hash}`)));
        expect(mirrored.has(`${ALICE}:${await fp(SHARED_CLAIM)}`)).toBe(false);
        expect(mirrored.has(`*:${await fp(WILDCARD_SHARED)}`)).toBe(false);
        expect(mirrored.has(`${ALICE}:${await fp(UNIQUE_CLAIM)}`)).toBe(true);

        // Local snapshot and remote get_page both still see Alice's surviving facts.
        const snapAfter = (await engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!;
        expect(snapAfter.page.compiled_truth).toContain(SHARED_CLAIM);
        expect(snapAfter.page.compiled_truth).toContain(WILDCARD_SHARED);
        expect(snapAfter.page.compiled_truth).not.toContain(DERIVED_ONLY);

        const remotePage = await callRemote(engine, token, 'get_page', { slug: ALICE });
        expect(remotePage.isError).not.toBe(true);
        expect(textOf(remotePage)).toContain(SHARED_CLAIM);
        expect(textOf(remotePage)).toContain(WILDCARD_SHARED);

        // Unrelated edit to Alice's page keeps her surviving facts on disk and in DB.
        const edited = pageDoc('person', 'Alice Example', 'x').replace('x\n', '')
          + snapAfter.page.compiled_truth.replace(/^# Alice Example\s*/, '').replace('Notes.', 'Notes. Updated.');
        await putManaged(ctx, ALICE, edited, snapAfter.revision);
        expect(readFileSync(join(root, `${ALICE}.md`), 'utf8')).toContain(SHARED_CLAIM);
        expect(readFileSync(join(root, `${ALICE}.md`), 'utf8')).toContain(WILDCARD_SHARED);
        expect((await engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!.page.compiled_truth).toContain(SHARED_CLAIM);

        await runExtractFacts(engine, { sourceId: 'default', brainDir: root } as never);
        expect(readFileSync(join(root, `${ALICE}.md`), 'utf8')).toContain(SHARED_CLAIM);

        // Re-saving Alice's surviving fact is NOT refused with purged_content (local and remote).
        const localRemember = await dispatchToolCall(engine, 'remember', {
          fact: SHARED_CLAIM,
          entity: ALICE,
          provenance: 'confirmed again',
          visibility: 'world',
        }, { remote: false, sourceId: 'default', writeWaitMs: 30_000 } as never) as { isError?: boolean; content: Array<{ text: string }> };
        expect(localRemember.isError).not.toBe(true);
        expect(textOf(localRemember)).not.toContain('purged_content');

        const remoteRemember = await callRemote(engine, token, 'remember', {
          fact: SHARED_CLAIM,
          entity: ALICE,
          provenance: 'remote confirmed',
          visibility: 'world',
        });
        expect(textOf(remoteRemember)).not.toContain('purged_content');
      }, opts), 180_000);

    test('managed retention purge keeps ontology observations about another live person sourced from the deleted note', () =>
      managedBrain(async ({ engine, ctx }) => {
        __resetPrivateVisibilityCacheForTests();
        const DAN = 'people/dan-example';
        const NOTE = 'notes/intro-example';

        await putManaged(ctx, DAN, pageDoc('person', 'Dan Example', 'Dan notes.'));
        await putManaged(ctx, NOTE, pageDoc('note', 'Intro Note', 'A synthetic note.'));
        await callLocal(engine, 'remember', {
          fact: 'Intro note temporary detail.',
          entity: NOTE,
          provenance: 'fixture',
          visibility: 'world',
        });
        await callLocal(engine, 'ontology_propose', {
          entity: DAN,
          dimension: 'employer',
          value: 'Acme Example',
          source: NOTE,
          confidence: 0.9,
          visibility: 'world',
        });

        const token = (await mintLegacyToken(engine, {
          name: 'reader',
          scopes: ['read'],
          takesHolders: ['world'],
          sourceGrant: ['default'],
        })).token;

        await deleteManaged(engine, ctx, NOTE, false);
        const purged = await purgeDeletedPagesCoordinated(engine, 0);
        expect(purged.slugs).toContain(NOTE);

        // Dan's ontology observation survives; the note's own filed fact is swept.
        const obs = await engine.executeRaw<{ entity_slug: string; value: string }>(
          "SELECT entity_slug, value FROM facts WHERE source_id = 'default' AND dimension = 'employer' AND expired_at IS NULL",
        );
        expect(obs).toEqual([{ entity_slug: DAN, value: 'Acme Example' }]);

        const noteFacts = await engine.executeRaw<{ fact: string }>(
          "SELECT fact FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND dimension IS NULL",
          [NOTE],
        );
        expect(noteFacts).toEqual([]);

        // Remote reader still sees Dan's surviving observation.
        const remoteRecall = await callRemote(engine, token, 'recall', { entity: DAN });
        expect(remoteRecall.isError).not.toBe(true);
        expect(textOf(remoteRecall)).toContain('Acme Example');

        // Purging a second note carrying a corroboration of Dan's retained observation must not tombstone Dan's live observation even though NOTE is gone.
        const NOTE2 = 'notes/followup-example';
        await putManaged(ctx, NOTE2, pageDoc('note', 'Followup Note', 'Another note.'));
        await callLocal(engine, 'ontology_propose', {
          entity: DAN,
          dimension: 'employer',
          value: 'Acme Example',
          source: NOTE2,
          confidence: 0.9,
          visibility: 'world',
        });
        await deleteManaged(engine, ctx, NOTE2, true);
        const obsTombs = await engine.executeRaw<{ subject: string }>(
          "SELECT subject FROM fact_purges WHERE source_id = 'default' AND subject = $1", [DAN],
        );
        expect(obsTombs).toEqual([]);

        // Managed retention expiry of Dan's own page must NOT hard-delete DB-only ontology observations (manual / URI / note provenance).
        await callLocal(engine, 'ontology_propose', {
          entity: DAN,
          dimension: 'role',
          value: 'Principal Engineer',
          source: 'manual',
          confidence: 0.9,
          visibility: 'world',
        });
        await callLocal(engine, 'ontology_propose', {
          entity: DAN,
          dimension: 'location',
          value: 'Portland',
          source: 'https://example.com/dan',
          confidence: 0.9,
          visibility: 'world',
        });
        await deleteManaged(engine, ctx, DAN, false);
        const purgedDan = await purgeDeletedPagesCoordinated(engine, 0);
        expect(purgedDan.slugs).toContain(DAN);
        const retainedObs = await engine.executeRaw<{ dimension: string; value: string }>(
          "SELECT dimension, value FROM facts WHERE source_id = 'default' AND entity_slug = $1 AND dimension IN ('employer', 'role', 'location') ORDER BY dimension",
          [DAN],
        );
        expect(retainedObs).toEqual([
          { dimension: 'employer', value: 'Acme Example' },
          { dimension: 'location', value: 'Portland' },
          { dimension: 'role', value: 'Principal Engineer' },
        ]);
      }, opts), 180_000);

    test('explicit delete --purge preserves pre-scrub historical page_versions content hash when derived scrubbing rewrites versions', () =>
      managedBrain(async ({ engine, ctx }) => {
        __resetPrivateVisibilityCacheForTests();
        const ORIGIN = 'people/origin-ver-example';
        const DERIVED = 'people/derived-ver-example';
        const CLAIM = 'Origin Ver Example holds badge 4421.';

        await putManaged(ctx, ORIGIN, pageDoc('person', 'Origin Ver Example', 'Initial note.'));
        await callLocal(engine, 'remember', {
          fact: CLAIM,
          entity: ORIGIN,
          provenance: 'direct',
          visibility: 'world',
        });
        const v1Snap = (await engine.readPageSnapshot(ORIGIN, { sourceId: 'default' }))!;
        const v1Hash = contentHash({
          title: v1Snap.page.title,
          type: v1Snap.page.type as never,
          compiled_truth: v1Snap.page.compiled_truth,
          timeline: v1Snap.page.timeline ?? '',
          frontmatter: v1Snap.page.frontmatter,
          tags: v1Snap.tags,
        });

        // Edit ORIGIN so the body containing CLAIM becomes an older inline page_versions row.
        const updatedBody = pageDoc('person', 'Origin Ver Example', 'x').replace('x\n', '')
          + v1Snap.page.compiled_truth.replace(/^# Origin Ver Example\s*/, '').replace('Initial note.', 'Second note.');
        await putManaged(ctx, ORIGIN, updatedBody, v1Snap.revision);

        // Put a derived copy of CLAIM about ORIGIN onto DERIVED backed solely by ORIGIN's page/fact row.
        await putManaged(ctx, DERIVED, pageDoc('person', 'Derived Ver Example', 'Derived notes.'));
        await callLocal(engine, 'remember', {
          fact: CLAIM,
          entity: DERIVED,
          provenance: 'derived',
          visibility: 'world',
        });
        const [originPage] = await engine.executeRaw<{ id: number }>(
          'SELECT id FROM pages WHERE source_id = $1 AND slug = $2',
          ['default', ORIGIN],
        );
        const [derivedFact] = await engine.executeRaw<{ id: number }>(
          'SELECT id FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND fact = $3',
          ['default', DERIVED, CLAIM],
        );
        await fixtureSql(engine, 'UPDATE facts SET entity_slug = $1 WHERE id = $2', [ORIGIN, Number(derivedFact!.id)]);
        await recordDerivationInputs(engine, { table: 'facts', id: Number(derivedFact!.id), sourceId: 'default' }, [
          { table: 'pages', id: Number(originPage!.id) },
        ]);

        // Verify the historical inline version row of ORIGIN matches v1Hash before purge.
        const preVersions = await engine.executeRaw<{ title: string; type: string; compiled_truth: string; timeline: string | null; frontmatter: Record<string, unknown>; tags: string[] | null }>(
          'SELECT v.title, v.type, v.compiled_truth, v.timeline, v.frontmatter, v.tags FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.source_id = $1 AND p.slug = $2',
          ['default', ORIGIN],
        );
        const preVersionHashes = new Set(preVersions.map(v => contentHash({
          title: v.title,
          type: v.type as never,
          compiled_truth: v.compiled_truth,
          timeline: v.timeline ?? '',
          frontmatter: v.frontmatter ?? {},
          tags: Array.isArray(v.tags) ? v.tags.map(String) : [],
        })));
        expect(preVersionHashes.has(v1Hash)).toBe(true);

        const purged = await deleteManaged(engine, ctx, ORIGIN, true) as { status?: string };
        expect(purged.status).toBe('purged');

        // Original pre-scrub historical version hash must be tombstoned in page_purges and the purge mirror.
        const pagePurgeRows = await engine.executeRaw<{ content_hash: string }>(
          'SELECT content_hash FROM page_purges WHERE source_id = $1 AND slug = $2',
          ['default', ORIGIN],
        );
        expect(pagePurgeRows.some(r => r.content_hash === v1Hash)).toBe(true);

        const mirrorIntents = (readPurgeMirror(purgeMirrorPath()) ?? []).filter(
          (l): l is PurgeMirrorIntent => l.kind === 'intent' && l.scope === 'page' && l.slug === ORIGIN,
        );
        expect(mirrorIntents.length).toBeGreaterThan(0);
        expect(mirrorIntents.some(i => i.content_hashes?.includes(v1Hash))).toBe(true);
      }, opts), 180_000);

    test('explicit delete --purge tombstones both pre-scrub and overlaid hashes of a segmented historical version after derived scrubbing', () =>
      managedBrain(async ({ engine, ctx }) => {
        __resetPrivateVisibilityCacheForTests();
        await engine.setConfig('pages.segmented_storage', 'on');
        const ORIGIN = 'people/origin-seg-example';
        const DERIVED = 'people/derived-seg-example';
        const CLAIM = 'Locker combination for Seg Example is 2291.';
        const fence = (rows: string[]) => `<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
${rows.map((r, i) => `| ${i + 1} | ${r} | fact | 1.0 | world | medium | 2026-01-01 |  | chat |  |`).join('\n')}
<!--- gbrain:facts:end -->`;
        const filler = (bytes: number) => {
          const parts: string[] = [];
          for (let i = 0, n = 0; n < bytes; i++) {
            const s = `## Section ${i}\n\n${`Notes on launch planning, pricing and roadmap review for week ${i}. `.repeat(30)}\n\n`;
            parts.push(s);
            n += s.length;
          }
          return parts.join('');
        };
        const bigBody = (tail: string) => `---\ntitle: Origin Seg Example\ntype: person\n---\n\n# Origin Seg Example\n\n## Facts\n\n${fence([CLAIM])}\n\n${filler(1_300_000)}## Tail\n\n${tail}\n`;
        const v1 = bigBody('First segmented tail.');

        await putManaged(ctx, ORIGIN, v1);
        const v1Snap = (await engine.readPageSnapshot(ORIGIN, { sourceId: 'default' }))!;
        const v1Hash = (await segmentedPageRow(engine, ORIGIN)).content_hash;
        await putManaged(ctx, ORIGIN, bigBody('Second segmented tail.'), v1Snap.revision);
        const originRow = await segmentedPageRow(engine, ORIGIN);
        expect(originRow.body_storage).toBe('segmented');

        const existingOriginFacts = await engine.executeRaw('SELECT 1 FROM facts WHERE source_id = $1 AND source_markdown_slug = $2', ['default', ORIGIN]);
        if (!existingOriginFacts.length) {
          await fixtureSql(engine,
            `INSERT INTO facts (source_id, fact, entity_slug, visibility, source, source_markdown_slug, row_num)
             VALUES ('default', $1, $2, 'world', 'test', $2, 1)`,
            [CLAIM, ORIGIN]);
        }

        // Add a derived copy on DERIVED whose entity_slug is ORIGIN, backed solely by ORIGIN's page.
        await putManaged(ctx, DERIVED, `---\ntitle: Derived Seg Example\ntype: person\n---\n\n# Derived Seg Example\n\n## Facts\n\n${fence([CLAIM])}\n`);
        await fixtureSql(engine, 'DELETE FROM facts WHERE source_id = $1 AND source_markdown_slug = $2', ['default', DERIVED]);
        await fixtureSql(engine,
          `INSERT INTO facts (source_id, fact, entity_slug, visibility, source, source_markdown_slug, row_num)
           VALUES ('default', $1, $2, 'world', 'test', $3, 1)`,
          [CLAIM, ORIGIN, DERIVED]);
        const [derivedFact] = await engine.executeRaw<{ id: number }>(
          'SELECT id FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND fact = $3',
          ['default', DERIVED, CLAIM],
        );
        await recordDerivationInputs(engine, { table: 'facts', id: Number(derivedFact!.id), sourceId: 'default' }, [
          { table: 'pages', id: Number(originRow.id) },
        ]);

        const purged = await deleteManaged(engine, ctx, ORIGIN, true) as { status?: string };
        expect(purged.status).toBe('purged');

        // Both the original pre-scrub hash and the overlaid scrubbed hash of v1 must be tombstoned so re-importing v1 fails with purged_content.
        const purges = await engine.executeRaw<{ content_hash: string }>(
          'SELECT content_hash FROM page_purges WHERE source_id = $1 AND slug = $2',
          ['default', ORIGIN],
        );
        expect(purges.some(r => r.content_hash === v1Hash)).toBe(true);
        expect(purges.length).toBeGreaterThanOrEqual(4);

        const mirrorIntents = (readPurgeMirror(purgeMirrorPath()) ?? []).filter(
          (l): l is PurgeMirrorIntent => l.kind === 'intent' && l.scope === 'page' && l.slug === ORIGIN,
        );
        expect(mirrorIntents.length).toBeGreaterThan(0);
        expect(mirrorIntents.some(i => (i.content_hashes?.length ?? 0) >= 4 && i.content_hashes?.includes(v1Hash))).toBe(true);

        let reimportErr: { code?: string; message?: string } | null = null;
        try {
          await putManaged(ctx, ORIGIN, v1);
        } catch (err) {
          reimportErr = err as { code?: string; message?: string };
        }
        expect(reimportErr?.code).toBe('purged_content');
        const live = await engine.executeRaw('SELECT 1 FROM pages WHERE source_id = $1 AND slug = $2', ['default', ORIGIN]);
        expect(live.length).toBe(0);
      }, opts), 240_000);

    if (kind === 'postgres') {
      test('explicit delete --purge of a 1,600-fact page on a 20,000-fact Postgres source uses the fingerprint index and commits cleanly', () =>
        managedBrain(async ({ engine, ctx }) => {
          const ALICE = 'people/alice-scale-example';
          const CHAT = 'chats/large-2026-09-01';
          const SHARED = 'Alice Scale Example prefers morning standups.';
          await putManaged(ctx, ALICE, pageDoc('person', 'Alice Scale Example', 'Notes.'));
          await putManaged(ctx, CHAT, pageDoc('conversation', 'Large Chat', 'A large synthetic chat.'));
          await callLocal(engine, 'remember', {
            fact: SHARED,
            entity: ALICE,
            provenance: 'user stated directly',
            visibility: 'world',
          });

          // Populate 20,000 background facts across the source plus 1,600 facts on CHAT (1 duplicate of SHARED + 1,599 unique).
          await fixtureSql(engine, `INSERT INTO facts
            (source_id, entity_slug, fact, kind, visibility, notability, source, source_markdown_slug, row_num, valid_from)
            SELECT 'default', 'people/bg-' || (g % 500), 'Background synthetic claim #' || g, 'fact', 'world', 'medium',
              'cli:extract-conversation-facts', 'notes/bg-' || (g % 500), (g / 500) + 1, now()
            FROM generate_series(1, 20000) AS g`, []);
          await fixtureSql(engine, `INSERT INTO facts
            (source_id, entity_slug, fact, kind, visibility, notability, source, source_markdown_slug, row_num, valid_from)
            VALUES ('default', $1, $2, 'fact', 'world', 'high', 'cli:extract-conversation-facts', $3, 1, now())`,
            [ALICE, SHARED, CHAT]);
          await fixtureSql(engine, `INSERT INTO facts
            (source_id, entity_slug, fact, kind, visibility, notability, source, source_markdown_slug, row_num, valid_from)
            SELECT 'default', $1, 'Large chat unique claim #' || g, 'fact', 'world', 'medium',
              'cli:extract-conversation-facts', $2, g + 1, now()
            FROM generate_series(1, 1599) AS g`, [ALICE, CHAT]);
          await engine.executeRaw('ANALYZE facts');

          const started = Date.now();
          const res = await deleteManaged(engine, ctx, CHAT, true) as { status?: string };
          const elapsedMs = Date.now() - started;
          expect(res.status).toBe('purged');
          expect(elapsedMs).toBeLessThan(15_000);

          const [sharedFp] = await engine.executeRaw<{ h: string }>(
            'SELECT gbrain_fact_fingerprint($1) AS h', [SHARED],
          );
          const tombs = await engine.executeRaw<{ fact_hash: string }>(
            'SELECT fact_hash FROM fact_purges WHERE source_id = $1 AND subject = $2', ['default', ALICE],
          );
          expect(tombs.length).toBe(1599);
          expect(tombs.some(t => t.fact_hash === sharedFp!.h)).toBe(false);
          expect((await engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!.page.compiled_truth).toContain(SHARED);
        }, opts), 180_000);
    }
  });
}
