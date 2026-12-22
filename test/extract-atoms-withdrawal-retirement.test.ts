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
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import { countExtractAtomsBacklog, runPhaseExtractAtoms } from '../src/core/cycle/extract-atoms.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { withTrustPromotion, withWriteTrust } from '../src/core/persistence/context.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const SOURCE_SLUG = 'notes/acme-example-launch-review';
const WITHDRAWN_TOKEN = 'canarywithdrawn7136';
const WITHDRAWN_TOKEN_2 = 'canarysecondretracted7136';
const RETAINED_TOKEN = 'canaryretained7136';
const WITHDRAWN_CLAIM = `Acme-example retracted target ${WITHDRAWN_TOKEN}`;
const WITHDRAWN_CLAIM_2 = `Acme-example retracted target two ${WITHDRAWN_TOKEN_2}`;
const RETAINED_CLAIM = `Acme-example active target ${RETAINED_TOKEN}`;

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

function stubModel(mode: 'full' | 'empty', tokens: readonly string[] = [WITHDRAWN_TOKEN, RETAINED_TOKEN]) {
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
  return { prompts, chat: chat as never };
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

async function remoteReadsToken(engine: BrainEngine, sourceId: string, slug: string, token = WITHDRAWN_TOKEN): Promise<boolean> {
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

function runExtract(engine: BrainEngine, sourceId: string, model: ReturnType<typeof stubModel>) {
  return withEnv({ GBRAIN_HOME: scratch }, () => runPhaseExtractAtoms(engine, {
    sourceId,
    _chat: model.chat,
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
        const quoted = (await liveAtoms(engine, sourceId)).find(a => a.frontmatter.source_quote === WITHDRAWN_TOKEN);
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
        const uAtom = (await liveAtoms(engine, srcU2M)).find(a => a.frontmatter.source_quote === WITHDRAWN_TOKEN);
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
        const mAtom = (await liveAtoms(engine, srcM2U)).find(a => a.frontmatter.source_quote === WITHDRAWN_TOKEN);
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
            const extracted = (await liveAtoms(engine, sourceId)).find(a => a.frontmatter.source_quote === WITHDRAWN_TOKEN);
            expect(extracted).toBeDefined();

            const handSlug = 'atoms/hand-written-example';
            const copiedFmSlug = 'atoms/hand-copied-marker-example';
            const editedLegacySlug = 'atoms/user-edited-legacy-example';

            await withUnmanagedSql(engine, managed, async () => {
              await engine.putPage(handSlug, {
                type: 'atom',
                title: 'Hand-written note',
                compiled_truth: `Owner note quotes ${WITHDRAWN_TOKEN}.`,
                timeline: '',
                frontmatter: {
                  source_slug: SOURCE_SLUG,
                  source_quote: WITHDRAWN_TOKEN,
                  source_quote_verified: true,
                  visibility: 'world',
                },
              }, { sourceId });

              await engine.putPage(copiedFmSlug, {
                type: 'atom',
                title: 'Hand-written copied marker',
                compiled_truth: `Owner copied marker ${WITHDRAWN_TOKEN}.`,
                timeline: '',
                frontmatter: {
                  source_slug: SOURCE_SLUG,
                  source_quote: WITHDRAWN_TOKEN,
                  source_quote_verified: true,
                  extracted_by: 'extract_atoms-v0.41.2.1',
                  visibility: 'world',
                },
              }, { sourceId });

              await engine.putPage(editedLegacySlug, {
                type: 'atom',
                title: 'Edited legacy atom',
                compiled_truth: `Original extracted ${WITHDRAWN_TOKEN}.`,
                timeline: '',
                frontmatter: {
                  source_slug: SOURCE_SLUG,
                  source_quote: WITHDRAWN_TOKEN,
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
                compiled_truth: `User-curated edit keeping ${WITHDRAWN_TOKEN}.`,
                timeline: '',
                frontmatter: {
                  source_slug: SOURCE_SLUG,
                  source_quote: WITHDRAWN_TOKEN,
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
              [handSlug, `Owner note quotes ${WITHDRAWN_TOKEN}.`,],
              [copiedFmSlug, `Owner copied marker ${WITHDRAWN_TOKEN}.`,],
              [editedLegacySlug, `User-curated edit keeping ${WITHDRAWN_TOKEN}.`,],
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
        const tagAtom = (await liveAtoms(engine, srcTag)).find(a => a.frontmatter.source_quote === WITHDRAWN_TOKEN)!;
        await engine.executeRaw('DELETE FROM derived_generations WHERE source_id = $1', [srcTag]);
        const taggedMd = serializeMarkdown(tagAtom.frontmatter, tagAtom.body, '', { type: 'atom', title: `Claim ${WITHDRAWN_TOKEN}`, tags: ['owner-keep'] });
        await importFromContent(engine, tagAtom.slug, taggedMd, { sourceId: srcTag, noEmbed: true });
        await withdrawClaim(engine, srcTag, false);
        expect((await runExtract(engine, srcTag, stubModel('empty'))).status).toBe('ok');
        const [tagAfter] = await engine.executeRaw<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id=$1 AND slug=$2', [srcTag, tagAtom.slug]);
        expect(tagAfter?.deleted).toBe(false);

        // 2. Recorded atom confirmed by owner (trust_tier = user_confirmed) stays protected on withdrawal
        const srcConfirmed = await seedSource(engine, false);
        expect((await runExtract(engine, srcConfirmed, stubModel('full'))).status).toBe('ok');
        const confAtom = (await liveAtoms(engine, srcConfirmed)).find(a => a.frontmatter.source_quote === WITHDRAWN_TOKEN)!;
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
        const revAtom = (await liveAtoms(engine, srcRevert)).find(a => a.frontmatter.source_quote === WITHDRAWN_TOKEN)!;
        await engine.executeRaw('DELETE FROM derived_generations WHERE source_id = $1', [srcRevert]);
        const userBodyB = `User text B ${WITHDRAWN_TOKEN}`;
        await importFromContent(engine, revAtom.slug, serializeMarkdown(revAtom.frontmatter, userBodyB, '', { type: 'atom', title: `Claim ${WITHDRAWN_TOKEN}`, tags: [] }), { sourceId: srcRevert, noEmbed: true });
        await importFromContent(engine, revAtom.slug, serializeMarkdown(revAtom.frontmatter, `User text C ${WITHDRAWN_TOKEN}`, '', { type: 'atom', title: `Claim ${WITHDRAWN_TOKEN}`, tags: [] }), { sourceId: srcRevert, noEmbed: true });
        await importFromContent(engine, revAtom.slug, serializeMarkdown(revAtom.frontmatter, userBodyB, '', { type: 'atom', title: `Claim ${WITHDRAWN_TOKEN}`, tags: [] }), { sourceId: srcRevert, noEmbed: true });

        const visHandSlug = 'atoms/hand-vis-edited';
        await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'import' } }, () => importFromContent(
          tx,
          visHandSlug,
          serializeMarkdown({ source_slug: SOURCE_SLUG, source_quote: WITHDRAWN_TOKEN, source_quote_verified: true, extracted_by: 'extract_atoms-v0.41.2.1', visibility: 'world' },
            `Hand-written vis test ${WITHDRAWN_TOKEN}`, '', { type: 'atom', title: 'Hand vis', tags: [] }),
          { sourceId: srcRevert, noEmbed: true },
        )));
        await engine.transaction(tx => withWriteTrust(tx, { tier: 'agent_written', origin: { channel: 'import' } }, () => importFromContent(
          tx,
          visHandSlug,
          serializeMarkdown({ source_slug: SOURCE_SLUG, source_quote: WITHDRAWN_TOKEN, source_quote_verified: true, extracted_by: 'extract_atoms-v0.41.2.1', visibility: 'private' },
            `Hand-written vis test ${WITHDRAWN_TOKEN}`, '', { type: 'atom', title: 'Hand vis', tags: [] }),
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
          expect((await runExtract(engine, srcSeg, stubModel('full', [WITHDRAWN_TOKEN, WITHDRAWN_TOKEN_2, RETAINED_TOKEN]))).status).toBe('ok');
          const segAtoms = await liveAtoms(engine, srcSeg);
          const normalSibling = segAtoms.find(a => a.frontmatter.source_quote === WITHDRAWN_TOKEN)!;
          const segmentedAtom = segAtoms.find(a => a.frontmatter.source_quote === WITHDRAWN_TOKEN_2)!;
          await withUnmanagedSql(engine, managed, () => engine.transaction(tx => withWriteTrust(
            tx,
            { tier: 'agent_written', origin: { channel: 'derive:atoms' } },
            () => importFromContent(
              tx,
              segmentedAtom.slug,
              serializeMarkdown(segmentedAtom.frontmatter, `${segmentedAtom.body}\n\n${'z'.repeat(1_200_000)}`, '', { type: 'atom', title: `Claim ${WITHDRAWN_TOKEN_2}`, tags: [] }),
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
          expect(await remoteReadsToken(engine, srcSeg, normalSibling.slug, WITHDRAWN_TOKEN)).toBe(false);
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
            const target = (await liveAtoms(engine, sourceId)).find(a => a.frontmatter.source_quote === WITHDRAWN_TOKEN);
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

          expect((await runExtract(engine, sourceId, stubModel('full', [WITHDRAWN_TOKEN, WITHDRAWN_TOKEN_2, RETAINED_TOKEN]))).status).toBe('ok');
          const atoms = await liveAtoms(engine, sourceId);
          const unchangedTarget = atoms.find(a => a.frontmatter.source_quote === WITHDRAWN_TOKEN)!;
          const racedTarget = atoms.find(a => a.frontmatter.source_quote === WITHDRAWN_TOKEN_2)!;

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
                [sourceId, racedTarget.slug, `User edited copy keeping ${WITHDRAWN_TOKEN_2}.`,],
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
          expect(rAfter1?.body).toBe(`User edited copy keeping ${WITHDRAWN_TOKEN_2}.`);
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
          expect(rAfter2?.body).toBe(`User edited copy keeping ${WITHDRAWN_TOKEN_2}.`);
          expect(await countExtractAtomsBacklog(engine, sourceId)).toBe(0);
        }

        // Case B: Concurrent extractor rewrite (unrecorded derive:atoms update) -> Run 1 defers, Run 2 retires at the fresh identity.
        await setManaged(engine, false);
        const srcExt = await seedSource(engine, false);
        expect((await runExtract(engine, srcExt, stubModel('full'))).status).toBe('ok');
        const extTarget = (await liveAtoms(engine, srcExt)).find(a => a.frontmatter.source_quote === WITHDRAWN_TOKEN)!;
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
                [srcExt, extTarget.slug, `Extractor rewrite still repeating ${WITHDRAWN_TOKEN}.`,],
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
        expect(await remoteReadsToken(engine, srcExt, extTarget.slug, WITHDRAWN_TOKEN)).toBe(false);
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
                const atoms = [WITHDRAWN_TOKEN, WITHDRAWN_TOKEN_2, RETAINED_TOKEN]
                  .filter(token => prompt.includes(token))
                  .map(token => ({ title: `Claim ${token}`, body: `Launch review states ${token}.`, atom_type: 'insight', source_quote: token }));
                const text = JSON.stringify(atoms);
                return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
              }) as never,
            });
            expect((await runExtract(engine, sourceId, onlyQuotedModel())).status).toBe('ok');
            const before = await liveAtoms(engine, sourceId);
            expect(before).toHaveLength(3);
            const w1 = before.find(a => a.frontmatter.source_quote === WITHDRAWN_TOKEN)!;
            const w2 = before.find(a => a.frontmatter.source_quote === WITHDRAWN_TOKEN_2)!;
            const kept = before.find(a => a.frontmatter.source_quote === RETAINED_TOKEN)!;

            if (dropLedger) {
              await withUnmanagedSql(engine, managed, () => engine.executeRaw('DELETE FROM derived_generations WHERE source_id = $1', [sourceId]));
            }
            await withdrawClaim(engine, sourceId, managed, WITHDRAWN_CLAIM);
            await withdrawClaim(engine, sourceId, managed, WITHDRAWN_CLAIM_2);

            expect((await runExtract(engine, sourceId, onlyQuotedModel())).status).toBe('ok');
            const after = await liveAtoms(engine, sourceId);
            expect(after.map(a => a.slug)).toEqual([kept.slug]);
            expect(await remoteReadsToken(engine, sourceId, w1.slug, WITHDRAWN_TOKEN)).toBe(false);
            expect(await remoteReadsToken(engine, sourceId, w2.slug, WITHDRAWN_TOKEN_2)).toBe(false);
            expect(await remoteReadsToken(engine, sourceId, kept.slug, RETAINED_TOKEN)).toBe(true);
            expect(await countExtractAtomsBacklog(engine, sourceId)).toBe(0);
          }
        }

        // Managed lock-time confirmation race: owner confirms atom after planning and before activation -> not deleted.
        await setManaged(engine, true);
        const srcConfRace = await seedSource(engine, true);
        expect((await runExtract(engine, srcConfRace, stubModel('full'))).status).toBe('ok');
        const confRaceAtom = (await liveAtoms(engine, srcConfRace)).find(a => a.frontmatter.source_quote === WITHDRAWN_TOKEN)!;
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
        const touchedAtom = (await liveAtoms(engine, srcTouched)).find(a => a.frontmatter.source_quote === WITHDRAWN_TOKEN)!;
        await engine.executeRaw('DELETE FROM derived_generations WHERE source_id = $1', [srcTouched]);
        await engine.executeRaw('DELETE FROM extract_atoms_page_state WHERE source_incarnation = (SELECT incarnation FROM sources WHERE id = $1)', [srcTouched]);
        await withdrawClaim(engine, srcTouched, false);
        await engine.executeRaw("UPDATE pages SET updated_at = now() + interval '5 minutes' WHERE source_id = $1 AND slug = $2", [srcTouched, touchedAtom.slug]);
        expect(await countExtractAtomsBacklog(engine, srcTouched)).toBeGreaterThan(0);
        expect((await runExtract(engine, srcTouched, stubModel('empty'))).status).toBe('ok');
        const [touchedAfter] = await engine.executeRaw<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id = $1 AND slug = $2', [srcTouched, touchedAtom.slug]);
        expect(touchedAfter?.deleted).toBe(true);
        expect(await remoteReadsToken(engine, srcTouched, touchedAtom.slug, WITHDRAWN_TOKEN)).toBe(false);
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
        const target = (await liveAtoms(engine, sourceId)).find(a => a.frontmatter.source_quote === WITHDRAWN_TOKEN);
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
  });
}
