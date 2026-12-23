/**
 * Atom withdrawal retirement integrity across PGLite and PostgreSQL 16 (unmanaged + managed, local + remote reads):
 *   1. Unrecorded gbrain-made atoms proven by gbrain's own database evidence (write_origin='derive:atoms' on single-write
 *      or twice-extracted pre-ledger atoms, or retained extractor page_versions / committed managed_atom_page receipts)
 *      retire on both non-empty and empty rescans — including across unmanaged<->managed source transitions and without
 *      prior extract_atoms_page_state rows — and stop being readable to remote callers.
 *   2. Hand-written user atoms (even carrying source_slug, source_quote_verified: true, or copied extracted_by frontmatter)
 *      and user-edited / user-tagged / owner-confirmed pre-ledger atoms are never deleted or modified on either empty or
 *      non-empty rescans, and do not stall extraction completion.
 *   3. Selection-time identity binding on empty-rescan retirement prevents a concurrent edit (quote removal, body rewrite,
 *      or source_slug reassignment) between candidate selection and lock/activation from soft-deleting the edited atom,
 *      deferring unsettled pages cleanly to the next run.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import { performSync } from '../src/commands/sync.ts';
import { countExtractAtomsBacklog, runPhaseExtractAtoms } from '../src/core/cycle/extract-atoms.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { forgetFactInFence } from '../src/core/facts/forget.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { extractManagedStaleLinks } from '../src/core/persistence/links-maintenance.ts';
import { importAtRevision } from '../src/core/repair/label-write.ts';
import { runTrustBackfill } from '../src/core/trust/backfill.ts';
import { withTrustPromotion, withWriteTrust } from '../src/core/persistence/context.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { atomGenerationAdapter, atomOwnerKey } from '../src/core/generations/adapters/atoms.ts';
import { markdownItem } from '../src/core/generations/adapters/page.ts';
import { publishGeneration } from '../src/core/generations/publish.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const SOURCE_SLUG = 'notes/acme-example-launch-review';
const WITHDRAWN_MARKER = 'canarywithdrawnclaim';
const WITHDRAWN_MARKER_2 = 'canarysecondretractedclaim';
const RETAINED_MARKER = 'canaryretainedclaim';
const WITHDRAWN_CLAIM = `Acme-example retracted target ${WITHDRAWN_MARKER}`;
const WITHDRAWN_CLAIM_2 = `Acme-example retracted target two ${WITHDRAWN_MARKER_2}`;
const RETAINED_CLAIM = `Acme-example active target ${RETAINED_MARKER}`;

const BASE_PROSE = `# Launch review\n\n${'The engineering team verifies every release milestone against concrete exit checks. '.repeat(8)}`;
const factRow = (rowNum: number, claim: string) => ({
  rowNum,
  claim,
  visibility: 'world' as const,
  kind: 'fact' as const,
  confidence: 1,
  notability: 'medium' as const,
  active: true,
});
const SOURCE_BODY = `${BASE_PROSE}\n\n${renderFactsTable([factRow(1, WITHDRAWN_CLAIM), factRow(2, RETAINED_CLAIM)])}`;
const TWO_WITHDRAWN_BODY = `${BASE_PROSE}\n\n${renderFactsTable([factRow(1, WITHDRAWN_CLAIM), factRow(2, WITHDRAWN_CLAIM_2), factRow(3, RETAINED_CLAIM)])}`;

function stubModel(mode: 'full' | 'empty', tokens: readonly string[] = [WITHDRAWN_MARKER, RETAINED_MARKER]) {
  const prompts: string[] = [];
  const chat = async (opts: { messages: Array<{ content: unknown }> }): Promise<ChatResult> => {
    const last = opts.messages.at(-1);
    const prompt = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');
    prompts.push(prompt);
    const atoms = mode === 'empty'
      ? []
      : [
          { title: 'Verify release milestones', body: 'The engineering team verifies every release milestone against concrete exit checks.', atom_type: 'insight' },
          ...tokens
            .filter(token => prompt.includes(token))
            .map(token => ({
              title: `Claim ${token}`,
              body: `Launch review states ${token}.`,
              atom_type: 'insight',
              source_quote: token,
            })),
        ];
    const text = JSON.stringify(atoms);
    return {
      text,
      blocks: [{ type: 'text', text }],
      stopReason: 'end',
      usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'anthropic:claude-haiku-4-5',
      providerId: 'anthropic',
    };
  };
  return { prompts, chat };
}

type EngineKind = 'pglite' | 'postgres';
const ENGINE_KINDS: readonly EngineKind[] = process.env.DATABASE_URL ? ['pglite', 'postgres'] : ['pglite'];
const engines = new Map<EngineKind, BrainEngine>();
const scratch = mkdtempSync(join(tmpdir(), 'gbrain-atom-withdrawal-retire-'));
let closePostgres: (() => Promise<void>) | undefined;
let seq = 0;

beforeAll(async () => {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  const lite = new PGLiteEngine();
  await lite.connect({});
  await lite.initSchema();
  engines.set('pglite', lite);
  if (process.env.DATABASE_URL) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
    engines.set('postgres', pg.engine);
    closePostgres = pg.close;
  }
}, 120_000);

afterAll(async () => {
  resetGateway();
  for (const engine of engines.values()) {
    await disposePersistenceConsumer(engine);
    await engine.disconnect();
  }
  await closePostgres?.();
  rmSync(scratch, { recursive: true, force: true });
});

async function setManaged(engine: BrainEngine, enabled: boolean): Promise<void> {
  await disposePersistenceConsumer(engine);
  await engine.executeRaw(`UPDATE persistence_brain SET enabled = ${enabled} WHERE singleton = 1`);
}

async function withUnmanagedSql<T>(engine: BrainEngine, wasManaged: boolean, fn: () => Promise<T>): Promise<T> {
  if (!wasManaged) return fn();
  await setManaged(engine, false);
  try {
    return await fn();
  } finally {
    await setManaged(engine, true);
  }
}

async function seedSource(engine: BrainEngine, managed: boolean, body = SOURCE_BODY): Promise<string> {
  const sourceId = `awr-${++seq}`;
  await withUnmanagedSql(engine, managed, async () => {
    await engine.executeRaw('INSERT INTO sources(id, name) VALUES($1, $1)', [sourceId]);
    await engine.putPage(SOURCE_SLUG, {
      type: 'note',
      title: 'Launch review',
      compiled_truth: body,
      timeline: '',
      frontmatter: { visibility: 'world' },
    }, { sourceId });
  });
  return sourceId;
}

async function withdrawClaim(engine: BrainEngine, sourceId: string, managed: boolean, claim = WITHDRAWN_CLAIM): Promise<void> {
  await withUnmanagedSql(engine, managed, () => engine.executeRaw(
    `INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash)
     VALUES($1, 'world', $2, gbrain_fact_fingerprint($3))`,
    [sourceId, SOURCE_SLUG, claim],
  ));
}

async function liveAtoms(engine: BrainEngine, sourceId: string): Promise<Array<{ slug: string; body: string; frontmatter: Record<string, unknown>; write_origin: Record<string, unknown> | null }>> {
  return engine.executeRaw(
    `SELECT slug, compiled_truth AS body, frontmatter, write_origin
       FROM pages
      WHERE source_id = $1 AND type = 'atom' AND deleted_at IS NULL
      ORDER BY slug`,
    [sourceId],
  );
}

async function remoteReadsToken(engine: BrainEngine, sourceId: string, slug: string, token = WITHDRAWN_MARKER): Promise<boolean> {
  const res = await dispatchToolCall(
    engine,
    'get_page',
    { slug, include_content: true },
    { remote: true, transport: 'stdio', sourceId, takesHoldersAllowList: ['world'] },
  );
  const text = res.content.map(c => ('text' in c ? c.text : '')).join('\n');
  if (res.isError) {
    const parsed = (() => { try { return JSON.parse(text) as { error?: string; code?: string }; } catch { return null; } })();
    const code = parsed?.code ?? parsed?.error ?? '';
    if (code === 'not_found' || code === 'page_not_found' || code === 'permission_denied') return false;
    throw new Error(`Unexpected remote get_page error for ${slug}: ${text}`);
  }
  return text.includes(token);
}

function runExtract(
  engine: BrainEngine,
  sourceId: string,
  model: { chat: (opts: { messages: Array<{ content: unknown }> }) => Promise<ChatResult>; prompts?: string[] },
) {
  return withEnv({ GBRAIN_HOME: scratch }, () => runPhaseExtractAtoms(engine, {
    sourceId,
    _chat: model.chat as never,
    _transcripts: [],
  }));
}

for (const engineKind of ENGINE_KINDS) {
  describe(`atom withdrawal retirement integrity [${engineKind}]`, () => {
    const getEngine = () => engines.get(engineKind)!;

    test('non-empty rescan retires an unrecorded pre-ledger single-write gbrain atom (even without extract_atoms_page_state) and stops remote readability', async () => {
      const engine = getEngine();
      try {
        await setManaged(engine, false);
        const sourceId = await seedSource(engine, false);

        expect((await runExtract(engine, sourceId, stubModel('full'))).status).toBe('ok');
        const quoted = (await liveAtoms(engine, sourceId)).find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER);
        expect(quoted).toBeDefined();
        expect(quoted!.write_origin?.channel).toBe('derive:atoms');
        expect(await remoteReadsToken(engine, sourceId, quoted!.slug)).toBe(true);

        // Simulate an upgraded pre-v265 single-write brain: no derived_generations, no extract_atoms_page_state, no page_versions.
        await engine.executeRaw('DELETE FROM derived_generations WHERE source_id = $1', [sourceId]);
        await engine.executeRaw(
          'DELETE FROM extract_atoms_page_state WHERE source_incarnation = (SELECT incarnation FROM sources WHERE id = $1)',
          [sourceId],
        );
        const versions = await engine.executeRaw<{ n: string }>(
          'SELECT count(*)::text AS n FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.source_id = $1 AND p.slug = $2',
          [sourceId, quoted!.slug],
        );
        expect(Number(versions[0]!.n)).toBe(0);

        await withdrawClaim(engine, sourceId, false);
        expect(await countExtractAtomsBacklog(engine, sourceId)).toBeGreaterThan(0);

        const rescan = await runExtract(engine, sourceId, stubModel('full'));
        expect(rescan.status).toBe('ok');

        const [row] = await engine.executeRaw<{ deleted: boolean }>(
          'SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id = $1 AND slug = $2',
          [sourceId, quoted!.slug],
        );
        expect(row?.deleted).toBe(true);
        expect(await remoteReadsToken(engine, sourceId, quoted!.slug)).toBe(false);
        expect(await countExtractAtomsBacklog(engine, sourceId)).toBe(0);
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('empty rescan retires an unrecorded gbrain-made atom across unmanaged<->managed mode switches', async () => {
      const engine = getEngine();
      try {
        // Direction A: unmanaged -> managed (pre-ledger single-write unmanaged atom)
        await setManaged(engine, false);
        const srcU2M = await seedSource(engine, false);
        expect((await runExtract(engine, srcU2M, stubModel('full'))).status).toBe('ok');
        const uAtom = (await liveAtoms(engine, srcU2M)).find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER);
        expect(uAtom).toBeDefined();
        expect(uAtom!.frontmatter.managed_extraction).toBeUndefined();

        await engine.executeRaw('DELETE FROM derived_generations WHERE source_id = $1', [srcU2M]);
        await setManaged(engine, true);
        await withdrawClaim(engine, srcU2M, true);
        expect((await runExtract(engine, srcU2M, stubModel('empty'))).status).toBe('ok');

        const [uRow] = await engine.executeRaw<{ deleted: boolean }>(
          'SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id = $1 AND slug = $2',
          [srcU2M, uAtom!.slug],
        );
        expect(uRow?.deleted).toBe(true);
        expect(await remoteReadsToken(engine, srcU2M, uAtom!.slug)).toBe(false);
        expect(await countExtractAtomsBacklog(engine, srcU2M)).toBe(0);

        // Direction B: managed -> unmanaged (pre-ledger committed managed atom receipt)
        await setManaged(engine, true);
        const srcM2U = await seedSource(engine, true);
        expect((await runExtract(engine, srcM2U, stubModel('full'))).status).toBe('ok');
        const mAtom = (await liveAtoms(engine, srcM2U)).find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER);
        expect(mAtom).toBeDefined();
        expect(mAtom!.frontmatter.managed_extraction).toBe(true);

        await setManaged(engine, false);
        await engine.executeRaw('DELETE FROM derived_generations WHERE source_id = $1', [srcM2U]);
        await withdrawClaim(engine, srcM2U, false);
        expect((await runExtract(engine, srcM2U, stubModel('empty'))).status).toBe('ok');

        const [mRow] = await engine.executeRaw<{ deleted: boolean }>(
          'SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id = $1 AND slug = $2',
          [srcM2U, mAtom!.slug],
        );
        expect(mRow?.deleted).toBe(true);
        expect(await remoteReadsToken(engine, srcM2U, mAtom!.slug)).toBe(false);
        expect(await countExtractAtomsBacklog(engine, srcM2U)).toBe(0);
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('empty and non-empty rescans never delete or modify hand-written or user-edited atoms in unmanaged or managed mode', async () => {
      const engine = getEngine();
      try {
        for (const managed of [false, true]) {
          for (const rescanMode of ['empty', 'full'] as const) {
            await setManaged(engine, managed);
            const sourceId = await seedSource(engine, managed);

            expect((await runExtract(engine, sourceId, stubModel('full'))).status).toBe('ok');
            const extracted = (await liveAtoms(engine, sourceId)).find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER);
            expect(extracted).toBeDefined();

            const handSlug = 'atoms/hand-written-example';
            const copiedFmSlug = 'atoms/hand-copied-marker-example';
            const editedLegacySlug = 'atoms/user-edited-legacy-example';

            await withUnmanagedSql(engine, managed, async () => {
              await engine.putPage(handSlug, {
                type: 'atom',
                title: 'Hand-written note',
                compiled_truth: `Owner note quotes ${WITHDRAWN_MARKER}.`,
                timeline: '',
                frontmatter: {
                  source_slug: SOURCE_SLUG,
                  source_quote: WITHDRAWN_MARKER,
                  source_quote_verified: true,
                  visibility: 'world',
                },
              }, { sourceId });

              await engine.putPage(copiedFmSlug, {
                type: 'atom',
                title: 'Hand-written copied marker',
                compiled_truth: `Owner copied marker ${WITHDRAWN_MARKER}.`,
                timeline: '',
                frontmatter: {
                  source_slug: SOURCE_SLUG,
                  source_quote: WITHDRAWN_MARKER,
                  source_quote_verified: true,
                  extracted_by: 'extract_atoms-v0.41.2.1',
                  visibility: 'world',
                },
              }, { sourceId });

              await engine.putPage(editedLegacySlug, {
                type: 'atom',
                title: 'Edited legacy atom',
                compiled_truth: `Original extracted ${WITHDRAWN_MARKER}.`,
                timeline: '',
                frontmatter: {
                  source_slug: SOURCE_SLUG,
                  source_quote: WITHDRAWN_MARKER,
                  source_quote_verified: true,
                  extracted_by: 'extract_atoms-v0.41.2.1',
                  visibility: 'world',
                },
              }, { sourceId });
              await engine.executeRaw(
                `UPDATE pages SET write_origin = '{"channel":"derive:atoms"}'::jsonb WHERE source_id = $1 AND slug = $2`,
                [sourceId, editedLegacySlug],
              );
              await engine.putPage(editedLegacySlug, {
                type: 'atom',
                title: 'Edited legacy atom',
                compiled_truth: `User-curated edit keeping ${WITHDRAWN_MARKER}.`,
                timeline: '',
                frontmatter: {
                  source_slug: SOURCE_SLUG,
                  source_quote: WITHDRAWN_MARKER,
                  source_quote_verified: true,
                  extracted_by: 'extract_atoms-v0.41.2.1',
                  visibility: 'world',
                },
              }, { sourceId });
            });

            await withdrawClaim(engine, sourceId, managed);
            const rescan = await runExtract(engine, sourceId, stubModel(rescanMode));
            expect(rescan.status).toBe('ok');

            const [retiredRow] = await engine.executeRaw<{ deleted: boolean }>(
              'SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id = $1 AND slug = $2',
              [sourceId, extracted!.slug],
            );
            expect(retiredRow?.deleted).toBe(true);
            expect(await remoteReadsToken(engine, sourceId, extracted!.slug)).toBe(false);

            for (const [slug, expectedBody] of [
              [handSlug, `Owner note quotes ${WITHDRAWN_MARKER}.`,],
              [copiedFmSlug, `Owner copied marker ${WITHDRAWN_MARKER}.`,],
              [editedLegacySlug, `User-curated edit keeping ${WITHDRAWN_MARKER}.`,],
            ] as const) {
              const [row] = await engine.executeRaw<{ deleted: boolean; body: string }>(
                'SELECT deleted_at IS NOT NULL AS deleted, compiled_truth AS body FROM pages WHERE source_id = $1 AND slug = $2',
                [sourceId, slug],
              );
              expect(row?.deleted).toBe(false);
              expect(row?.body).toBe(expectedBody);
            }

            expect(await countExtractAtomsBacklog(engine, sourceId)).toBe(0);
            const secondModel = stubModel('empty');
            await runExtract(engine, sourceId, secondModel);
            expect(secondModel.prompts).toHaveLength(0);
          }
        }
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('tagged (frontmatter + added), owner-confirmed recorded, B->C->B reverted, and visibility-edited hand-written atoms stay protected while segmented siblings never block normal retirement', async () => {
      const engine = getEngine();
      try {
        await setManaged(engine, false);
        // 1. Frontmatter-tagged unrecorded derive:atoms atom (leaves write_origin='derive:atoms' intact)
        const srcTag = await seedSource(engine, false);
        expect((await runExtract(engine, srcTag, stubModel('full'))).status).toBe('ok');
        const tagAtom = (await liveAtoms(engine, srcTag)).find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
        await engine.executeRaw('DELETE FROM derived_generations WHERE source_id = $1', [srcTag]);
        const taggedMd = serializeMarkdown(tagAtom.frontmatter, tagAtom.body, '', { type: 'atom', title: `Claim ${WITHDRAWN_MARKER}`, tags: ['owner-keep'] });
        await importFromContent(engine, tagAtom.slug, taggedMd, { sourceId: srcTag, noEmbed: true });
        await withdrawClaim(engine, srcTag, false);
        expect((await runExtract(engine, srcTag, stubModel('empty'))).status).toBe('ok');
        const [tagAfter] = await engine.executeRaw<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id=$1 AND slug=$2', [srcTag, tagAtom.slug]);
        expect(tagAfter?.deleted).toBe(false);

        // 2. Recorded atom confirmed by owner (trust_tier = user_confirmed) stays protected on withdrawal
        const srcConfirmed = await seedSource(engine, false);
        expect((await runExtract(engine, srcConfirmed, stubModel('full'))).status).toBe('ok');
        const confAtom = (await liveAtoms(engine, srcConfirmed)).find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
        await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw(
          `UPDATE pages SET trust_tier = 'user_confirmed' WHERE source_id = $1 AND slug = $2`,
          [srcConfirmed, confAtom.slug],
        )));
        await withdrawClaim(engine, srcConfirmed, false);
        expect((await runExtract(engine, srcConfirmed, stubModel('empty'))).status).toBe('ok');
        const [confAfter] = await engine.executeRaw<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id=$1 AND slug=$2', [srcConfirmed, confAtom.slug]);
        expect(confAfter?.deleted).toBe(false);

        // 3. Unrecorded atom edited by user B -> C -> B (reverted to user text B) and visibility-edited hand-written atom stay protected
        const srcRevert = await seedSource(engine, false);
        expect((await runExtract(engine, srcRevert, stubModel('full'))).status).toBe('ok');
        const revAtom = (await liveAtoms(engine, srcRevert)).find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
        await engine.executeRaw('DELETE FROM derived_generations WHERE source_id = $1', [srcRevert]);
        const userBodyB = `User text B ${WITHDRAWN_MARKER}`;
        await importFromContent(engine, revAtom.slug, serializeMarkdown(revAtom.frontmatter, userBodyB, '', { type: 'atom', title: `Claim ${WITHDRAWN_MARKER}`, tags: [] }), { sourceId: srcRevert, noEmbed: true });
        await importFromContent(engine, revAtom.slug, serializeMarkdown(revAtom.frontmatter, `User text C ${WITHDRAWN_MARKER}`, '', { type: 'atom', title: `Claim ${WITHDRAWN_MARKER}`, tags: [] }), { sourceId: srcRevert, noEmbed: true });
        await importFromContent(engine, revAtom.slug, serializeMarkdown(revAtom.frontmatter, userBodyB, '', { type: 'atom', title: `Claim ${WITHDRAWN_MARKER}`, tags: [] }), { sourceId: srcRevert, noEmbed: true });

        const visHandSlug = 'atoms/hand-vis-edited';
        await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'import' } }, () => importFromContent(
          tx,
          visHandSlug,
          serializeMarkdown({ source_slug: SOURCE_SLUG, source_quote: WITHDRAWN_MARKER, source_quote_verified: true, extracted_by: 'extract_atoms-v0.41.2.1', visibility: 'world' },
            `Hand-written vis test ${WITHDRAWN_MARKER}`, '', { type: 'atom', title: 'Hand vis', tags: [] }),
          { sourceId: srcRevert, noEmbed: true },
        )));
        await engine.transaction(tx => withWriteTrust(tx, { tier: 'agent_written', origin: { channel: 'import' } }, () => importFromContent(
          tx,
          visHandSlug,
          serializeMarkdown({ source_slug: SOURCE_SLUG, source_quote: WITHDRAWN_MARKER, source_quote_verified: true, extracted_by: 'extract_atoms-v0.41.2.1', visibility: 'private' },
            `Hand-written vis test ${WITHDRAWN_MARKER}`, '', { type: 'atom', title: 'Hand vis', tags: [] }),
          { sourceId: srcRevert, noEmbed: true },
        )));

        await withdrawClaim(engine, srcRevert, false);
        expect((await runExtract(engine, srcRevert, stubModel('empty'))).status).toBe('ok');
        const [revAfter] = await engine.executeRaw<{ deleted: boolean; body: string }>('SELECT deleted_at IS NOT NULL AS deleted, compiled_truth AS body FROM pages WHERE source_id=$1 AND slug=$2', [srcRevert, revAtom.slug]);
        expect(revAfter?.deleted).toBe(false);
        expect(revAfter?.body).toBe(userBodyB);
        const [visAfter] = await engine.executeRaw<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id=$1 AND slug=$2', [srcRevert, visHandSlug]);
        expect(visAfter?.deleted).toBe(false);

        // 4. Segmented atom does not block its normal sibling or loop model calls (both unmanaged and managed)
        for (const managed of [false, true]) {
          await setManaged(engine, managed);
          const srcSeg = await seedSource(engine, managed, TWO_WITHDRAWN_BODY);
          expect((await runExtract(engine, srcSeg, stubModel('full', [WITHDRAWN_MARKER, WITHDRAWN_MARKER_2, RETAINED_MARKER]))).status).toBe('ok');
          const segAtoms = await liveAtoms(engine, srcSeg);
          const normalSibling = segAtoms.find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
          const segmentedAtom = segAtoms.find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER_2)!;
          await withUnmanagedSql(engine, managed, () => engine.transaction(tx => withWriteTrust(
            tx,
            { tier: 'agent_written', origin: { channel: 'derive:atoms' } },
            () => importFromContent(
              tx,
              segmentedAtom.slug,
              serializeMarkdown(segmentedAtom.frontmatter, `${segmentedAtom.body}\n\n${'z'.repeat(1_200_000)}`, '', { type: 'atom', title: `Claim ${WITHDRAWN_MARKER_2}`, tags: [] }),
              { sourceId: srcSeg, noEmbed: true },
            ),
          )));
          await withdrawClaim(engine, srcSeg, managed, WITHDRAWN_CLAIM);
          await withdrawClaim(engine, srcSeg, managed, WITHDRAWN_CLAIM_2);
          const m1 = stubModel('empty');
          expect((await runExtract(engine, srcSeg, m1)).status).toBe('ok');
          expect(m1.prompts).toHaveLength(1);
          const [normalAfter] = await engine.executeRaw<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id=$1 AND slug=$2', [srcSeg, normalSibling.slug]);
          const [segAfter] = await engine.executeRaw<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id=$1 AND slug=$2', [srcSeg, segmentedAtom.slug]);
          expect(normalAfter?.deleted).toBe(true);
          expect(segAfter?.deleted).toBe(false);
          expect(await remoteReadsToken(engine, srcSeg, normalSibling.slug, WITHDRAWN_MARKER)).toBe(false);
          expect(await countExtractAtomsBacklog(engine, srcSeg)).toBe(0);
          const m2 = stubModel('empty');
          await runExtract(engine, srcSeg, m2);
          expect(m2.prompts).toHaveLength(0);
        }
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('empty-rescan retirement race never soft-deletes an atom edited or reassigned after selection (unmanaged + managed)', async () => {
      const engine = getEngine();
      try {
        for (const managed of [false, true]) {
          for (const variant of ['reassigned', 'quote-removed'] as const) {
            await setManaged(engine, managed);
            const sourceId = await seedSource(engine, managed);

            expect((await runExtract(engine, sourceId, stubModel('full'))).status).toBe('ok');
            const target = (await liveAtoms(engine, sourceId)).find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER);
            expect(target).toBeDefined();
            const originalHash = String(target!.frontmatter.source_hash ?? '');

            await withdrawClaim(engine, sourceId, managed);

            const origExecuteRaw = engine.executeRaw;
            let fired = 0;
            engine.executeRaw = (async function (this: BrainEngine, ...args: Parameters<BrainEngine['executeRaw']>) {
              const rows = await origExecuteRaw.apply(this, args);
              const sql = String(args[0]);
              if (this === engine && !fired && sql.includes("source_quote_verified' = 'true'") && sql.includes('AS quote')) {
                fired++;
                await withUnmanagedSql(engine, managed, () => origExecuteRaw.call(
                  engine,
                  `UPDATE pages
                      SET compiled_truth = 'Unrelated new knowledge.',
                          frontmatter = (frontmatter - 'source_quote' - 'source_quote_verified') || $3::text::jsonb
                    WHERE source_id = $1 AND slug = $2`,
                  [sourceId, target!.slug, JSON.stringify(variant === 'reassigned' ? { source_slug: 'notes/other-example', source_hash: 'keepotherhash123' } : { source_hash: 'keepeditedhash12' })],
                ));
              }
              return rows;
            }) as BrainEngine['executeRaw'];

            let run1: Awaited<ReturnType<typeof runExtract>>;
            try {
              run1 = await runExtract(engine, sourceId, stubModel('empty'));
            } finally {
              engine.executeRaw = origExecuteRaw;
            }

            expect(fired).toBe(1);
            expect(run1.status).toBe('ok');

            const [afterRun1] = await engine.executeRaw<{ deleted: boolean; body: string; source_slug: string | null; source_hash: string | null }>(
              `SELECT deleted_at IS NOT NULL AS deleted, compiled_truth AS body,
                      frontmatter->>'source_slug' AS source_slug, frontmatter->>'source_hash' AS source_hash
                 FROM pages WHERE source_id = $1 AND slug = $2`,
              [sourceId, target!.slug],
            );
            expect(afterRun1?.deleted).toBe(false);
            expect(afterRun1?.body).toBe('Unrelated new knowledge.');
            expect(afterRun1?.source_slug).toBe(variant === 'reassigned' ? 'notes/other-example' : SOURCE_SLUG);
            expect(afterRun1?.source_hash).toBe(variant === 'reassigned' ? 'keepotherhash123' : 'keepeditedhash12');
            expect(afterRun1?.source_hash).not.toBe(originalHash);
            expect(await remoteReadsToken(engine, sourceId, target!.slug, 'Unrelated new knowledge.')).toBe(true);

            const run2 = await runExtract(engine, sourceId, stubModel('empty'));
            expect(run2.status).toBe('ok');
            const [afterRun2] = await engine.executeRaw<{ deleted: boolean }>(
              'SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id = $1 AND slug = $2',
              [sourceId, target!.slug],
            );
            expect(afterRun2?.deleted).toBe(false);
            expect(await countExtractAtomsBacklog(engine, sourceId)).toBe(0);
          }
        }
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('partial multi-atom race retires unchanged sibling, protects concurrently user-edited sibling without restamping kept hash, and retries concurrent derive:atoms rewrite on run 2', async () => {
      const engine = getEngine();
      try {
        // Case A: Concurrent user edit to racedTarget -> unchangedTarget retires on Run 1, racedTarget stays protected on Run 1 AND Run 2 (never restamped as kept at new hash).
        for (const managed of [false, true]) {
          await setManaged(engine, managed);
          const sourceId = await seedSource(engine, managed, TWO_WITHDRAWN_BODY);

          expect((await runExtract(engine, sourceId, stubModel('full', [WITHDRAWN_MARKER, WITHDRAWN_MARKER_2, RETAINED_MARKER]))).status).toBe('ok');
          const atoms = await liveAtoms(engine, sourceId);
          const unchangedTarget = atoms.find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
          const racedTarget = atoms.find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER_2)!;

          const [origLedger] = await engine.executeRaw<{ identity_hash: string }>(
            `SELECT i.identity_hash FROM derived_generation_items i JOIN derived_generations g ON g.id = i.generation_id
              WHERE g.source_id = $1 AND g.state = 'live' AND i.item_key = $2`,
            [sourceId, racedTarget.slug],
          );
          expect(origLedger?.identity_hash).toBeTruthy();

          await withdrawClaim(engine, sourceId, managed, WITHDRAWN_CLAIM);
          await withdrawClaim(engine, sourceId, managed, WITHDRAWN_CLAIM_2);

          const origExecuteRaw = engine.executeRaw;
          let fired = 0;
          engine.executeRaw = (async function (this: BrainEngine, ...args: Parameters<BrainEngine['executeRaw']>) {
            const rows = await origExecuteRaw.apply(this, args);
            const sql = String(args[0]);
            if (this === engine && !fired && sql.includes("source_quote_verified' = 'true'") && sql.includes('AS quote')) {
              fired++;
              await withUnmanagedSql(engine, managed, () => origExecuteRaw.call(
                engine,
                `UPDATE pages SET compiled_truth = $3, write_origin = '{"channel":"mcp:put_page"}'::jsonb WHERE source_id = $1 AND slug = $2`,
                [sourceId, racedTarget.slug, `User edited copy keeping ${WITHDRAWN_MARKER_2}.`,],
              ));
            }
            return rows;
          }) as BrainEngine['executeRaw'];

          try {
            expect((await runExtract(engine, sourceId, stubModel('empty'))).status).toBe('ok');
          } finally {
            engine.executeRaw = origExecuteRaw;
          }

          expect(fired).toBe(1);
          const [uAfter1] = await engine.executeRaw<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, unchangedTarget.slug]);
          const [rAfter1] = await engine.executeRaw<{ deleted: boolean; body: string }>('SELECT deleted_at IS NOT NULL AS deleted, compiled_truth AS body FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, racedTarget.slug]);
          expect(uAfter1?.deleted).toBe(true);
          expect(rAfter1?.deleted).toBe(false);
          expect(rAfter1?.body).toBe(`User edited copy keeping ${WITHDRAWN_MARKER_2}.`);
          // Kept ledger hash must NOT be restamped to the user's edited hash.
          const [keptLedger] = await engine.executeRaw<{ identity_hash: string }>(
            `SELECT i.identity_hash FROM derived_generation_items i JOIN derived_generations g ON g.id = i.generation_id
              WHERE g.source_id = $1 AND g.state = 'live' AND i.item_key = $2`,
            [sourceId, racedTarget.slug],
          );
          expect(keptLedger?.identity_hash).toBe(origLedger!.identity_hash);
          expect(await countExtractAtomsBacklog(engine, sourceId)).toBeGreaterThan(0);

          // Run 2 keeps the user-edited atom protected and settles backlog to 0.
          expect((await runExtract(engine, sourceId, stubModel('empty'))).status).toBe('ok');
          const [rAfter2] = await engine.executeRaw<{ deleted: boolean; body: string }>('SELECT deleted_at IS NOT NULL AS deleted, compiled_truth AS body FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, racedTarget.slug]);
          expect(rAfter2?.deleted).toBe(false);
          expect(rAfter2?.body).toBe(`User edited copy keeping ${WITHDRAWN_MARKER_2}.`);
          expect(await countExtractAtomsBacklog(engine, sourceId)).toBe(0);
        }

        // Case B: Concurrent extractor rewrite (unrecorded derive:atoms update) -> Run 1 defers, Run 2 retires at the fresh identity.
        await setManaged(engine, false);
        const srcExt = await seedSource(engine, false);
        expect((await runExtract(engine, srcExt, stubModel('full'))).status).toBe('ok');
        const extTarget = (await liveAtoms(engine, srcExt)).find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
        await engine.executeRaw('DELETE FROM derived_generations WHERE source_id = $1', [srcExt]);
        await withdrawClaim(engine, srcExt, false);

        const origExecuteRaw = engine.executeRaw;
        let extFired = 0;
        engine.executeRaw = (async function (this: BrainEngine, ...args: Parameters<BrainEngine['executeRaw']>) {
          const rows = await origExecuteRaw.apply(this, args);
          const sql = String(args[0]);
          if (this === engine && !extFired && sql.includes("source_quote_verified' = 'true'") && sql.includes('AS quote')) {
            extFired++;
            await engine.transaction(tx => withWriteTrust(
              tx,
              { tier: 'agent_written', origin: { channel: 'derive:atoms' } },
              () => tx.executeRaw(
                `UPDATE pages SET compiled_truth = $3 WHERE source_id = $1 AND slug = $2`,
                [srcExt, extTarget.slug, `Extractor rewrite still repeating ${WITHDRAWN_MARKER}.`,],
              ),
            ));
          }
          return rows;
        }) as BrainEngine['executeRaw'];

        try {
          expect((await runExtract(engine, srcExt, stubModel('empty'))).status).toBe('ok');
        } finally {
          engine.executeRaw = origExecuteRaw;
        }
        expect(extFired).toBe(1);
        const [eAfter1] = await engine.executeRaw<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id = $1 AND slug = $2', [srcExt, extTarget.slug]);
        expect(eAfter1?.deleted).toBe(false);
        expect(await countExtractAtomsBacklog(engine, srcExt)).toBeGreaterThan(0);

        expect((await runExtract(engine, srcExt, stubModel('empty'))).status).toBe('ok');
        const [eAfter2] = await engine.executeRaw<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id = $1 AND slug = $2', [srcExt, extTarget.slug]);
        expect(eAfter2?.deleted).toBe(true);
        expect(await remoteReadsToken(engine, srcExt, extTarget.slug, WITHDRAWN_MARKER)).toBe(false);
        expect(await countExtractAtomsBacklog(engine, srcExt)).toBe(0);
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('non-empty 3->1 withdrawal bypasses shrink floor without leaking withdrawn quotes (unmanaged + managed, with and without ledger) and retires pre-state touched atoms', async () => {
      const engine = getEngine();
      try {
        for (const managed of [false, true]) {
          for (const dropLedger of [false, true]) {
            await setManaged(engine, managed);
            const sourceId = await seedSource(engine, managed, TWO_WITHDRAWN_BODY);
            const onlyQuotedModel = () => ({
              prompts: [] as string[],
              chat: (async (opts: { messages: Array<{ content: unknown }> }): Promise<ChatResult> => {
                const prompt = JSON.stringify(opts.messages.at(-1)?.content ?? '');
                const atoms = [WITHDRAWN_MARKER, WITHDRAWN_MARKER_2, RETAINED_MARKER]
                  .filter(token => prompt.includes(token))
                  .map(token => ({ title: `Claim ${token}`, body: `Launch review states ${token}.`, atom_type: 'insight', source_quote: token }));
                const text = JSON.stringify(atoms);
                return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
              }) as never,
            });
            expect((await runExtract(engine, sourceId, onlyQuotedModel())).status).toBe('ok');
            const before = await liveAtoms(engine, sourceId);
            expect(before).toHaveLength(3);
            const w1 = before.find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
            const w2 = before.find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER_2)!;
            const kept = before.find(a => a.frontmatter.source_quote === RETAINED_MARKER)!;

            if (dropLedger) {
              await withUnmanagedSql(engine, managed, () => engine.executeRaw('DELETE FROM derived_generations WHERE source_id = $1', [sourceId]));
            }
            await withdrawClaim(engine, sourceId, managed, WITHDRAWN_CLAIM);
            await withdrawClaim(engine, sourceId, managed, WITHDRAWN_CLAIM_2);

            expect((await runExtract(engine, sourceId, onlyQuotedModel())).status).toBe('ok');
            const after = await liveAtoms(engine, sourceId);
            expect(after.map(a => a.slug)).toEqual([kept.slug]);
            expect(await remoteReadsToken(engine, sourceId, w1.slug, WITHDRAWN_MARKER)).toBe(false);
            expect(await remoteReadsToken(engine, sourceId, w2.slug, WITHDRAWN_MARKER_2)).toBe(false);
            expect(await remoteReadsToken(engine, sourceId, kept.slug, RETAINED_MARKER)).toBe(true);
            expect(await countExtractAtomsBacklog(engine, sourceId)).toBe(0);
          }
        }

        // Managed lock-time confirmation race: owner confirms atom after planning and before activation -> not deleted.
        await setManaged(engine, true);
        const srcConfRace = await seedSource(engine, true);
        expect((await runExtract(engine, srcConfRace, stubModel('full'))).status).toBe('ok');
        const confRaceAtom = (await liveAtoms(engine, srcConfRace)).find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
        await withdrawClaim(engine, srcConfRace, true);
        const origSnap = engine.readPageSnapshot;
        let confFired = 0;
        let confSelected = false;
        const origRaw = engine.executeRaw;
        engine.executeRaw = (async function (this: BrainEngine, ...args: Parameters<BrainEngine['executeRaw']>) {
          const rows = await origRaw.apply(this, args);
          if (this === engine && String(args[0]).includes("source_quote_verified' = 'true'") && String(args[0]).includes('AS quote')) confSelected = true;
          return rows;
        }) as BrainEngine['executeRaw'];
        engine.readPageSnapshot = (async function (this: BrainEngine, slug: string, opts?: { sourceId?: string; includeDeleted?: boolean }) {
          const snap = await origSnap.call(this, slug, opts);
          if (this === engine && confSelected && !confFired && slug === confRaceAtom.slug && opts?.includeDeleted === true) {
            confFired++;
            await withUnmanagedSql(engine, true, () => engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw(
              "UPDATE pages SET trust_tier = 'user_confirmed' WHERE source_id = $1 AND slug = $2", [srcConfRace, confRaceAtom.slug],
            ))));
          }
          return snap;
        }) as BrainEngine['readPageSnapshot'];
        try {
          expect((await runExtract(engine, srcConfRace, stubModel('empty'))).status).toBe('ok');
        } finally {
          engine.executeRaw = origRaw;
          engine.readPageSnapshot = origSnap;
        }
        expect(confFired).toBe(1);
        const [confRaceAfter] = await engine.executeRaw<{ deleted: boolean; trust_tier: string }>(
          'SELECT deleted_at IS NOT NULL AS deleted, trust_tier FROM pages WHERE source_id = $1 AND slug = $2',
          [srcConfRace, confRaceAtom.slug],
        );
        expect(confRaceAfter?.deleted).toBe(false);
        expect(confRaceAfter?.trust_tier).toBe('user_confirmed');

        // Pre-state atom whose updated_at was bumped AFTER withdrawal is still rediscovered via created_at and retired.
        await setManaged(engine, false);
        const srcTouched = await seedSource(engine, false);
        expect((await runExtract(engine, srcTouched, stubModel('full'))).status).toBe('ok');
        const touchedAtom = (await liveAtoms(engine, srcTouched)).find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
        await engine.executeRaw('DELETE FROM derived_generations WHERE source_id = $1', [srcTouched]);
        await engine.executeRaw('DELETE FROM extract_atoms_page_state WHERE source_incarnation = (SELECT incarnation FROM sources WHERE id = $1)', [srcTouched]);
        await withdrawClaim(engine, srcTouched, false);
        await engine.executeRaw("UPDATE pages SET updated_at = now() + interval '5 minutes' WHERE source_id = $1 AND slug = $2", [srcTouched, touchedAtom.slug]);
        expect(await countExtractAtomsBacklog(engine, srcTouched)).toBeGreaterThan(0);
        expect((await runExtract(engine, srcTouched, stubModel('empty'))).status).toBe('ok');
        const [touchedAfter] = await engine.executeRaw<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id = $1 AND slug = $2', [srcTouched, touchedAtom.slug]);
        expect(touchedAfter?.deleted).toBe(true);
        expect(await remoteReadsToken(engine, srcTouched, touchedAtom.slug, WITHDRAWN_MARKER)).toBe(false);
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('managed mid-admission race between plan and readPageSnapshot defers without failure strike or deletion', async () => {
      const engine = getEngine();
      try {
        await setManaged(engine, true);
        const sourceId = await seedSource(engine, true);

        expect((await runExtract(engine, sourceId, stubModel('full'))).status).toBe('ok');
        const target = (await liveAtoms(engine, sourceId)).find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER);
        expect(target).toBeDefined();

        await withdrawClaim(engine, sourceId, true);

        const origReadSnapshot = engine.readPageSnapshot;
        let fired = 0;
        let selected = false;
        const origExecuteRaw = engine.executeRaw;
        engine.executeRaw = (async function (this: BrainEngine, ...args: Parameters<BrainEngine['executeRaw']>) {
          const rows = await origExecuteRaw.apply(this, args);
          if (this === engine && String(args[0]).includes("source_quote_verified' = 'true'") && String(args[0]).includes('AS quote')) {
            selected = true;
          }
          return rows;
        }) as BrainEngine['executeRaw'];
        engine.readPageSnapshot = (async function (this: BrainEngine, slug: string, opts?: { sourceId?: string; includeDeleted?: boolean }) {
          if (this === engine && selected && !fired && slug === target!.slug && opts?.includeDeleted === true) {
            fired++;
            await withUnmanagedSql(engine, true, () => origExecuteRaw.call(
              engine,
              `UPDATE pages
                  SET compiled_truth = 'Mid-admission rewrite.',
                      frontmatter = frontmatter - 'source_quote' - 'source_quote_verified'
                WHERE source_id = $1 AND slug = $2`,
              [sourceId, target!.slug],
            ));
          }
          return origReadSnapshot.call(this, slug, opts);
        }) as BrainEngine['readPageSnapshot'];

        let run1: Awaited<ReturnType<typeof runExtract>>;
        try {
          run1 = await runExtract(engine, sourceId, stubModel('empty'));
        } finally {
          engine.executeRaw = origExecuteRaw;
          engine.readPageSnapshot = origReadSnapshot;
        }

        expect(fired).toBe(1);
        expect(run1.status).toBe('ok');
        expect(run1.details?.failures).toEqual([]);

        const [after1] = await engine.executeRaw<{ deleted: boolean; body: string }>(
          'SELECT deleted_at IS NOT NULL AS deleted, compiled_truth AS body FROM pages WHERE source_id = $1 AND slug = $2',
          [sourceId, target!.slug],
        );
        expect(after1?.deleted).toBe(false);
        expect(after1?.body).toBe('Mid-admission rewrite.');

        // Next run settles cleanly with backlog 0.
        expect((await runExtract(engine, sourceId, stubModel('empty'))).status).toBe('ok');
        expect(await countExtractAtomsBacklog(engine, sourceId)).toBe(0);
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('re-extraction keeps a recorded atom retyped by the user to note (unmanaged + managed)', async () => {
      const engine = getEngine();
      try {
        for (const managed of [false, true]) {
          await setManaged(engine, managed);
          const sourceId = await seedSource(engine, managed, TWO_WITHDRAWN_BODY);
          const model = stubModel('full', [WITHDRAWN_MARKER, WITHDRAWN_MARKER_2, RETAINED_MARKER]);
          expect((await runExtract(engine, sourceId, model)).status).toBe('ok');
          const initial = await liveAtoms(engine, sourceId);
          expect(initial.length).toBeGreaterThanOrEqual(3);
          const converted = initial.find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER_2)!;

          await withUnmanagedSql(engine, managed, () => engine.executeRaw(
            `UPDATE pages SET type = 'note', title = 'Personal Note Kept', compiled_truth = 'Owner personal note body.', frontmatter = '{"visibility":"world"}'::jsonb WHERE source_id = $1 AND slug = $2`,
            [sourceId, converted.slug],
          ));

          await withUnmanagedSql(engine, managed, () => importFromContent(
            engine,
            SOURCE_SLUG,
            serializeMarkdown({ visibility: 'world' }, SOURCE_BODY + '\n\nAdditional revision context for retype safety.', '', { type: 'note', title: 'Launch review', tags: [] }),
            { noEmbed: true, forceRechunk: true, sourceId },
          ));
          const res = await runExtract(engine, sourceId, stubModel('full', [WITHDRAWN_MARKER, RETAINED_MARKER]));
          expect(res.status).toBe('ok');
          expect(res.details?.failures).toEqual([]);

          const [noteRow] = await engine.executeRaw<{ type: string; deleted: boolean; body: string; retired_by: string | null }>(
            `SELECT type, deleted_at IS NOT NULL AS deleted, compiled_truth AS body, frontmatter->>'retired_by' AS retired_by FROM pages WHERE source_id = $1 AND slug = $2`,
            [sourceId, converted.slug],
          );
          expect(noteRow).toEqual({ type: 'note', deleted: false, body: 'Owner personal note body.', retired_by: null });
        }
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('unmanaged moved transcript shrink and release-held of shrunk transcript hold succeed without lock conflict', async () => {
      const engine = getEngine();
      await setManaged(engine, false);
      const sourceId = await seedSource(engine, false);
      const corpusDir = mkdtempSync(join(tmpdir(), 'gbrain-awr-tx-'));
      try {
        const subA = join(corpusDir, 'a');
        const subB = join(corpusDir, 'b');
        mkdirSync(subA, { recursive: true });
        mkdirSync(subB, { recursive: true });
        const fileA = join(subA, 'session.txt');
        const fileB = join(subB, 'session.txt');
        const contentV1 = 'Transcript version one discussing alpha, beta, and gamma engineering milestones. '.repeat(8);
        writeFileSync(fileA, contentV1);

        const mkChat = (titles: string[]) => {
          let calls = 0;
          const chat = async (): Promise<ChatResult> => {
            calls++;
            const text = JSON.stringify(titles.map(t => ({ title: t, body: 'Body for ' + t + '.', atom_type: 'insight' })));
            return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
          };
          return { chat, calls: () => calls };
        };

        const c1 = mkChat(['Tx Alpha', 'Tx Beta', 'Tx Gamma']);
        const r1 = await runPhaseExtractAtoms(engine, {
          sourceId, _pages: [], _chat: c1.chat,
          _transcripts: [{ filePath: fileA, content: contentV1, contentHash: sha256(contentV1), root: { path: corpusDir, label: 'corpus' } }],
        });
        expect(r1.status).toBe('ok');
        expect((await liveAtoms(engine, sourceId)).length).toBe(3);

        renameSync(fileA, fileB);
        expect((await runPhaseExtractAtoms(engine, {
          sourceId, _pages: [], _chat: c1.chat,
          _transcripts: [{ filePath: fileB, content: contentV1, contentHash: sha256(contentV1), root: { path: corpusDir, label: 'corpus' } }],
        })).status).toBe('ok');

        const contentV2 = 'Transcript version two discussing alpha and beta milestones after moving folders. '.repeat(8);
        writeFileSync(fileB, contentV2);
        const c2 = mkChat(['Tx Alpha', 'Tx Beta']);
        const r2 = await runPhaseExtractAtoms(engine, {
          sourceId, _pages: [], _chat: c2.chat,
          _transcripts: [{ filePath: fileB, content: contentV2, contentHash: sha256(contentV2), root: { path: corpusDir, label: 'corpus' } }],
        });
        expect(r2.status).toBe('ok');
        expect(r2.details?.failures).toEqual([]);
        const afterMove = await liveAtoms(engine, sourceId);
        expect(afterMove.length).toBe(2);
        expect(afterMove.some(a => a.slug.includes('tx-gamma'))).toBe(false);

        const cRepeat = mkChat(['Tx Alpha', 'Tx Beta']);
        expect((await runPhaseExtractAtoms(engine, {
          sourceId, _pages: [], _chat: cRepeat.chat,
          _transcripts: [{ filePath: fileB, content: contentV2, contentHash: sha256(contentV2), root: { path: corpusDir, label: 'corpus' } }],
        })).status).toBe('ok');
        expect(cRepeat.calls()).toBe(0);

        const fileC = join(subB, 'held-session.txt');
        const heldV1 = 'Held transcript one with four distinct milestones for release verification. '.repeat(8);
        writeFileSync(fileC, heldV1);
        const keyC = { kind: 'atom', sourceId, ownerKey: atomOwnerKey({ kind: 'transcript', transcriptKey: 'corpus/b/held-session.txt' }) };
        const mkItem = (slug: string, title: string) => markdownItem(slug, serializeMarkdown(
          { source_path: fileC, extracted_by: 'extract_atoms-v0.41.2.1', visibility: 'world' }, 'Body ' + title + '.', '', { type: 'atom', title, tags: [] },
        ));
        const init4 = await publishGeneration(engine, atomGenerationAdapter, {
          key: keyC,
          items: [1, 2, 3, 4].map(i => mkItem('atoms/2026-12-22/held-tx-' + i + '-1111111' + i, 'Held Tx ' + i)),
          input: { pin: sha256(heldV1), size: Buffer.byteLength(heldV1) },
          context: { locator: fileC, transcriptInput: { pin: sha256(heldV1), size: Buffer.byteLength(heldV1) } },
          locator: fileC,
        });
        expect(init4.state).toBe('published');
        const heldV2 = 'Held transcript two shrunk to one item for release-held lock check. '.repeat(8);
        writeFileSync(fileC, heldV2);
        const heldOutcome = await publishGeneration(engine, atomGenerationAdapter, {
          key: keyC,
          items: [mkItem('atoms/2026-12-22/held-tx-1-11111111', 'Held Tx 1')],
          input: { pin: sha256(heldV2), size: Buffer.byteLength(heldV2) },
          context: { locator: fileC, transcriptInput: { pin: sha256(heldV2), size: Buffer.byteLength(heldV2) } },
          locator: fileC,
        });
        expect(heldOutcome.state).toBe('held');
        if (heldOutcome.state !== 'held') throw new Error('expected held');

        const released = await publishGeneration(engine, atomGenerationAdapter, {
          key: keyC,
          items: [mkItem('atoms/2026-12-22/held-tx-1-11111111', 'Held Tx 1')],
          release: { holdId: heldOutcome.holdId, reason: 'shrunk' },
          runId: 'release:' + heldOutcome.holdId,
        });
        expect(released.state).toBe('published');
        if (released.state === 'published') expect(released.retired.length).toBe(3);
      } finally {
        rmSync(corpusDir, { recursive: true, force: true });
      }
    }, 120_000);

    test('non-empty rescan protects user_confirmed recorded atoms without shrink-floor bypass and preserves shrink hold for unwithdrawn siblings', async () => {
      const engine = getEngine();
      try {
        for (const managed of [false, true]) {
          await setManaged(engine, managed);
          const sourceId = await seedSource(engine, managed, TWO_WITHDRAWN_BODY);
          const model3 = async (): Promise<ChatResult> => {
            const text = JSON.stringify([
              { title: 'Claim ' + WITHDRAWN_MARKER, body: 'Claim citing ' + WITHDRAWN_MARKER + '.', atom_type: 'insight', source_quote: WITHDRAWN_MARKER },
              { title: 'Claim ' + WITHDRAWN_MARKER_2, body: 'Claim citing ' + WITHDRAWN_MARKER_2 + '.', atom_type: 'insight', source_quote: WITHDRAWN_MARKER_2 },
              { title: 'Claim ' + RETAINED_MARKER, body: 'Claim citing ' + RETAINED_MARKER + '.', atom_type: 'insight', source_quote: RETAINED_MARKER },
            ]);
            return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
          };
          expect((await runExtract(engine, sourceId, { chat: model3, prompts: [] })).status).toBe('ok');
          const initial = await liveAtoms(engine, sourceId);
          expect(initial.length).toBe(3);
          const w1 = initial.find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
          const w2Confirmed = initial.find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER_2)!;
          const kept = initial.find(a => a.frontmatter.source_quote === RETAINED_MARKER)!;

          await withUnmanagedSql(engine, managed, () => engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw(
            "UPDATE pages SET trust_tier = 'user_confirmed' WHERE source_id = $1 AND slug = $2", [sourceId, w2Confirmed.slug],
          ))));
          await withdrawClaim(engine, sourceId, managed, WITHDRAWN_CLAIM);
          await withdrawClaim(engine, sourceId, managed, WITHDRAWN_CLAIM_2);

          const modelKeptOnly = async (): Promise<ChatResult> => {
            const text = JSON.stringify([
              { title: 'Claim ' + RETAINED_MARKER, body: 'Claim citing ' + RETAINED_MARKER + '.', atom_type: 'insight', source_quote: RETAINED_MARKER },
            ]);
            return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
          };
          expect((await runExtract(engine, sourceId, { chat: modelKeptOnly, prompts: [] })).status).toBe('ok');

          const after = await liveAtoms(engine, sourceId);
          expect(after.map(a => a.slug).sort()).toEqual([kept.slug, w2Confirmed.slug].sort());
          expect(await remoteReadsToken(engine, sourceId, w1.slug, WITHDRAWN_MARKER)).toBe(false);
          expect(await remoteReadsToken(engine, sourceId, w2Confirmed.slug, WITHDRAWN_MARKER_2)).toBe(true);

          // 3 atoms where ONLY w1 is withdrawn, w2 is unwithdrawn clean, LLM returns only [kept] (3 -> 1):
          // w1 retires, while unwithdrawn w2 remains protected by the preserved shrink floor (minFloorBase=3).
          const srcFloor = await seedSource(engine, managed, TWO_WITHDRAWN_BODY);
          expect((await runExtract(engine, srcFloor, { chat: model3, prompts: [] })).status).toBe('ok');
          const floorAtoms = await liveAtoms(engine, srcFloor);
          const fW1 = floorAtoms.find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
          const fUnwithdrawn = floorAtoms.find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER_2)!;
          const fKept = floorAtoms.find(a => a.frontmatter.source_quote === RETAINED_MARKER)!;
          await withdrawClaim(engine, srcFloor, managed, WITHDRAWN_CLAIM);
          expect((await runExtract(engine, srcFloor, { chat: modelKeptOnly, prompts: [] })).status).toBe('ok');
          const floorAfter = await liveAtoms(engine, srcFloor);
          expect(floorAfter.map(a => a.slug).sort()).toEqual([fKept.slug, fUnwithdrawn.slug].sort());
          expect(await remoteReadsToken(engine, srcFloor, fW1.slug, WITHDRAWN_MARKER)).toBe(false);
        }
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('withdrawal retirement fences against stale source revision when origin changes during inference (unmanaged + managed)', async () => {
      const engine = getEngine();
      try {
        for (const managed of [false, true]) {
          await setManaged(engine, managed);
          const sourceId = await seedSource(engine, managed);
          expect((await runExtract(engine, sourceId, stubModel('full'))).status).toBe('ok');
          const target = (await liveAtoms(engine, sourceId)).find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
          await withdrawClaim(engine, sourceId, managed);

          let editedDuringChat = false;
          const racingChat = async (): Promise<ChatResult> => {
            if (!editedDuringChat) {
              editedDuringChat = true;
              await withUnmanagedSql(engine, managed, () => importFromContent(
                engine,
                SOURCE_SLUG,
                serializeMarkdown({ visibility: 'world' }, BASE_PROSE + '\n\nRestored claim: ' + WITHDRAWN_MARKER + ' is active again in revision 2.', '', { type: 'note', title: 'Launch review', tags: [] }),
                { noEmbed: true, forceRechunk: true, sourceId },
              ));
            }
            return { text: '[]', blocks: [{ type: 'text', text: '[]' }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
          };
          expect((await runExtract(engine, sourceId, { chat: racingChat, prompts: [] })).status).toBe('ok');
          expect(editedDuringChat).toBe(true);

          const [row] = await engine.executeRaw<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, target.slug]);
          expect(row?.deleted).toBe(false);
        }
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('held pages reach checkHeldPageWithdrawals via real discovery (retire, skip+re-settle, defer) and held slug-reusing proposals still retire withdrawn quotes', async () => {
      const engine = getEngine();
      await setManaged(engine, false);

      const srcHeld = await seedSource(engine, false, TWO_WITHDRAWN_BODY);
      const model3 = async (): Promise<ChatResult> => {
        const text = JSON.stringify([
          { title: 'Claim ' + WITHDRAWN_MARKER, body: 'Claim citing ' + WITHDRAWN_MARKER + '.', atom_type: 'insight', source_quote: WITHDRAWN_MARKER },
          { title: 'Claim ' + WITHDRAWN_MARKER_2, body: 'Claim citing ' + WITHDRAWN_MARKER_2 + '.', atom_type: 'insight', source_quote: WITHDRAWN_MARKER_2 },
          { title: 'Claim ' + RETAINED_MARKER, body: 'Claim citing ' + RETAINED_MARKER + '.', atom_type: 'insight', source_quote: RETAINED_MARKER },
        ]);
        return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
      };
      expect((await runExtract(engine, srcHeld, { chat: model3, prompts: [] })).status).toBe('ok');
      const atoms3 = await liveAtoms(engine, srcHeld);
      const w1 = atoms3.find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
      const w2 = atoms3.find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER_2)!;
      const kept = atoms3.find(a => a.frontmatter.source_quote === RETAINED_MARKER)!;

      await importFromContent(
        engine, SOURCE_SLUG,
        serializeMarkdown({ visibility: 'world' }, TWO_WITHDRAWN_BODY + '\n\nMinor edit causing shrink hold.', '', { type: 'note', title: 'Launch review', tags: [] }),
        { noEmbed: true, forceRechunk: true, sourceId: srcHeld },
      );
      const model1Kept = async (): Promise<ChatResult> => {
        const text = JSON.stringify([{ title: 'Claim ' + RETAINED_MARKER, body: 'Claim citing ' + RETAINED_MARKER + '.', atom_type: 'insight', source_quote: RETAINED_MARKER }]);
        return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
      };
      expect((await runExtract(engine, srcHeld, { chat: model1Kept, prompts: [] })).status).toBe('ok');
      expect(await countExtractAtomsBacklog(engine, srcHeld)).toBe(0);

      // Withdraw w1 WITHOUT changing page revision -> real discovery reaches checkHeldPageWithdrawals and retires w1.
      await withdrawClaim(engine, srcHeld, false, WITHDRAWN_CLAIM);
      expect(await countExtractAtomsBacklog(engine, srcHeld)).toBe(1);
      expect((await runExtract(engine, srcHeld, { chat: model1Kept, prompts: [] })).status).toBe('ok');
      expect(await remoteReadsToken(engine, srcHeld, w1.slug, WITHDRAWN_MARKER)).toBe(false);
      expect(await remoteReadsToken(engine, srcHeld, w2.slug, WITHDRAWN_MARKER_2)).toBe(true);
      expect(await remoteReadsToken(engine, srcHeld, kept.slug, RETAINED_MARKER)).toBe(true);

      // Held page where withdrawal only matches a user_confirmed atom -> skip + touch updated_at -> backlog returns to 0 with 0 LLM calls.
      const srcSkip = await seedSource(engine, false, TWO_WITHDRAWN_BODY);
      expect((await runExtract(engine, srcSkip, { chat: model3, prompts: [] })).status).toBe('ok');
      const skipAtoms = await liveAtoms(engine, srcSkip);
      const skipW1 = skipAtoms.find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
      await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw(
        "UPDATE pages SET trust_tier = 'user_confirmed' WHERE source_id = $1 AND slug = $2", [srcSkip, skipW1.slug],
      )));
      await importFromContent(
        engine, SOURCE_SLUG,
        serializeMarkdown({ visibility: 'world' }, TWO_WITHDRAWN_BODY + '\n\nMinor edit for held skip.', '', { type: 'note', title: 'Launch review', tags: [] }),
        { noEmbed: true, forceRechunk: true, sourceId: srcSkip },
      );
      expect((await runExtract(engine, srcSkip, { chat: model1Kept, prompts: [] })).status).toBe('ok');
      expect(await countExtractAtomsBacklog(engine, srcSkip)).toBe(0);
      await withdrawClaim(engine, srcSkip, false, WITHDRAWN_CLAIM);
      expect(await countExtractAtomsBacklog(engine, srcSkip)).toBe(1);
      let llmCallsAfterSkip = 0;
      const countingChat = async (): Promise<ChatResult> => { llmCallsAfterSkip++; return model1Kept(); };
      expect((await runExtract(engine, srcSkip, { chat: countingChat, prompts: [] })).status).toBe('ok');
      expect(llmCallsAfterSkip).toBe(0);
      expect(await countExtractAtomsBacklog(engine, srcSkip)).toBe(0);
      expect(await remoteReadsToken(engine, srcSkip, skipW1.slug, WITHDRAWN_MARKER)).toBe(true);

      // Held page where candidate changes between selection and lock -> defer keeps atom live and leaves backlog = 1.
      const srcDefer = await seedSource(engine, false, TWO_WITHDRAWN_BODY);
      expect((await runExtract(engine, srcDefer, { chat: model3, prompts: [] })).status).toBe('ok');
      const deferW1 = (await liveAtoms(engine, srcDefer)).find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
      await importFromContent(
        engine, SOURCE_SLUG,
        serializeMarkdown({ visibility: 'world' }, TWO_WITHDRAWN_BODY + '\n\nMinor edit for held defer.', '', { type: 'note', title: 'Launch review', tags: [] }),
        { noEmbed: true, forceRechunk: true, sourceId: srcDefer },
      );
      expect((await runExtract(engine, srcDefer, { chat: model1Kept, prompts: [] })).status).toBe('ok');
      await withdrawClaim(engine, srcDefer, false, WITHDRAWN_CLAIM);
      const origRawDefer = engine.executeRaw;
      let deferRaceFired = 0;
      engine.executeRaw = (async function (this: BrainEngine, ...args: Parameters<BrainEngine['executeRaw']>) {
        const rows = await origRawDefer.apply(this, args);
        if (this === engine && !deferRaceFired && String(args[0]).includes("source_quote_verified' = 'true'") && String(args[0]).includes('AS quote')) {
          deferRaceFired++;
          await origRawDefer.call(engine, "UPDATE pages SET compiled_truth = 'Concurrent held-page edit.' WHERE source_id = $1 AND slug = $2", [srcDefer, deferW1.slug]);
        }
        return rows;
      }) as BrainEngine['executeRaw'];
      try {
        expect((await runExtract(engine, srcDefer, { chat: countingChat, prompts: [] })).status).toBe('ok');
      } finally {
        engine.executeRaw = origRawDefer;
      }
      expect(deferRaceFired).toBe(1);
      expect(await countExtractAtomsBacklog(engine, srcDefer)).toBe(1);
      const [deferRow] = await engine.executeRaw<{ deleted: boolean; body: string }>('SELECT deleted_at IS NOT NULL AS deleted, compiled_truth AS body FROM pages WHERE source_id = $1 AND slug = $2', [srcDefer, deferW1.slug]);
      expect(deferRow).toEqual({ deleted: false, body: 'Concurrent held-page edit.' });

      // Shrunk proposal reusing the withdrawn atom's own slug is held shrunk, yet post-hold retirement still removes the withdrawn atom.
      const srcReuse = await seedSource(engine, false, TWO_WITHDRAWN_BODY);
      expect((await runExtract(engine, srcReuse, { chat: model3, prompts: [] })).status).toBe('ok');
      const reuseW1 = (await liveAtoms(engine, srcReuse)).find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
      await withdrawClaim(engine, srcReuse, false, WITHDRAWN_CLAIM);
      const modelReuseSlug = async (): Promise<ChatResult> => {
        const text = JSON.stringify([
          { title: 'Claim ' + WITHDRAWN_MARKER, body: 'Replacement insight reusing the same title with retained quote.', atom_type: 'insight', source_quote: RETAINED_MARKER },
        ]);
        return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
      };
      expect((await runExtract(engine, srcReuse, { chat: modelReuseSlug, prompts: [] })).status).toBe('ok');
      expect(await remoteReadsToken(engine, srcReuse, reuseW1.slug, WITHDRAWN_MARKER)).toBe(false);
    }, 120_000);

    test('managed recovery settles pending automatic delete when atom becomes protected outside pageIdentityHash without stalling other origins', async () => {
      const engine = getEngine();
      try {
        await setManaged(engine, true);
        const sourceId = await seedSource(engine, true);
        expect((await runExtract(engine, sourceId, stubModel('full'))).status).toBe('ok');
        const target = (await liveAtoms(engine, sourceId)).find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
        await withdrawClaim(engine, sourceId, true);

        installFaultHook((point, detail) => {
          if (point === 'generation:member' && detail.sourceId === sourceId) throw new Error('simulated post-activation member crash');
        });
        try {
          await runExtract(engine, sourceId, stubModel('empty'));
        } catch {
          // Expected fault on member execution.
        } finally {
          installFaultHook(undefined);
        }
        const [pendingBefore] = await engine.executeRaw<{ n: string }>(
          `SELECT count(*)::text AS n FROM derived_generation_items i JOIN derived_generations g ON g.id = i.generation_id WHERE g.source_id = $1 AND g.state = 'live' AND i.item_key = $2 AND i.pending`,
          [sourceId, target.slug],
        );
        expect(Number(pendingBefore?.n)).toBe(1);

        // Protect via trust_tier='user_confirmed' (does not change pageIdentityHash).
        await withUnmanagedSql(engine, true, () => engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw(
          "UPDATE pages SET trust_tier = 'user_confirmed' WHERE source_id = $1 AND slug = $2", [sourceId, target.slug],
        ))));

        const secondSlug = 'notes/acme-example-second-origin';
        await withUnmanagedSql(engine, true, () => importFromContent(
          engine, secondSlug,
          serializeMarkdown({ visibility: 'world' }, BASE_PROSE + '\n\nSecond origin body with ' + RETAINED_MARKER + '.', '', { type: 'note', title: 'Second origin', tags: [] }),
          { noEmbed: true, forceRechunk: true, sourceId },
        ));
        const res = await runExtract(engine, sourceId, stubModel('full', [RETAINED_MARKER]));
        expect(res.status).toBe('ok');

        const [targetAfter] = await engine.executeRaw<{ deleted: boolean; trust_tier: string }>(
          'SELECT deleted_at IS NOT NULL AS deleted, trust_tier FROM pages WHERE source_id = $1 AND slug = $2',
          [sourceId, target.slug],
        );
        expect(targetAfter).toEqual({ deleted: false, trust_tier: 'user_confirmed' });
        const [pendingAfter] = await engine.executeRaw<{ n: string }>(
          `SELECT count(*)::text AS n FROM derived_generation_items i JOIN derived_generations g ON g.id = i.generation_id WHERE g.source_id = $1 AND g.state = 'live' AND i.item_key = $2 AND i.pending`,
          [sourceId, target.slug],
        );
        expect(Number(pendingAfter?.n)).toBe(0);
        const secondAtoms = (await liveAtoms(engine, sourceId)).filter(a => a.frontmatter.source_slug === secondSlug);
        expect(secondAtoms.length).toBeGreaterThan(0);
      } finally {
        installFaultHook(undefined);
        await setManaged(engine, false);
      }
    }, 120_000);

    test('repeated title never overwrites a user-edited extracted atom and B->C->B unattributed version history never qualifies as extractor evidence', async () => {
      const engine = getEngine();
      await setManaged(engine, false);

      const srcEdit = await seedSource(engine, false, TWO_WITHDRAWN_BODY);
      const model3 = async (): Promise<ChatResult> => {
        const text = JSON.stringify([
          { title: 'Shared Insight Title', body: 'Original extracted body citing ' + WITHDRAWN_MARKER + '.', atom_type: 'insight', source_quote: WITHDRAWN_MARKER },
          { title: 'Claim ' + WITHDRAWN_MARKER_2, body: 'Claim citing ' + WITHDRAWN_MARKER_2 + '.', atom_type: 'insight', source_quote: WITHDRAWN_MARKER_2 },
          { title: 'Claim ' + RETAINED_MARKER, body: 'Claim citing ' + RETAINED_MARKER + '.', atom_type: 'insight', source_quote: RETAINED_MARKER },
        ]);
        return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
      };
      expect((await runExtract(engine, srcEdit, { chat: model3, prompts: [] })).status).toBe('ok');
      const editedAtom = (await liveAtoms(engine, srcEdit)).find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
      const ownerBody = 'Owner hand-edited body that must never be overwritten.';
      await engine.executeRaw('UPDATE pages SET compiled_truth = $3 WHERE source_id = $1 AND slug = $2', [srcEdit, editedAtom.slug, ownerBody]);

      await withdrawClaim(engine, srcEdit, false, WITHDRAWN_CLAIM);
      await withdrawClaim(engine, srcEdit, false, WITHDRAWN_CLAIM_2);
      const modelSameTitle = async (): Promise<ChatResult> => {
        const text = JSON.stringify([
          { title: 'Shared Insight Title', body: 'Fresh insight with retained quote ' + RETAINED_MARKER + '.', atom_type: 'insight', source_quote: RETAINED_MARKER },
          { title: 'Claim ' + RETAINED_MARKER, body: 'Retained insight ' + RETAINED_MARKER + '.', atom_type: 'insight', source_quote: RETAINED_MARKER },
        ]);
        return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
      };
      expect((await runExtract(engine, srcEdit, { chat: modelSameTitle, prompts: [] })).status).toBe('ok');

      const [keptEdited] = await engine.executeRaw<{ deleted: boolean; body: string }>(
        'SELECT deleted_at IS NOT NULL AS deleted, compiled_truth AS body FROM pages WHERE source_id = $1 AND slug = $2',
        [srcEdit, editedAtom.slug],
      );
      expect(keptEdited).toEqual({ deleted: false, body: ownerBody });
      const liveAfterEdit = await liveAtoms(engine, srcEdit);
      expect(liveAfterEdit.some(a => a.slug !== editedAtom.slug && a.body.includes('Fresh insight with retained quote'))).toBe(true);

      // User hand-written atom copying extractor frontmatter and edited B -> C -> B (unattributed page_versions) stays live.
      const srcBcb = await seedSource(engine, false);
      const handSlug = 'atoms/hand-bcb-unattributed-example';
      const fm = {
        source_slug: SOURCE_SLUG,
        source_quote: WITHDRAWN_MARKER,
        source_quote_verified: true,
        extracted_by: 'extract_atoms-v0.41.2.1',
        visibility: 'world',
      };
      const bodyB = 'Hand-written version B citing ' + WITHDRAWN_MARKER + '.';
      const bodyC = 'Hand-written version C citing ' + WITHDRAWN_MARKER + '.';
      await importFromContent(engine, handSlug, serializeMarkdown(fm, bodyB, '', { type: 'atom', title: 'Hand BCB', tags: [] }), { noEmbed: true, forceRechunk: true, sourceId: srcBcb });
      await engine.createVersion(handSlug, { sourceId: srcBcb });
      await importFromContent(engine, handSlug, serializeMarkdown(fm, bodyC, '', { type: 'atom', title: 'Hand BCB', tags: [] }), { noEmbed: true, forceRechunk: true, sourceId: srcBcb });
      await engine.createVersion(handSlug, { sourceId: srcBcb });
      await importFromContent(engine, handSlug, serializeMarkdown(fm, bodyB, '', { type: 'atom', title: 'Hand BCB', tags: [] }), { noEmbed: true, forceRechunk: true, sourceId: srcBcb });

      await withdrawClaim(engine, srcBcb, false);
      expect((await runExtract(engine, srcBcb, stubModel('empty'))).status).toBe('ok');
      const [bcbAfter] = await engine.executeRaw<{ deleted: boolean; body: string }>(
        'SELECT deleted_at IS NOT NULL AS deleted, compiled_truth AS body FROM pages WHERE source_id = $1 AND slug = $2',
        [srcBcb, handSlug],
      );
      expect(bcbAfter).toEqual({ deleted: false, body: bodyB });
    }, 120_000);

    test('real-path pre-ledger unrecorded gbrain atom (no table edits) retires via forgetFactInFence and stops remote readability', async () => {
      const engine = getEngine();
      try {
        await setManaged(engine, false);
        for (const variant of ['single-write-empty', 'single-write-full', 'twice-written-empty'] as const) {
          const sourceId = `awr-real-${++seq}`;
          await engine.executeRaw('INSERT INTO sources(id, name) VALUES($1, $1)', [sourceId]);
          const sourceMd = serializeMarkdown(
            { visibility: 'world' },
            BASE_PROSE,
            '',
            { type: 'note', title: 'Launch review', tags: [] },
          );
          const imported = await importFromContent(engine, SOURCE_SLUG, sourceMd, { sourceId, noEmbed: true, forceRechunk: true });
          expect(imported.status).not.toBe('error');
          const rem1 = await dispatchToolCall(
            engine,
            'remember',
            { fact: WITHDRAWN_CLAIM, entity: SOURCE_SLUG, visibility: 'world', provenance: 'owner session', content_origin: 'user_said' },
            { remote: false, sourceId },
          );
          expect(rem1.isError).not.toBe(true);
          const rem2 = await dispatchToolCall(
            engine,
            'remember',
            { fact: RETAINED_CLAIM, entity: SOURCE_SLUG, visibility: 'world', provenance: 'owner session', content_origin: 'user_said' },
            { remote: false, sourceId },
          );
          expect(rem2.isError).not.toBe(true);

          // Create an unrecorded pre-ledger gbrain atom through the real pre-v265 extractor write path
          // (withWriteTrust derive:atoms + importFromContent + derived_from link; no raw SQL edits to pages or derived_generations).
          const [srcRow] = await engine.executeRaw<{ content_hash: string }>(
            'SELECT content_hash FROM pages WHERE source_id = $1 AND slug = $2',
            [sourceId, SOURCE_SLUG],
          );
          const atomSlug = `atoms/2026-01-01/pre-ledger-claim-${variant}`;
          const writeLegacyAtom = async (body: string) => {
            await engine.transaction(tx => withWriteTrust(
              tx,
              { tier: 'agent_written', origin: { channel: 'derive:atoms' } },
              async () => {
                const atomMd = serializeMarkdown(
                  {
                    atom_type: 'insight',
                    source_slug: SOURCE_SLUG,
                    source_hash: srcRow!.content_hash.slice(0, 16),
                    source_quote: WITHDRAWN_MARKER,
                    source_quote_verified: true,
                    extracted_by: 'extract_atoms-v0.49.0.0',
                    visibility: 'world',
                  },
                  body,
                  '',
                  { type: 'atom', title: `Pre-ledger claim ${variant}`, tags: [] },
                );
                const r = await importFromContent(tx, atomSlug, atomMd, { sourceId, noEmbed: true, forceRechunk: true });
                expect(r.status).not.toBe('error');
                await tx.addLinksBatch([{ from_slug: SOURCE_SLUG, to_slug: atomSlug, link_type: 'derived_from', context: 'extracted atom', from_source_id: sourceId, to_source_id: sourceId }]);
              },
            ));
          };

          await writeLegacyAtom(`Older release extracted ${WITHDRAWN_MARKER}.`);
          if (variant === 'twice-written-empty') {
            await engine.transaction(tx => withWriteTrust(
              tx,
              { tier: 'agent_written', origin: { channel: 'derive:atoms' } },
              () => tx.createVersion(atomSlug, { sourceId }),
            ));
            await writeLegacyAtom(`Older release re-extracted ${WITHDRAWN_MARKER}.`);
          }

          // Confirm zero derived_generations rows and zero extract_atoms_page_state rows exist naturally (never deleted by SQL).
          const [genCount] = await engine.executeRaw<{ n: string }>(
            'SELECT count(*)::text AS n FROM derived_generations WHERE source_id = $1',
            [sourceId],
          );
          expect(Number(genCount?.n)).toBe(0);
          const [stateCount] = await engine.executeRaw<{ n: string }>(
            'SELECT count(*)::text AS n FROM extract_atoms_page_state WHERE source_incarnation = (SELECT incarnation FROM sources WHERE id = $1)',
            [sourceId],
          );
          expect(Number(stateCount?.n)).toBe(0);
          expect(await remoteReadsToken(engine, sourceId, atomSlug)).toBe(true);

          // Real withdrawal through forgetFactInFence (populates fact_withdrawals via recordFactWithdrawal + strikes fence row).
          const [factRow] = await engine.executeRaw<{ id: number }>(
            'SELECT id FROM facts WHERE source_id = $1 AND entity_slug = $2 AND fact = $3 AND expired_at IS NULL',
            [sourceId, SOURCE_SLUG, WITHDRAWN_CLAIM],
          );
          expect(factRow).toBeDefined();
          const forgot = await forgetFactInFence(engine, factRow!.id, { sourceId, reason: 'withdrawn real path' });
          expect(forgot.ok).toBe(true);

          const mode = variant === 'single-write-full' ? 'full' : 'empty';
          const rescan = await runExtract(engine, sourceId, stubModel(mode));
          expect(rescan.status).toBe('ok');

          expect(await remoteReadsToken(engine, sourceId, atomSlug), variant).toBe(false);
          const [after] = await engine.executeRaw<{ deleted: boolean }>(
            'SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id = $1 AND slug = $2',
            [sourceId, atomSlug],
          );
          expect(after?.deleted, variant).toBe(true);
          expect(await countExtractAtomsBacklog(engine, sourceId), variant).toBe(0);
        }
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('machine-derived timeline projections and filed facts never block auto-retirement, while operator/user facts and timeline entries still protect', async () => {
      const engine = getEngine();
      try {
        for (const managed of [false, true]) {
          await setManaged(engine, managed);
          const sourceId = await seedSource(engine, managed, TWO_WITHDRAWN_BODY);
          const modelDated = async (): Promise<ChatResult> => {
            const text = JSON.stringify([
              {
                title: 'Dated Machine Atom',
                body: `- **2026-01-05** | Launch log — Verified release milestone citing ${WITHDRAWN_MARKER}.`,
                atom_type: 'insight',
                source_quote: WITHDRAWN_MARKER,
              },
              {
                title: 'Operator Protected Fact Atom',
                body: `Claim carrying ${WITHDRAWN_MARKER_2}.`,
                atom_type: 'insight',
                source_quote: WITHDRAWN_MARKER_2,
              },
              {
                title: 'Operator Protected Timeline Atom',
                body: `Second claim carrying ${WITHDRAWN_MARKER_2}.`,
                atom_type: 'insight',
                source_quote: WITHDRAWN_MARKER_2,
              },
            ]);
            return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
          };
          expect((await runExtract(engine, sourceId, { chat: modelDated })).status).toBe('ok');
          const atoms = await liveAtoms(engine, sourceId);
          const datedAtom = atoms.find(a => a.body.includes(WITHDRAWN_MARKER))!;
          const opFactAtom = atoms.find(a => a.body.startsWith('Claim carrying'))!;
          const opTlAtom = atoms.find(a => a.body.startsWith('Second claim carrying'))!;
          expect(datedAtom && opFactAtom && opTlAtom).toBeTruthy();

          // Real stale-link drain projects a timeline_entries row onto datedAtom from its dated bullet.
          await extractManagedStaleLinks(engine, { sourceId, slugs: [datedAtom.slug], mentions: false, backlog: false });

          // Also attach a machine-derived facts row on datedAtom, and operator/user-authored rows on the two protected atoms.
          await withUnmanagedSql(engine, managed, async () => {
            const [datedRow] = await engine.executeRaw<{ id: number }>(
              'SELECT id FROM pages WHERE source_id = $1 AND slug = $2',
              [sourceId, datedAtom.slug],
            );
            const [tlCheck] = await engine.executeRaw<{ n: string }>(
              'SELECT count(*)::text AS n FROM timeline_entries WHERE page_id = $1 AND event_page_id IS NULL',
              [datedRow!.id],
            );
            expect(Number(tlCheck?.n)).toBeGreaterThan(0);

            await engine.transaction(tx => withWriteTrust(
              tx,
              { tier: 'agent_written', origin: { channel: 'derive:facts_fence' } },
              () => tx.executeRaw(
                `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source)
                 VALUES ($1, $2, 'Machine derived projection', 'fact', 'world', 'derive:facts_fence')`,
                [sourceId, datedAtom.slug],
              ),
            ));
            await engine.transaction(tx => withWriteTrust(
              tx,
              { tier: 'operator_curated', origin: { channel: 'cli:remember' } },
              () => tx.executeRaw(
                `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source)
                 VALUES ($1, $2, 'Owner confirmed note on atom', 'fact', 'world', 'cli:remember')`,
                [sourceId, opFactAtom.slug],
              ),
            ));
            const [opTlPage] = await engine.executeRaw<{ id: number }>(
              'SELECT id FROM pages WHERE source_id = $1 AND slug = $2',
              [sourceId, opTlAtom.slug],
            );
            await engine.transaction(tx => withWriteTrust(
              tx,
              { tier: 'operator_curated', origin: { channel: 'cli:timeline' } },
              () => tx.executeRaw(
                `INSERT INTO timeline_entries (page_id, date, source, summary, detail)
                 VALUES ($1, '2026-01-06', 'owner', 'Owner timeline entry', '')`,
                [opTlPage!.id],
              ),
            ));
          });

          await withdrawClaim(engine, sourceId, managed, WITHDRAWN_CLAIM);
          await withdrawClaim(engine, sourceId, managed, WITHDRAWN_CLAIM_2);
          expect((await runExtract(engine, sourceId, stubModel('empty'))).status).toBe('ok');

          const rows = await engine.executeRaw<{ slug: string; deleted: boolean }>(
            'SELECT slug, deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id = $1 AND slug = ANY($2::text[])',
            [sourceId, [datedAtom.slug, opFactAtom.slug, opTlAtom.slug]],
          );
          const bySlug = new Map(rows.map(r => [r.slug, r.deleted]));
          expect(bySlug.get(datedAtom.slug), `managed=${managed} datedAtom`).toBe(true);
          expect(await remoteReadsToken(engine, sourceId, datedAtom.slug, WITHDRAWN_MARKER), `managed=${managed} datedAtom remote`).toBe(false);
          expect(bySlug.get(opFactAtom.slug), `managed=${managed} opFactAtom`).toBe(false);
          expect(bySlug.get(opTlAtom.slug), `managed=${managed} opTlAtom`).toBe(false);
          expect(await countExtractAtomsBacklog(engine, sourceId), `managed=${managed} backlog`).toBe(0);
        }
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('visibility repair (withTrustKeep / importAtRevision) does not block retirement on empty or full rescan, while owner visibility or body edits stay protected', async () => {
      const engine = getEngine();
      try {
        for (const mode of ['empty', 'full'] as const) {
          await setManaged(engine, false);
          const sourceId = await seedSource(engine, false, TWO_WITHDRAWN_BODY);
          const model4 = async (opts: { messages: Array<{ content: unknown }> }): Promise<ChatResult> => {
            const last = opts.messages.at(-1);
            const prompt = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');
            const list = [
              ...(prompt.includes(WITHDRAWN_MARKER) ? [
                { title: 'Claim ' + WITHDRAWN_MARKER, body: 'Launch review states ' + WITHDRAWN_MARKER + '.', atom_type: 'insight', source_quote: WITHDRAWN_MARKER },
                { title: 'Owner Private ' + WITHDRAWN_MARKER, body: 'Second note on ' + WITHDRAWN_MARKER + '.', atom_type: 'insight', source_quote: WITHDRAWN_MARKER },
              ] : []),
              ...(prompt.includes(WITHDRAWN_MARKER_2) ? [
                { title: 'Claim ' + WITHDRAWN_MARKER_2, body: 'Launch review states ' + WITHDRAWN_MARKER_2 + '.', atom_type: 'insight', source_quote: WITHDRAWN_MARKER_2 },
              ] : []),
              ...(prompt.includes(RETAINED_MARKER) ? [
                { title: 'Claim ' + RETAINED_MARKER, body: 'Launch review states ' + RETAINED_MARKER + '.', atom_type: 'insight', source_quote: RETAINED_MARKER },
              ] : []),
            ];
            const text = JSON.stringify(list);
            return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
          };
          expect((await runExtract(engine, sourceId, { prompts: [], chat: model4 })).status).toBe('ok');
          const atoms = await liveAtoms(engine, sourceId);
          const repaired = atoms.find(a => a.slug.includes('claim-canarywithdrawnclaim'))!;
          const ownerPrivate = atoms.find(a => a.slug.includes('owner-private-canarywithdrawnclaim'))!;
          const bodyEdited = atoms.find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER_2)!;
          expect(repaired && ownerPrivate && bodyEdited).toBeTruthy();

          // Stamp visibility via the real repair visibility path (importAtRevision -> withTrustKeep), changing content_hash
          // while keeping write_origin = derive:atoms.
          const repSnap = await engine.readPageSnapshot(repaired.slug, { sourceId });
          expect(repSnap).not.toBeNull();
          const repairedMd = serializeMarkdown(
            { ...repSnap!.page.frontmatter, visibility: 'private' },
            repSnap!.page.compiled_truth,
            repSnap!.page.timeline ?? '',
            { type: repSnap!.page.type, title: repSnap!.page.title, tags: repSnap!.tags },
          );
          const nextRev = await importAtRevision(
            engine,
            { source_id: sourceId, slug: repaired.slug },
            repSnap!.revision,
            repairedMd,
            false,
            'repair visibility',
          );
          expect(nextRev).not.toBeNull();

          // Owner marks an extracted atom private directly (unmanaged importFromContent, no withTrustKeep): clears derive:atoms write_origin and stays protected.
          const ownerSnap = await engine.readPageSnapshot(ownerPrivate.slug, { sourceId });
          expect(ownerSnap).not.toBeNull();
          await importFromContent(
            engine,
            ownerPrivate.slug,
            serializeMarkdown(
              { ...ownerSnap!.page.frontmatter, visibility: 'private' },
              ownerSnap!.page.compiled_truth,
              ownerSnap!.page.timeline ?? '',
              { type: ownerSnap!.page.type, title: ownerSnap!.page.title, tags: ownerSnap!.tags },
            ),
            { sourceId, noEmbed: true },
          );

          // Real body edit (keeps write_origin via withTrustKeep to isolate identity check from origin check).
          const editSnap = await engine.readPageSnapshot(bodyEdited.slug, { sourceId });
          expect(editSnap).not.toBeNull();
          const editedBody = `Owner edited prose referencing ${WITHDRAWN_MARKER_2}.`;
          const editedMd = serializeMarkdown(
            { ...editSnap!.page.frontmatter, visibility: 'private' },
            editedBody,
            editSnap!.page.timeline ?? '',
            { type: editSnap!.page.type, title: editSnap!.page.title, tags: editSnap!.tags },
          );
          const editRev = await importAtRevision(
            engine,
            { source_id: sourceId, slug: bodyEdited.slug },
            editSnap!.revision,
            editedMd,
            false,
            'repair visibility',
          );
          expect(editRev).not.toBeNull();

          await withdrawClaim(engine, sourceId, false, WITHDRAWN_CLAIM);
          await withdrawClaim(engine, sourceId, false, WITHDRAWN_CLAIM_2);
          expect((await runExtract(engine, sourceId, stubModel(mode, [WITHDRAWN_MARKER, WITHDRAWN_MARKER_2, RETAINED_MARKER]))).status).toBe('ok');

          const rows = await engine.executeRaw<{ slug: string; deleted: boolean; body: string }>(
            'SELECT slug, deleted_at IS NOT NULL AS deleted, compiled_truth AS body FROM pages WHERE source_id = $1 AND slug = ANY($2::text[])',
            [sourceId, [repaired.slug, ownerPrivate.slug, bodyEdited.slug]],
          );
          const bySlug = new Map(rows.map(r => [r.slug, r]));
          expect(bySlug.get(repaired.slug)?.deleted, mode).toBe(true);
          expect(await remoteReadsToken(engine, sourceId, repaired.slug, WITHDRAWN_MARKER), mode).toBe(false);
          expect(bySlug.get(ownerPrivate.slug)?.deleted, mode).toBe(false);
          expect(bySlug.get(bodyEdited.slug)?.deleted, mode).toBe(false);
          expect(bySlug.get(bodyEdited.slug)?.body, mode).toBe(editedBody);
          expect(await countExtractAtomsBacklog(engine, sourceId), mode).toBe(0);
        }
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('ordinary non-withdrawal rescan never adopts or retires an unattributed (NULL write_origin) B->C->B atom', async () => {
      const engine = getEngine();
      try {
        for (const managed of [false, true]) {
          await setManaged(engine, managed);
          const sourceId = await seedSource(engine, managed);
          const handSlug = `atoms/hand-ordinary-bcb-${managed ? 'm' : 'u'}`;
          const fm = {
            source_slug: SOURCE_SLUG,
            extracted_by: 'extract_atoms-v0.41.2.1',
            visibility: 'world',
          };
          const bodyB = 'Hand-authored atom version B without derive:atoms write_origin.';
          const bodyC = 'Hand-authored atom version C without derive:atoms write_origin.';
          await withUnmanagedSql(engine, managed, async () => {
            await importFromContent(engine, handSlug, serializeMarkdown(fm, bodyB, '', { type: 'atom', title: 'Hand Ordinary BCB', tags: [] }), { noEmbed: true, forceRechunk: true, sourceId });
            await engine.createVersion(handSlug, { sourceId });
            await importFromContent(engine, handSlug, serializeMarkdown(fm, bodyC, '', { type: 'atom', title: 'Hand Ordinary BCB', tags: [] }), { noEmbed: true, forceRechunk: true, sourceId });
            await engine.createVersion(handSlug, { sourceId });
            await importFromContent(engine, handSlug, serializeMarkdown(fm, bodyB, '', { type: 'atom', title: 'Hand Ordinary BCB', tags: [] }), { noEmbed: true, forceRechunk: true, sourceId });
          });

          // Ordinary full rescan (no withdrawal!).
          expect((await runExtract(engine, sourceId, stubModel('full'))).status).toBe('ok');
          // Edit source prose and rescan again (ordinary content-change rescan, still no withdrawal).
          await withUnmanagedSql(engine, managed, async () => {
            await engine.putPage(SOURCE_SLUG, {
              type: 'note',
              title: 'Launch review',
              compiled_truth: `${SOURCE_BODY}\n\nAdditional release note paragraph.`,
              timeline: '',
              frontmatter: { visibility: 'world' },
            }, { sourceId });
          });
          expect((await runExtract(engine, sourceId, stubModel('full'))).status).toBe('ok');

          const [kept] = await engine.executeRaw<{ deleted: boolean; body: string }>(
            'SELECT deleted_at IS NOT NULL AS deleted, compiled_truth AS body FROM pages WHERE source_id = $1 AND slug = $2',
            [sourceId, handSlug],
          );
          expect(kept, `managed=${managed}`).toEqual({ deleted: false, body: bodyB });
        }
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('multi-collision fallback slug skips user-edited primary AND user-edited extracted: fallback to mint a third distinct slug', async () => {
      const engine = getEngine();
      try {
        for (const managed of [false, true]) {
          await setManaged(engine, managed);
          const sourceId = await seedSource(engine, managed, TWO_WITHDRAWN_BODY);
          const emitTitle = (body: string) => async (): Promise<ChatResult> => {
            const text = JSON.stringify([
              { title: 'Shared Fallback Title', body, atom_type: 'insight', source_quote: RETAINED_MARKER },
            ]);
            return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
          };

          // Run 1: mints primary slug (slug1).
          expect((await runExtract(engine, sourceId, { chat: emitTitle(`v1 ${RETAINED_MARKER}.`) })).status).toBe('ok');
          const slug1 = (await liveAtoms(engine, sourceId))[0]!.slug;

          // Owner edits slug1.
          const ownerEdit1 = 'Owner edit one on primary slug.';
          await withUnmanagedSql(engine, managed, async () => {
            const snap = await engine.readPageSnapshot(slug1, { sourceId });
            await importFromContent(engine, slug1, serializeMarkdown(snap!.page.frontmatter, ownerEdit1, '', { type: 'atom', title: 'Shared Fallback Title', tags: [] }), { sourceId, noEmbed: true, forceRechunk: true });
          });

          // Run 2 (trigger rescan via prose edit): must keep slug1 and land v2 on fallback slug2.
          await withUnmanagedSql(engine, managed, () => engine.putPage(SOURCE_SLUG, {
            type: 'note', title: 'Launch review', compiled_truth: `${TWO_WITHDRAWN_BODY}\n\nEdit round 2.`, timeline: '', frontmatter: { visibility: 'world' },
          }, { sourceId }));
          expect((await runExtract(engine, sourceId, { chat: emitTitle(`v2 ${RETAINED_MARKER}.`) })).status).toBe('ok');
          const afterRun2 = await liveAtoms(engine, sourceId);
          const slug2 = afterRun2.find(a => a.slug !== slug1)!.slug;
          expect(slug2).toBeDefined();

          // Owner edits slug2 too!
          const ownerEdit2 = 'Owner edit two on first fallback slug.';
          await withUnmanagedSql(engine, managed, async () => {
            const snap = await engine.readPageSnapshot(slug2, { sourceId });
            await importFromContent(engine, slug2, serializeMarkdown(snap!.page.frontmatter, ownerEdit2, '', { type: 'atom', title: 'Shared Fallback Title', tags: [] }), { sourceId, noEmbed: true, forceRechunk: true });
          });

          // Run 3: must keep BOTH slug1 and slug2 intact and land v3 on a third distinct slug3.
          await withUnmanagedSql(engine, managed, () => engine.putPage(SOURCE_SLUG, {
            type: 'note', title: 'Launch review', compiled_truth: `${TWO_WITHDRAWN_BODY}\n\nEdit round 3.`, timeline: '', frontmatter: { visibility: 'world' },
          }, { sourceId }));
          expect((await runExtract(engine, sourceId, { chat: emitTitle(`v3 ${RETAINED_MARKER}.`) })).status).toBe('ok');

          const afterRun3 = await liveAtoms(engine, sourceId);
          const bySlug = new Map(afterRun3.map(a => [a.slug, a.body]));
          expect(bySlug.get(slug1), `managed=${managed} slug1`).toBe(ownerEdit1);
          expect(bySlug.get(slug2), `managed=${managed} slug2`).toBe(ownerEdit2);
          const slug3 = afterRun3.find(a => a.slug !== slug1 && a.slug !== slug2 && a.body.includes('v3'));
          expect(slug3, `managed=${managed} slug3`).toBeDefined();
        }
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('opt-in write-through keeps republished atom file on disk when held retry reuses a withdrawn-retired slug', async () => {
      const engine = getEngine();
      const repoDir = join(scratch, `wt-repo-${++seq}`);
      mkdirSync(repoDir, { recursive: true });
      const prevWt = await engine.getConfig('cycle.extract_atoms.write_through').catch(() => null);
      try {
        await setManaged(engine, false);
        await engine.setConfig('cycle.extract_atoms.write_through', 'true');
        const sourceId = `awr-wt-${++seq}`;
        await engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES($1, $1, $2)', [sourceId, repoDir]);
        await engine.putPage(SOURCE_SLUG, {
          type: 'note',
          title: 'Launch review',
          compiled_truth: TWO_WITHDRAWN_BODY,
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId });

        // First extraction produces 3 withdrawn-quote atoms (shrink floor = 2): Reusable Title (withdrawn 1), Second (withdrawn 2), Third (withdrawn 2).
        const initialChat = async (): Promise<ChatResult> => {
          const text = JSON.stringify([
            { title: 'Reusable Atom Title', body: `Initial claim citing ${WITHDRAWN_MARKER}.`, atom_type: 'insight', source_quote: WITHDRAWN_MARKER },
            { title: 'Second Withdrawn Atom', body: `Second claim citing ${WITHDRAWN_MARKER_2}.`, atom_type: 'insight', source_quote: WITHDRAWN_MARKER_2 },
            { title: 'Third Withdrawn Atom', body: `Third claim also citing ${WITHDRAWN_MARKER_2}.`, atom_type: 'insight', source_quote: WITHDRAWN_MARKER_2 },
          ]);
          return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
        };
        expect((await runExtract(engine, sourceId, { chat: initialChat })).status).toBe('ok');
        const before = await liveAtoms(engine, sourceId);
        const reused = before.find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
        const retiredOnly = before.find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER_2)!;
        expect(existsSync(join(repoDir, `${reused.slug}.md`))).toBe(true);
        expect(existsSync(join(repoDir, `${retiredOnly.slug}.md`))).toBe(true);

        // Withdraw both claims; rescan returns 1 atom (< shrink floor 2!) reusing the exact same slug as 'Reusable Atom Title'
        // with clean retained content. First publish holds, heldRet retires reused + retiredOnly, retry republishes reused.
        await withdrawClaim(engine, sourceId, false, WITHDRAWN_CLAIM);
        await withdrawClaim(engine, sourceId, false, WITHDRAWN_CLAIM_2);
        const republishChat = async (): Promise<ChatResult> => {
          const text = JSON.stringify([
            { title: 'Reusable Atom Title', body: `Republished safe claim citing ${RETAINED_MARKER}.`, atom_type: 'insight', source_quote: RETAINED_MARKER },
          ]);
          return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
        };
        expect((await runExtract(engine, sourceId, { chat: republishChat })).status).toBe('ok');

        // Reused slug must be live in DB AND still present on disk with the republished safe content, while retiredOnly is removed.
        const [reusedRow] = await engine.executeRaw<{ deleted: boolean; body: string }>(
          'SELECT deleted_at IS NOT NULL AS deleted, compiled_truth AS body FROM pages WHERE source_id = $1 AND slug = $2',
          [sourceId, reused.slug],
        );
        expect(reusedRow?.deleted).toBe(false);
        expect(reusedRow?.body).toContain(RETAINED_MARKER);
        expect(existsSync(join(repoDir, `${reused.slug}.md`))).toBe(true);
        expect(readFileSync(join(repoDir, `${reused.slug}.md`), 'utf8')).toContain(RETAINED_MARKER);
        expect(existsSync(join(repoDir, `${retiredOnly.slug}.md`))).toBe(false);
      } finally {
        if (prevWt === null) await engine.executeRaw("DELETE FROM config WHERE key = 'cycle.extract_atoms.write_through'");
        else await engine.setConfig('cycle.extract_atoms.write_through', prevWt);
        await setManaged(engine, false);
      }
    }, 120_000);

    test('runTrustBackfill on pre-trust atoms keeps withdrawal retirement (empty & full, unmanaged & managed) and non-duplicating re-extraction working while protecting owner_decision', async () => {
      const engine = getEngine();
      try {
        for (const managed of [false, true]) {
          for (const mode of ['full', 'empty'] as const) {
            await setManaged(engine, managed);
            const sourceId = await seedSource(engine, managed, TWO_WITHDRAWN_BODY);
            expect((await runExtract(engine, sourceId, stubModel('full', [WITHDRAWN_MARKER, WITHDRAWN_MARKER_2, RETAINED_MARKER]))).status).toBe('ok');
            const initial = await liveAtoms(engine, sourceId);
            const w1 = initial.find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
            const settled = initial.find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER_2)!;
            expect(w1 && settled).toBeTruthy();

            // Simulate pre-trust atoms (trust_tier='unknown', write_origin=NULL, no derive:atoms page_versions) then run real runTrustBackfill.
            await withUnmanagedSql(engine, managed, async () => {
              await engine.executeRaw('DELETE FROM page_versions WHERE page_id IN (SELECT id FROM pages WHERE source_id = $1 AND type = $2)', [sourceId, 'atom']);
              await engine.executeRaw(
                `UPDATE pages SET trust_tier = 'unknown', write_origin = NULL WHERE source_id = $1 AND type = 'atom'`,
                [sourceId],
              );
              await runTrustBackfill(engine, { sources: [sourceId], log: () => {} });
              // Mark one sibling as owner-settled trust_relower (owner_decision present) — must stay protected.
              await engine.executeRaw(
                `UPDATE pages SET write_origin = '{"channel":"trust_relower","owner_decision":{"action":"keep"}}'::jsonb WHERE source_id = $1 AND slug = $2`,
                [sourceId, settled.slug],
              );
            });

            // Verify backfill actually stamped trust_backfill/trust_claim onto w1.
            const [bfRow] = await engine.executeRaw<{ ch: string | null }>(
              `SELECT write_origin->>'channel' AS ch FROM pages WHERE source_id = $1 AND slug = $2`,
              [sourceId, w1.slug],
            );
            expect(['trust_backfill', 'trust_claim']).toContain(bfRow?.ch ?? '');

            await withdrawClaim(engine, sourceId, managed, WITHDRAWN_CLAIM);
            await withdrawClaim(engine, sourceId, managed, WITHDRAWN_CLAIM_2);
            expect((await runExtract(engine, sourceId, stubModel(mode, [WITHDRAWN_MARKER, WITHDRAWN_MARKER_2, RETAINED_MARKER]))).status).toBe('ok');

            expect(await remoteReadsToken(engine, sourceId, w1.slug, WITHDRAWN_MARKER), `${managed}-${mode}`).toBe(false);
            expect(await remoteReadsToken(engine, sourceId, settled.slug, WITHDRAWN_MARKER_2), `${managed}-${mode}`).toBe(true);
            expect(await countExtractAtomsBacklog(engine, sourceId), `${managed}-${mode}`).toBe(0);
          }
        }

        // In-place re-extraction after runTrustBackfill updates the 3 atoms in place without duplicating them to 6.
        await setManaged(engine, false);
        const dupSrc = await seedSource(engine, false, SOURCE_BODY);
        expect((await runExtract(engine, dupSrc, stubModel('full'))).status).toBe('ok');
        const beforeCount = (await liveAtoms(engine, dupSrc)).length;
        expect(beforeCount).toBe(3);
        await engine.executeRaw('DELETE FROM page_versions WHERE page_id IN (SELECT id FROM pages WHERE source_id = $1 AND type = $2)', [dupSrc, 'atom']);
        await engine.executeRaw(`UPDATE pages SET trust_tier = 'unknown', write_origin = NULL WHERE source_id = $1 AND type = 'atom'`, [dupSrc]);
        await runTrustBackfill(engine, { sources: [dupSrc], log: () => {} });
        await importFromContent(
          engine,
          SOURCE_SLUG,
          serializeMarkdown({ visibility: 'world' }, `${SOURCE_BODY}\n\nFollow-up edit after trust backfill.`, '', { type: 'note', title: 'Launch review', tags: [] }),
          { sourceId: dupSrc, noEmbed: true },
        );
        expect((await runExtract(engine, dupSrc, stubModel('full'))).status).toBe('ok');
        expect((await liveAtoms(engine, dupSrc)).length).toBe(beforeCount);
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('managed non-empty rescan hitting a mid-flight owner edit (mismatched) keeps the edit on run 1 and settles cleanly on run 2 without missing-completion storage_error', async () => {
      const engine = getEngine();
      try {
        await setManaged(engine, true);
        const sourceId = await seedSource(engine, true, SOURCE_BODY);
        expect((await runExtract(engine, sourceId, stubModel('full'))).status).toBe('ok');
        const target = (await liveAtoms(engine, sourceId)).find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
        expect(target).toBeTruthy();

        await withdrawClaim(engine, sourceId, true, WITHDRAWN_CLAIM);
        const origExecuteRaw = engine.executeRaw;
        let editedMidFlight = false;
        const ownerEditBody = `Owner edited mid-flight keeping ${WITHDRAWN_MARKER}.`;
        engine.executeRaw = (async function (this: BrainEngine, ...args: Parameters<BrainEngine['executeRaw']>) {
          const rows = await origExecuteRaw.apply(this, args);
          const sql = String(args[0]);
          if (this === engine && !editedMidFlight && sql.includes("source_quote_verified' = 'true'") && sql.includes('AS quote')) {
            editedMidFlight = true;
            await withUnmanagedSql(engine, true, () => origExecuteRaw.call(
              engine,
              `UPDATE pages SET compiled_truth = $3, write_origin = '{"channel":"cli:put_page"}'::jsonb WHERE source_id = $1 AND slug = $2`,
              [sourceId, target.slug, ownerEditBody],
            ));
          }
          return rows;
        }) as BrainEngine['executeRaw'];
        let run1;
        try {
          run1 = await runExtract(engine, sourceId, stubModel('full'));
        } finally {
          engine.executeRaw = origExecuteRaw;
        }
        expect(editedMidFlight).toBe(true);
        expect(run1.status).toBe('ok');

        // Run 2 must succeed cleanly (no storage_error: missing completion receipt), preserve the owner edit, and clear backlog.
        const run2 = await runExtract(engine, sourceId, stubModel('full'));
        expect(run2.status).toBe('ok');
        const [after] = await engine.executeRaw<{ deleted: boolean; body: string }>(
          'SELECT deleted_at IS NOT NULL AS deleted, compiled_truth AS body FROM pages WHERE source_id = $1 AND slug = $2',
          [sourceId, target.slug],
        );
        expect(after?.deleted).toBe(false);
        expect(after?.body).toBe(ownerEditBody);
        expect(await countExtractAtomsBacklog(engine, sourceId)).toBe(0);
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('after a withdrawal rescan completes, subsequent frontmatter-only edits reuse unchanged atoms with 0 model calls', async () => {
      const engine = getEngine();
      try {
        await setManaged(engine, false);
        const sourceId = await seedSource(engine, false, SOURCE_BODY);
        expect((await runExtract(engine, sourceId, stubModel('full'))).status).toBe('ok');
        await withdrawClaim(engine, sourceId, false, WITHDRAWN_CLAIM);
        expect((await runExtract(engine, sourceId, stubModel('full'))).status).toBe('ok');

        // Make two frontmatter-only edits that leave the canonical model input unchanged; each rescan must reuse with 0 model calls.
        for (const rev of ['v1', 'v2']) {
          const snap = await engine.readPageSnapshot(SOURCE_SLUG, { sourceId });
          expect(snap).not.toBeNull();
          await importFromContent(
            engine,
            SOURCE_SLUG,
            serializeMarkdown(
              { ...snap!.page.frontmatter, review_note: rev },
              snap!.page.compiled_truth,
              snap!.page.timeline ?? '',
              { type: snap!.page.type, title: snap!.page.title, tags: snap!.tags },
            ),
            { sourceId, noEmbed: true },
          );
          const model = stubModel('full');
          expect((await runExtract(engine, sourceId, model)).status).toBe('ok');
          expect(model.prompts.length, rev).toBe(0);
        }
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('repeated title never overwrites or downgrades a user_confirmed, take-annotated, or tagged atom (unmanaged + managed)', async () => {
      const engine = getEngine();
      try {
        for (const managed of [false, true]) {
          await setManaged(engine, managed);
          const sourceId = await seedSource(engine, managed, TWO_WITHDRAWN_BODY);
          const modelInit = async (): Promise<ChatResult> => {
            const text = JSON.stringify([
              { title: 'Confirmed Claim Title', body: 'Original confirmed claim body.', atom_type: 'insight', source_quote: WITHDRAWN_MARKER },
              { title: 'Annotated Claim Title', body: 'Original annotated claim body.', atom_type: 'insight', source_quote: WITHDRAWN_MARKER_2 },
              { title: 'Tagged Claim Title', body: 'Original tagged claim body.', atom_type: 'insight', source_quote: RETAINED_MARKER },
            ]);
            return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
          };
          expect((await runExtract(engine, sourceId, { chat: modelInit })).status).toBe('ok');
          const atoms = await liveAtoms(engine, sourceId);
          const confirmed = atoms.find(a => a.slug.includes('confirmed-claim-title'))!;
          const annotated = atoms.find(a => a.slug.includes('annotated-claim-title'))!;
          const tagged = atoms.find(a => a.slug.includes('tagged-claim-title'))!;
          expect(confirmed && annotated && tagged).toBeTruthy();

          await withUnmanagedSql(engine, managed, async () => {
            await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw(
              `UPDATE pages SET trust_tier = 'user_confirmed' WHERE source_id = $1 AND slug = $2`,
              [sourceId, confirmed.slug],
            )));
            await engine.executeRaw(
              `INSERT INTO takes (page_id, row_num, claim, kind, holder, source)
                SELECT id, 1, 'Owner recorded take on this atom', 'take', 'owner', 'cli:take' FROM pages WHERE source_id = $1 AND slug = $2`,
              [sourceId, annotated.slug],
            );
            await engine.addTag(tagged.slug, 'owner-tag', { sourceId });
          });

          // Edit source and re-extract with the exact same three titles but completely different bodies.
          await withUnmanagedSql(engine, managed, () => importFromContent(
            engine,
            SOURCE_SLUG,
            serializeMarkdown({ visibility: 'world' }, `${TWO_WITHDRAWN_BODY}\n\nSecond revision triggering repeated titles.`, '', { type: 'note', title: 'Launch review', tags: [] }),
            { sourceId, noEmbed: true },
          ));
          const modelRepeated = async (): Promise<ChatResult> => {
            const text = JSON.stringify([
              { title: 'Confirmed Claim Title', body: 'Replacement body that must not overwrite confirmed.', atom_type: 'insight', source_quote: RETAINED_MARKER },
              { title: 'Annotated Claim Title', body: 'Replacement body that must not overwrite annotated.', atom_type: 'insight', source_quote: RETAINED_MARKER },
              { title: 'Tagged Claim Title', body: 'Replacement body that must not overwrite tagged.', atom_type: 'insight', source_quote: RETAINED_MARKER },
            ]);
            return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
          };
          expect((await runExtract(engine, sourceId, { chat: modelRepeated })).status).toBe('ok');

          const rows = await engine.executeRaw<{ slug: string; body: string; trust_tier: string }>(
            'SELECT slug, compiled_truth AS body, trust_tier FROM pages WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL',
            [sourceId, [confirmed.slug, annotated.slug, tagged.slug]],
          );
          const bySlug = new Map(rows.map(r => [r.slug, r]));
          expect(bySlug.get(confirmed.slug)?.body, String(managed)).toBe('Original confirmed claim body.');
          expect(bySlug.get(confirmed.slug)?.trust_tier, String(managed)).toBe('user_confirmed');
          expect(bySlug.get(annotated.slug)?.body, String(managed)).toBe('Original annotated claim body.');
          expect(bySlug.get(tagged.slug)?.body, String(managed)).toBe('Original tagged claim body.');
          const allLive = await liveAtoms(engine, sourceId);
          expect(allLive.some(a => a.slug !== confirmed.slug && a.body.includes('must not overwrite confirmed'))).toBe(true);
        }
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('unmanaged legacy non-empty rescan hitting a mismatched recorded withdrawn atom skips source_hash completion, carries ledger membership, and retires it on run 2', async () => {
      const engine = getEngine();
      try {
        await setManaged(engine, false);
        const sourceId = await seedSource(engine, false, SOURCE_BODY);
        expect((await runExtract(engine, sourceId, stubModel('full'))).status).toBe('ok');
        const target = (await liveAtoms(engine, sourceId)).find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
        expect(target).toBeTruthy();

        // Simulate legacy page without extract_atoms_page_state and pre-v226 NULL write_origin on the recorded atom.
        await engine.executeRaw('DELETE FROM extract_atoms_page_state WHERE source_incarnation = (SELECT incarnation FROM sources WHERE id = $1)', [sourceId]);
        await engine.executeRaw(`UPDATE pages SET write_origin = NULL WHERE source_id = $1 AND slug = $2`, [sourceId, target.slug]);
        await engine.executeRaw('DELETE FROM page_versions WHERE page_id = (SELECT id FROM pages WHERE source_id = $1 AND slug = $2)', [sourceId, target.slug]);

        await withdrawClaim(engine, sourceId, false, WITHDRAWN_CLAIM);
        // Edit source so a new sibling atom is created during Run 1 (forcing plan.kind === 'publish' with puts.length > 0).
        await importFromContent(
          engine,
          SOURCE_SLUG,
          serializeMarkdown({ visibility: 'world' }, `${SOURCE_BODY}\n\nAdditional prose after withdrawal.`, '', { type: 'note', title: 'Launch review', tags: [] }),
          { sourceId, noEmbed: true },
        );

        // Inject a concurrent derive:atoms rewrite (matching repair visibility / withTrustKeep) after candidate selection so Run 1 sees mismatched.
        const origReadItems = atomGenerationAdapter.readItems;
        let touchedDuringRun1 = false;
        atomGenerationAdapter.readItems = async (db, key, itemKeys, context) => {
          if (!touchedDuringRun1 && key.sourceId === sourceId && itemKeys.includes(target.slug)) {
            touchedDuringRun1 = true;
            await db.executeRaw(
              `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb, write_origin = '{"channel":"derive:atoms"}'::jsonb WHERE source_id = $1 AND slug = $2`,
              [sourceId, target.slug],
            );
          }
          return origReadItems(db, key, itemKeys, context);
        };
        const modelNewSibling = async (): Promise<ChatResult> => {
          const text = JSON.stringify([
            { title: 'Verify release milestones', body: 'The engineering team verifies every release milestone against concrete exit checks.', atom_type: 'insight' },
            { title: 'Fresh Safe Sibling After Withdrawal', body: `Safe claim citing ${RETAINED_MARKER}.`, atom_type: 'insight', source_quote: RETAINED_MARKER },
          ]);
          return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
        };
        try {
          expect((await runExtract(engine, sourceId, { chat: modelNewSibling })).status).toBe('ok');
        } finally {
          atomGenerationAdapter.readItems = origReadItems;
        }
        expect(touchedDuringRun1).toBe(true);

        // After Run 1: mismatched recorded atom must STILL be carried in the live generation AND page must stay in backlog.
        const carriedRows = await engine.executeRaw<{ item_key: string }>(
          `SELECT i.item_key FROM derived_generation_items i JOIN derived_generations g ON g.id = i.generation_id
            WHERE g.source_id = $1 AND g.kind = 'atom' AND g.state = 'live' AND i.item_key = $2 AND i.action IN ('published','kept','adopted','revived')`,
          [sourceId, target.slug],
        );
        expect(carriedRows.length).toBe(1);
        expect(await countExtractAtomsBacklog(engine, sourceId)).toBeGreaterThan(0);

        // Run 2 must NOT replay Run 1's operation_id, must retire the withdrawn atom, and must clear backlog to 0.
        expect((await runExtract(engine, sourceId, { chat: modelNewSibling })).status).toBe('ok');
        expect(await remoteReadsToken(engine, sourceId, target.slug, WITHDRAWN_MARKER)).toBe(false);
        expect(await countExtractAtomsBacklog(engine, sourceId)).toBe(0);
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('managed non-empty unchanged-carried mismatch keeps recorded withdrawn atom in the live ledger and retires it on run 2', async () => {
      const engine = getEngine();
      try {
        await setManaged(engine, true);
        const sourceId = await seedSource(engine, true, SOURCE_BODY);
        // Extract Verify (no quote -> identical on Run 1, puts=[]) + Claim WITHDRAWN_MARKER so Run 1 hits plan.kind === 'unchanged' with plan.mismatched non-empty.
        expect((await runExtract(engine, sourceId, stubModel('full', [WITHDRAWN_MARKER]))).status).toBe('ok');
        const target = (await liveAtoms(engine, sourceId)).find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
        expect(target).toBeTruthy();

        // Drop prior versions / receipt content (the mid-run trust_relower update clears derive:atoms origin) so if Run 1
        // wrongly drops target from derived_generation_items (carried: []), Run 2 loses legacyEvidence permanently.
        await withUnmanagedSql(engine, true, async () => {
          await runTrustBackfill(engine, { sources: [sourceId], log: () => {} });
          await engine.executeRaw('DELETE FROM page_versions WHERE page_id = (SELECT id FROM pages WHERE source_id = $1 AND slug = $2)', [sourceId, target.slug]);
          await engine.executeRaw(`UPDATE persistence_requests SET intent = intent - 'content' WHERE source_id = $1 AND slug = $2`, [sourceId, target.slug]);
        });
        await withdrawClaim(engine, sourceId, true, WITHDRAWN_CLAIM);

        const origReadItems = atomGenerationAdapter.readItems;
        let touchedDuringRun1 = false;
        atomGenerationAdapter.readItems = async (db, key, itemKeys, context) => {
          // Wait for planManagedGeneration's full-set readItems call (after withdrawnPublishHints captured retireExpect).
          if (!touchedDuringRun1 && key.sourceId === sourceId && itemKeys.length > 1 && itemKeys.includes(target.slug)) {
            touchedDuringRun1 = true;
            await withUnmanagedSql(db, true, () => db.executeRaw(
              `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb, write_origin = '{"channel":"trust_relower"}'::jsonb WHERE source_id = $1 AND slug = $2`,
              [sourceId, target.slug],
            ));
          }
          return origReadItems(db, key, itemKeys, context);
        };
        try {
          expect((await runExtract(engine, sourceId, stubModel('full', [WITHDRAWN_MARKER]))).status).toBe('ok');
        } finally {
          atomGenerationAdapter.readItems = origReadItems;
        }
        expect(touchedDuringRun1).toBe(true);

        // Run 1 must return unchanged without activating a generation that evicts target from derived_generation_items.
        const carriedRows = await engine.executeRaw<{ item_key: string }>(
          `SELECT i.item_key FROM derived_generation_items i JOIN derived_generations g ON g.id = i.generation_id
            WHERE g.source_id = $1 AND g.kind = 'atom' AND g.state = 'live' AND i.item_key = $2 AND i.action IN ('published','kept','adopted','revived')`,
          [sourceId, target.slug],
        );
        expect(carriedRows.length).toBe(1);
        expect(await countExtractAtomsBacklog(engine, sourceId)).toBeGreaterThan(0);

        // Run 2 retries cleanly, retires the withdrawn atom (deleted_at IS NOT NULL), and clears backlog to 0.
        expect((await runExtract(engine, sourceId, stubModel('full', [WITHDRAWN_MARKER]))).status).toBe('ok');
        expect((await liveAtoms(engine, sourceId)).map(a => a.slug)).not.toContain(target.slug);
        expect(await remoteReadsToken(engine, sourceId, target.slug, WITHDRAWN_MARKER)).toBe(false);
        expect(await countExtractAtomsBacklog(engine, sourceId)).toBe(0);
      } finally {
        await setManaged(engine, false);
      }
    }, 120_000);

    test('withdrawing a claim removes an already-saved pre-ledger atom from get_page, search, query, recall, and disk, and the next full sync does not resurrect it', async () => {
      const engine = getEngine();
      const repoDir = join(scratch, `e2e-sync-${++seq}`);
      mkdirSync(join(repoDir, 'notes'), { recursive: true });
      const prevWt = await engine.getConfig('cycle.extract_atoms.write_through').catch(() => null);
      const remoteText = async (tool: 'search' | 'query' | 'recall', args: Record<string, unknown>) => {
        const res = await dispatchToolCall(engine, tool, args, {
          remote: true, transport: 'stdio', sourceId, takesHoldersAllowList: ['world'],
        });
        expect(res.isError).not.toBe(true);
        return res.content.map(c => ('text' in c ? c.text : '')).join('\n');
      };
      const sourceId = `awr-e2e-${++seq}`;
      const sourceFile = join(repoDir, `${SOURCE_SLUG}.md`);
      try {
        await setManaged(engine, false);
        await engine.setConfig('cycle.extract_atoms.write_through', 'true');
        await engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES($1, $1, $2)', [sourceId, repoDir]);
        writeFileSync(sourceFile, serializeMarkdown({ visibility: 'world' }, SOURCE_BODY, '', { type: 'note', title: 'Launch review', tags: [] }), 'utf8');
        await performSync(engine, { sourceId, repoPath: repoDir, noPull: true, noEmbed: true, noExtract: true });

        // Extract atoms (creating both DB rows and write-through markdown files on disk).
        expect((await runExtract(engine, sourceId, stubModel('full'))).status).toBe('ok');
        const quoted = (await liveAtoms(engine, sourceId)).find(a => a.frontmatter.source_quote === WITHDRAWN_MARKER)!;
        const retained = (await liveAtoms(engine, sourceId)).find(a => a.frontmatter.source_quote !== WITHDRAWN_MARKER)!;
        expect(quoted).toBeTruthy();
        expect(retained).toBeTruthy();
        const atomFile = join(repoDir, `${quoted.slug}.md`);
        expect(existsSync(atomFile)).toBe(true);

        // Simulate an already-saved pre-ledger brain: remove generation ledger + extract_atoms_page_state while keeping
        // the saved atom row in DB and its .md file on disk.
        await engine.executeRaw('DELETE FROM derived_generation_items WHERE generation_id IN (SELECT id FROM derived_generations WHERE source_id = $1)', [sourceId]);
        await engine.executeRaw('DELETE FROM derived_generations WHERE source_id = $1', [sourceId]);
        await engine.executeRaw('DELETE FROM extract_atoms_page_state WHERE source_incarnation = (SELECT incarnation FROM sources WHERE id = $1)', [sourceId]);

        // Before withdrawal: visible via get_page, search, query, and recall.
        expect(await remoteReadsToken(engine, sourceId, quoted.slug, WITHDRAWN_MARKER)).toBe(true);
        expect(await remoteText('search', { query: WITHDRAWN_MARKER, match: 'keyword', fields: 'full', limit: 20 })).toContain(WITHDRAWN_MARKER);
        expect(await remoteText('query', { query: WITHDRAWN_MARKER, expand: false })).toContain(WITHDRAWN_MARKER);
        expect(await remoteText('recall', { query: WITHDRAWN_MARKER })).toContain(WITHDRAWN_MARKER);

        // Withdraw the claim, remove it from the source note on disk, sync the updated note, and re-extract.
        await withdrawClaim(engine, sourceId, false, WITHDRAWN_CLAIM);
        const postWithdrawBody = `${BASE_PROSE}\n\n${renderFactsTable([factRow(1, RETAINED_CLAIM)])}`;
        writeFileSync(sourceFile, serializeMarkdown({ visibility: 'world' }, postWithdrawBody, '', { type: 'note', title: 'Launch review', tags: [] }), 'utf8');
        await performSync(engine, { sourceId, repoPath: repoDir, noPull: true, noEmbed: true, noExtract: true });
        expect((await runExtract(engine, sourceId, stubModel('full'))).status).toBe('ok');

        // Gone from disk, atom page, search, query, and recall.
        expect(existsSync(atomFile)).toBe(false);
        expect(await remoteReadsToken(engine, sourceId, quoted.slug, WITHDRAWN_MARKER)).toBe(false);
        expect(await remoteText('search', { query: WITHDRAWN_MARKER, match: 'keyword', fields: 'full', limit: 20 })).not.toContain(WITHDRAWN_MARKER);
        expect(await remoteText('query', { query: WITHDRAWN_MARKER, expand: false })).not.toContain(WITHDRAWN_MARKER);
        expect(await remoteText('recall', { query: WITHDRAWN_MARKER })).not.toContain(WITHDRAWN_MARKER);

        // Next full sync must NOT resurrect the retired atom or re-expose the withdrawn claim anywhere.
        await performSync(engine, { sourceId, repoPath: repoDir, noPull: true, noEmbed: true, noExtract: true, full: true });
        expect(existsSync(atomFile)).toBe(false);
        expect((await liveAtoms(engine, sourceId)).map(a => a.slug)).not.toContain(quoted.slug);
        expect((await liveAtoms(engine, sourceId)).map(a => a.slug)).toContain(retained.slug);
        expect(await remoteReadsToken(engine, sourceId, quoted.slug, WITHDRAWN_MARKER)).toBe(false);
        expect(await remoteText('search', { query: WITHDRAWN_MARKER, match: 'keyword', fields: 'full', limit: 20 })).not.toContain(WITHDRAWN_MARKER);
        expect(await remoteText('query', { query: WITHDRAWN_MARKER, expand: false })).not.toContain(WITHDRAWN_MARKER);
        expect(await remoteText('recall', { query: WITHDRAWN_MARKER })).not.toContain(WITHDRAWN_MARKER);
      } finally {
        if (prevWt === null) await engine.executeRaw("DELETE FROM config WHERE key = 'cycle.extract_atoms.write_through'");
        else await engine.setConfig('cycle.extract_atoms.write_through', prevWt);
        await setManaged(engine, false);
      }
    }, 120_000);

    test('opt-in write-through removes committed withdrawn-retired atom files even when held retry publish throws generation_fenced, so full sync does not resurrect them', async () => {
      const engine = getEngine();
      const repoDir = join(scratch, `wt-throw-${++seq}`);
      mkdirSync(join(repoDir, 'notes'), { recursive: true });
      const prevWt = await engine.getConfig('cycle.extract_atoms.write_through').catch(() => null);
      const sourceId = `awr-wt-throw-${++seq}`;
      const sourceFile = join(repoDir, `${SOURCE_SLUG}.md`);
      try {
        await setManaged(engine, false);
        await engine.setConfig('cycle.extract_atoms.write_through', 'true');
        await engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES($1, $1, $2)', [sourceId, repoDir]);
        writeFileSync(sourceFile, serializeMarkdown({ visibility: 'world' }, TWO_WITHDRAWN_BODY, '', { type: 'note', title: 'Launch review', tags: [] }), 'utf8');
        await performSync(engine, { sourceId, repoPath: repoDir, noPull: true, noEmbed: true, noExtract: true });

        // Extract 3 withdrawn-quote atoms (shrink floor = 2).
        const initialChat = async (): Promise<ChatResult> => {
          const text = JSON.stringify([
            { title: 'Held Throw Atom One', body: `First claim citing ${WITHDRAWN_MARKER}.`, atom_type: 'insight', source_quote: WITHDRAWN_MARKER },
            { title: 'Held Throw Atom Two', body: `Second claim citing ${WITHDRAWN_MARKER_2}.`, atom_type: 'insight', source_quote: WITHDRAWN_MARKER_2 },
            { title: 'Held Throw Atom Three', body: `Third claim citing ${WITHDRAWN_MARKER_2}.`, atom_type: 'insight', source_quote: WITHDRAWN_MARKER_2 },
          ]);
          return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
        };
        expect((await runExtract(engine, sourceId, { chat: initialChat })).status).toBe('ok');
        const retiredAtoms = await liveAtoms(engine, sourceId);
        expect(retiredAtoms.length).toBe(3);
        const atomFiles = retiredAtoms.map(a => join(repoDir, `${a.slug}.md`));
        for (const f of atomFiles) expect(existsSync(f)).toBe(true);

        // Withdraw both claims so rescan emitting 1 replacement atom triggers shrink hold -> retireWithdrawnQuoteAtoms commits -> retry publishUnmanagedAtoms runs.
        await withdrawClaim(engine, sourceId, false, WITHDRAWN_CLAIM);
        await withdrawClaim(engine, sourceId, false, WITHDRAWN_CLAIM_2);

        // Mutate the source page right before the retry publishUnmanagedAtoms reads input so it throws generation_fenced AFTER retireWithdrawnQuoteAtoms committed.
        const origReadInput = atomGenerationAdapter.readInput;
        let readInputCalls = 0;
        let mutatedBeforeRetry = false;
        atomGenerationAdapter.readInput = async (db, key, context) => {
          if (key.sourceId === sourceId) {
            readInputCalls++;
            // Call 1: initial publishUnmanagedAtoms (held: shrunk); Call 2: retireWithdrawnQuoteAtoms (commits 3 retirements); Call 3: retry publishUnmanagedAtoms -> move pin!
            if (readInputCalls === 3 && !mutatedBeforeRetry) {
              mutatedBeforeRetry = true;
              const movedBody = `${BASE_PROSE}\n\nConcurrent source edit moving pin.\n\n${renderFactsTable([factRow(1, RETAINED_CLAIM)])}`;
              writeFileSync(sourceFile, serializeMarkdown({ visibility: 'world' }, movedBody, '', { type: 'note', title: 'Launch review', tags: [] }), 'utf8');
              await db.putPage(SOURCE_SLUG, { type: 'note', title: 'Launch review', compiled_truth: movedBody, timeline: '', frontmatter: { visibility: 'world' } }, { sourceId });
            }
          }
          return origReadInput(db, key, context);
        };
        const retryChat = async (): Promise<ChatResult> => {
          const text = JSON.stringify([
            { title: 'Fresh Surviving Atom', body: `Safe claim citing ${RETAINED_MARKER}.`, atom_type: 'insight', source_quote: RETAINED_MARKER },
          ]);
          return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
        };
        try {
          await runExtract(engine, sourceId, { chat: retryChat });
        } finally {
          atomGenerationAdapter.readInput = origReadInput;
        }
        expect(mutatedBeforeRetry).toBe(true);

        // All 3 committed retired atoms' files MUST be removed from disk despite retry publish throwing generation_fenced.
        for (const f of atomFiles) expect(existsSync(f)).toBe(false);

        // Next full sync must NOT resurrect any of the retired withdrawn atoms.
        await performSync(engine, { sourceId, repoPath: repoDir, noPull: true, noEmbed: true, noExtract: true, full: true });
        const afterSyncSlugs = (await liveAtoms(engine, sourceId)).map(a => a.slug);
        for (const a of retiredAtoms) {
          expect(afterSyncSlugs).not.toContain(a.slug);
          expect(await remoteReadsToken(engine, sourceId, a.slug, WITHDRAWN_MARKER)).toBe(false);
          expect(await remoteReadsToken(engine, sourceId, a.slug, WITHDRAWN_MARKER_2)).toBe(false);
        }
      } finally {
        if (prevWt === null) await engine.executeRaw("DELETE FROM config WHERE key = 'cycle.extract_atoms.write_through'");
        else await engine.setConfig('cycle.extract_atoms.write_through', prevWt);
        await setManaged(engine, false);
      }
    }, 120_000);
  });
}
