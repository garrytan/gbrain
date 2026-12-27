import type { BrainEngine } from '../engine.ts';
import { OperationError } from '../ops/contract.ts';
import { getCode } from '../retry-matcher.ts';
import { parseRowCells, isSeparatorRow, stripStrikethrough } from '../fence-shared.ts';
import { WITHDRAWAL_LIMITS, ambiguousWithdrawalFenceSegments, chunkJsonRows, withdrawalFenceBlocks, withdrawalMatchBatches } from './withdrawal-overlay.ts';
import { fenceTooLargeError, readStoredFence } from '../page-body/read-range.ts';
import { FENCE_MAX_BYTES } from '../page-body/limits.ts';
import type { BodyRegion } from '../page-body/types.ts';
import { claimChunkKeySql, claimKeySql, holdsFactsFenceSql } from './withdrawal-schema.ts';
import { onOwnedMemoryPageSql } from '../access/member-facts.ts';
import { factInputGoneSql } from './private-fact-pages.ts';
import type { WithdrawalDiscoveryCandidate, WithdrawalDiscoveryKey } from '../engine-sql/withdrawal-discovery.ts';

export { WITHDRAWAL_LIMITS, chunkJsonRows, withdrawalMatchBatches };
export interface WithdrawalTarget { slug: string; page_id: number; revision: string }
/** `subject` is the ledger subject ('*' = every entity); `claim` is the fact text when the caller already holds it. */
export interface WithdrawalClaim { visibility: string; fact_hash: string; subject?: string | null; claim?: string | null }
interface ChunkRow { id: number; page_id: number; slug: string; chunk_text: string }
interface KeyedClaim { visibility: string; fact_hash: string; subject: string; norm: string | null }

const RECOVERY = 'See docs/guides/concurrent-writes.md#withdrawal-recovery.';

function refuse(code = 'withdrawal_capacity'): never {
  throw new OperationError(code, 'Withdrawal discovery could not prove a bounded complete target set. This attempt committed no withdrawal or page changes; earlier durable intent remains retained.',
    `Do not retry unchanged or split/delete the source. Keep mutation workers quiesced and inspect the source with the host operator; repair malformed fact fences before retrying. ${RECOVERY}`);
}

/** #13271: the search for the claim ran out of time, which says nothing about the pages or their fences. */
export const WITHDRAWAL_TIME_LIMIT = { message: 'Looking for this claim across the source hit a time limit, so this attempt changed nothing.',
  suggestion: `Retry when the database is less busy. ${RECOVERY}` } as const;
/** The same for a forget. No way around it is offered: on another page, people who cannot read the fact now could read it. */
export const FORGET_TIME_LIMIT = { message: 'Looking for this claim across the source hit a time limit, so nothing was changed and the fact is still active.',
  suggestion: `Retry when the database is less busy. Do not save the text on another page to forget it there: people who cannot read it now could read it on that page. ${RECOVERY}` } as const;
function refuseTimeLimit(limit: { message: string; suggestion: string } = WITHDRAWAL_TIME_LIMIT): never {
  throw new OperationError('withdrawal_capacity', limit.message, limit.suggestion);
}

async function refuseAffected(engine: BrainEngine, sourceId: string, affected: Set<number>): Promise<never> {
  const sample = await engine.readWithdrawalDiscovery({ kind: 'sample_slugs', sourceId, ids: [...affected] });
  throw new OperationError('withdrawal_capacity',
    `This claim is carried by more than ${WITHDRAWAL_LIMITS.targets} pages (${affected.size} matched before discovery stopped), the bound for one atomic withdrawal. Source size is not the limit. Nothing was committed; earlier durable intent remains retained.`,
    `Reduce the pages that carry this claim, then retry: forget the entity-scoped copies of the fact first (each changes only its own entity's pages), or edit the claim out of pages that should not carry it. Matched pages include: ${sample.map(row => row.slug).join(', ')}. ${RECOVERY}`);
}

export function ambiguousFenceClaims(body: string): Array<{ claim: string; visibility: string | null }> {
  const claims: Array<{ claim: string; visibility: string | null }> = [];
  for (const segment of ambiguousWithdrawalFenceSegments(body)) {
    let sawHeader = false;
    let claimIdx = 1;
    let visIdx = 4;
    for (const line of segment.split('\n')) {
      const cells = parseRowCells(line);
      if (!cells || isSeparatorRow(cells)) continue;
      const lower = cells.map(c => c.trim().toLowerCase());
      if (!sawHeader && !/^\d+$/.test(lower[0] ?? '') && lower.includes('claim') && lower.includes('kind')) {
        sawHeader = true;
        claimIdx = lower.indexOf('claim');
        visIdx = lower.indexOf('visibility');
        continue;
      }
      if (/^\d+$/.test(lower[0] ?? '')) sawHeader = true;
      if (lower[claimIdx] === 'claim') continue;
      const { text, struck } = stripStrikethrough((cells[claimIdx] ?? '').trim());
      const rawVis = visIdx >= 0 ? cells[visIdx]?.toLowerCase() : undefined;
      if (!struck && text) claims.push({ claim: text, visibility: rawVis && ['private', 'world'].includes(rawVis) ? rawVis : null });
    }
  }
  return claims;
}

/** A fence's claims as discovery matches them: every row of a clean block, and every ambiguous row. */
function fenceClaims(id: number, slug: string, body: string): Array<{ id: number; slug: string; claim: string; visibility: string | null; ambiguous: boolean }> {
  return [
    ...withdrawalFenceBlocks(body).filter(block => !block.parsed.warnings.length).flatMap(block => block.parsed.facts.map(f => ({ id, slug, claim: f.claim, visibility: f.visibility, ambiguous: false }))),
    ...ambiguousFenceClaims(body).map(f => ({ id, slug, ...f, ambiguous: true })),
  ];
}

/**
 * Wave B (spec 11): every live facts fence of a segmented page that a forced
 * cut split (its slots carry `open_start`), read from its begin marker through
 * its end marker across the cuts (readStoredFence: a cut inside either marker
 * leaves part of it outside every slot) and kept when its lowered text holds
 * every token of a claim keyed to the page. Private rows never reach chunks, so
 * this is the only scan that sees them. A fence above FENCE_MAX_BYTES is
 * refused, never skipped. Keyset by (page, region, fence start); one fence in
 * memory.
 */
async function* splitFactsFences(engine: BrainEngine, sourceId: string, keyed: readonly KeyedClaim[], subjects: string[] | null, deadline: number):
  AsyncIterable<{ id: number; slug: string; fence: string }> {
  for (let after: [number, string, number] = [0, '', -1]; ;) {
    if (performance.now() > deadline) refuseTimeLimit();
    const fences = await engine.readWithdrawalDiscovery({ kind: 'split_fence_slots', sourceId, subjects, after, limit: WITHDRAWAL_LIMITS.batch });
    for (const f of fences) {
      if (performance.now() > deadline) refuseTimeLimit();
      // Its slots hold part of the fence (a cut inside a marker leaves the marker's bytes outside them), so slots over the
      // bound prove the fence is, before any of it is read.
      if (Number(f.bytes) > FENCE_MAX_BYTES) throw fenceTooLargeError(f.slug, sourceId, Number(f.bytes));
      const fence = await readStoredFence(engine, { id: Number(f.page_id), slug: f.slug, sourceId }, f.region as BodyRegion, Number(f.open_start));
      const lowered = fence.toLowerCase();
      if (keyed.some(k => (k.subject === '*' || k.subject === f.slug) && (k.norm ?? '').split(' ').filter(Boolean).every(token => lowered.includes(token)))) {
        yield { id: Number(f.page_id), slug: f.slug, fence };
      }
    }
    if (fences.length < WITHDRAWAL_LIMITS.batch) return;
    const last = fences[fences.length - 1]!;
    after = [Number(last.page_id), last.region, Number(last.open_start)];
  }
}

/**
 * Claim-keyed discovery. Every fence row, chunk row or whole chunk whose
 * fingerprint equals the claim contains each of the claim's normalized tokens
 * as a substring of its lowercased text (normalization only turns punctuation
 * and whitespace into token boundaries), so pages and chunks are shortlisted
 * in SQL by those tokens, streamed by keyset, then verified exactly. Work and
 * the target bound scale with the claim's affected set, never with source size.
 */
export async function discoverWithdrawalTargets(engine: BrainEngine, sourceId: string, claims: readonly WithdrawalClaim[]): Promise<WithdrawalTarget[]> {
  if (!claims.length) return [];
  if (claims.length > WITHDRAWAL_LIMITS.targets) refuse();
  const deadline = performance.now() + WITHDRAWAL_LIMITS.scanMs;
  const keyed: KeyedClaim[] = await engine.readWithdrawalDiscovery({ kind: 'claim_keys', sourceId,
    claims: claims.map(c => ({ visibility: c.visibility, fact_hash: c.fact_hash, subject: c.subject ?? '*', claim: c.claim ?? null })) });
  const keyList: WithdrawalDiscoveryKey[] = keyed.map(k => ({ ...k,
    patterns: (k.norm ? k.norm.split(' ').filter(Boolean) : []).map(token => `%${token.replace(/[\\%_]/g, '\\$&')}%`),
  }));
  const keys = JSON.stringify(keyList);
  const subjects = keyed.some(k => k.subject === '*') ? null : [...new Set(keyed.map(k => k.subject))];
  const affected = new Set<number>();
  const provenance = await engine.executeRaw<{ id: number }>(`SELECT DISTINCT p.id
    FROM jsonb_to_recordset($2::text::jsonb) k(visibility text,fact_hash text,subject text,norm text)
    JOIN facts f ON f.source_id=$1 AND f.visibility=k.visibility
      AND gbrain_fact_fingerprint(f.fact)=COALESCE(encode(sha256(convert_to(k.norm,'UTF8')),'hex'),k.fact_hash)
      AND (k.subject='*' OR f.entity_slug=k.subject OR (${onOwnedMemoryPageSql('f')} AND f.source_markdown_slug=k.subject))
    JOIN pages p ON p.source_id=f.source_id AND p.slug=COALESCE(f.source_markdown_slug,f.entity_slug)`, [sourceId, keys]);
  for (const row of provenance) affected.add(row.id);
  if (affected.size > WITHDRAWAL_LIMITS.targets) await refuseAffected(engine, sourceId, affected);
  const match = async (candidates: WithdrawalDiscoveryCandidate[]) => {
    for (const incoming of withdrawalMatchBatches(candidates)) {
      if (performance.now() > deadline) refuseTimeLimit();
      const matches = await engine.readWithdrawalDiscovery({ kind: 'claim_matches', incoming, keys: keyList });
      if (matches.some(row => row.ambiguous)) refuse('withdrawal_provenance');
      for (const row of matches) affected.add(row.id);
      if (affected.size > WITHDRAWAL_LIMITS.targets) await refuseAffected(engine, sourceId, affected);
    }
  };
  const shortlist = (text: string) => `lower(${text}) LIKE ALL(k.patterns)`;
  for (let after = 0; ;) {
    if (performance.now() > deadline) refuseTimeLimit();
    const pages = await engine.executeRaw<{ id: number; slug: string; compiled_truth: string; timeline: string }>(`SELECT p.id,p.slug,p.compiled_truth,p.timeline FROM pages p
      WHERE p.source_id=$1 AND p.id>$3 AND ($5::text[] IS NULL OR p.slug=ANY($5::text[]))
        AND ${holdsFactsFenceSql('p.')}
        AND EXISTS (SELECT 1 FROM jsonb_to_recordset($2::text::jsonb) k(subject text,patterns text[])
          WHERE (k.subject='*' OR k.subject=p.slug) AND ((${shortlist('p.compiled_truth')}) OR (${shortlist('p.timeline')})))
      ORDER BY p.id LIMIT $4`, [sourceId, keys, after, WITHDRAWAL_LIMITS.batch, subjects]);
    await match(pages.flatMap(page => [page.compiled_truth, page.timeline].flatMap(body => fenceClaims(page.id, page.slug, body))));
    if (pages.length < WITHDRAWAL_LIMITS.batch) break;
    after = pages[pages.length - 1].id;
  }
  // Wave B (spec 11): a segmented page's fences live in its segments; only live rows flagged with facts slots are
  // read, and only each slot's bytes; a fence split by a forced cut is joined across it (splitFactsFences).
  const slotText = `convert_from(substring(t.body from (s->>'start')::int + 1 for (s->>'end')::int - (s->>'start')::int),'UTF8')`;
  for (let after = [0, 0]; ;) {
    if (performance.now() > deadline) refuseTimeLimit();
    const rows = await engine.executeRaw<{ id: number; occurrence_id: string; slug: string; fences: string[] }>(`SELECT p.id,m.occurrence_id::text AS occurrence_id,p.slug,
        ARRAY(SELECT ${slotText} FROM jsonb_array_elements(m.facts_slots) s WHERE NOT s ? 'open_start') AS fences
      FROM page_body_manifest m JOIN pages p ON p.id=m.page_id JOIN page_segment_texts t ON t.source_id=m.source_id AND t.sha256=m.sha256
      WHERE p.source_id=$1 AND p.body_storage='segmented' AND m.gen_to IS NULL AND m.staging_id IS NULL AND m.facts_slots<>'[]'::jsonb
        AND (m.page_id,m.occurrence_id)>($3::int,$6::bigint) AND ($5::text[] IS NULL OR p.slug=ANY($5::text[]))
        AND EXISTS (SELECT 1 FROM jsonb_to_recordset($2::text::jsonb) k(subject text,patterns text[]), jsonb_array_elements(m.facts_slots) s
          WHERE (k.subject='*' OR k.subject=p.slug) AND NOT s ? 'open_start' AND ${shortlist(slotText)})
      ORDER BY m.page_id,m.occurrence_id LIMIT $4`, [sourceId, keys, after[0], WITHDRAWAL_LIMITS.batch, subjects, after[1]]);
    await match(rows.flatMap(row => row.fences.flatMap(fence => fenceClaims(Number(row.id), row.slug, fence))));
    if (rows.length < WITHDRAWAL_LIMITS.batch) break;
    after = [Number(rows[rows.length - 1].id), Number(rows[rows.length - 1].occurrence_id)];
  }
  for await (const split of splitFactsFences(engine, sourceId, keyed, subjects, deadline)) await match(fenceClaims(split.id, split.slug, split.fence));
  const matchChunks = (chunks: ChunkRow[]) => match(chunks.flatMap(chunk => {
    const rows = [{ id: chunk.page_id, slug: chunk.slug, claim: chunk.chunk_text, visibility: null as string | null, ambiguous: false }];
    for (const line of chunk.chunk_text.split('\n')) {
      const cells = parseRowCells(line.slice(Math.max(0, line.indexOf('|'))));
      if (!cells || isSeparatorRow(cells) || !cells[1]) continue;
      const { text, struck } = stripStrikethrough(cells[1]);
      if (!struck) rows.push({ id: chunk.page_id, slug: chunk.slug, claim: text, visibility: ['private', 'world'].includes(cells[4]) ? cells[4] : null, ambiguous: false });
    }
    return rows;
  }));
  // chunk-visibility-ok: a withdrawal must find every stored copy of the claim, staged and retired rows too; only page ids leave this file
  const chunkSql = (which: string) => `SELECT c.id,c.page_id,p.slug,c.chunk_text FROM content_chunks c JOIN pages p ON p.id=c.page_id
      WHERE p.source_id=$1 AND ${which}`;
  if (subjects !== null || keyed.some(k => k.norm === null)) for (let after = 0; ;) {
    if (performance.now() > deadline) refuseTimeLimit();
    const chunks = await engine.executeRaw<ChunkRow>(`${chunkSql('c.id>$3')} AND ($4::text[] IS NULL OR p.slug=ANY($4::text[]))
        AND EXISTS (SELECT 1 FROM jsonb_to_recordset($2::text::jsonb) k(subject text,patterns text[])
          WHERE (k.subject='*' OR k.subject=p.slug) AND ${shortlist('c.chunk_text')})
      ORDER BY c.id LIMIT $5`, [sourceId, keys, after, subjects, WITHDRAWAL_LIMITS.batch]);
    await matchChunks(chunks);
    if (chunks.length < WITHDRAWAL_LIMITS.batch) break;
    after = chunks[chunks.length - 1].id;
  } else {
    // One pass names the chunks that hold every token of a claim, then each is read and matched once. It covers all of a
    // small source's chunks, and only those a claim can sit in (claimChunkKeySql) on a large one. While the key's index is
    // missing or half built, a large source is read whole too: without it every key would read the table. OFFSET 0 keeps
    // each lookup on its index, whatever the planner knows about the keys, and drops other sources' chunks, which the
    // key cannot tell apart, before their text is searched.
    // chunk-visibility-ok: a withdrawal must find every stored copy of the claim, staged and retired rows too; only page ids leave this file
    const large = (await engine.executeRaw(`SELECT 1 FROM pages p CROSS JOIN LATERAL (SELECT 1 FROM content_chunks WHERE page_id=p.id OFFSET 0) c
      WHERE p.source_id=$1 AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('idx_content_chunks_claim_key') AND indisvalid) OFFSET $2 LIMIT 1`, [sourceId, WITHDRAWAL_LIMITS.smallSourceChunks])).length > 0;
    // chunk-visibility-ok: a withdrawal must find every stored copy of the claim, staged and retired rows too; only page ids leave this file
    const covered = large ? `(SELECT '' AS key UNION SELECT left(h.key,n)
        FROM jsonb_to_recordset($2::text::jsonb) k(norm text) CROSS JOIN LATERAL (SELECT ${claimKeySql('k.norm')} AS key) h CROSS JOIN LATERAL generate_series(1,length(h.key)) n) r
      CROSS JOIN LATERAL (SELECT k.id,k.page_id,k.chunk_text FROM (SELECT id,page_id,chunk_text FROM content_chunks WHERE ${claimChunkKeySql('chunk_text')}=r.key OFFSET 0) k
        JOIN pages o ON o.id=k.page_id AND o.source_id=$1 OFFSET 0) c`
      : '(SELECT id FROM pages WHERE source_id=$1) p CROSS JOIN LATERAL (SELECT id,page_id,chunk_text FROM content_chunks WHERE page_id=p.id OFFSET 0) c';
    const ids = await engine.executeRaw<{ id: number }>(`SELECT c.id FROM ${covered}
      WHERE EXISTS (SELECT 1 FROM jsonb_to_recordset($2::text::jsonb) k(patterns text[]) WHERE ${shortlist('c.chunk_text')})`, [sourceId, keys]);
    const sorted = ids.map(row => row.id).sort((a, b) => a - b);
    for (let i = 0; i < sorted.length; i += WITHDRAWAL_LIMITS.batch) {
      if (performance.now() > deadline) refuseTimeLimit();
      await matchChunks(await engine.executeRaw<ChunkRow>(chunkSql('c.id=ANY($2::int[])'), [sourceId, sorted.slice(i, i + WITHDRAWAL_LIMITS.batch)]));
    }
  }
  const targets: WithdrawalTarget[] = await engine.readWithdrawalDiscovery({ kind: 'target_pages', sourceId, ids: [...affected] });
  if (performance.now() > deadline) refuseTimeLimit();
  if (Buffer.byteLength(JSON.stringify(targets)) > WITHDRAWAL_LIMITS.targetBytes) refuse();
  return targets.sort((a, b) => a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
}

export function withdrawalDiscoveryFailure(error: unknown): never {
  if (getCode(error) === '57014') refuseTimeLimit();
  throw error;
}

export function forgetDiscoveryFailure(error: unknown): never {
  if (getCode(error) === '57014' || (error instanceof OperationError && error.message === WITHDRAWAL_TIME_LIMIT.message)) refuseTimeLimit(FORGET_TIME_LIMIT);
  throw error;
}

/**
 * Those of `ids` that are private because a page they came from is gone (gone-page-readers.ts), while their row on the page that
 * holds them still reads world. What takes such a fact back has to reach that row too, or the next read of the page saves the claim again.
 */
export async function factRowsReadingWorld(engine: BrainEngine, sourceId: string, ids: readonly number[]): Promise<number[]> {
  if (!ids.length) return [];
  const held = await engine.executeRaw<{ id: number; fact: string; row_num: number; page_id: number; segmented: boolean; compiled_truth: string | null; timeline: string | null }>(
    `SELECT f.id, f.fact, f.row_num, p.id AS page_id, p.body_storage = 'segmented' AS segmented, p.compiled_truth, p.timeline
      FROM facts f JOIN pages p ON p.source_id = f.source_id AND p.slug = f.source_markdown_slug
      WHERE f.id = ANY($1::bigint[]) AND f.source_id = $2 AND f.visibility = 'private' AND f.row_num IS NOT NULL AND ${factInputGoneSql('f')} ORDER BY f.id`, [[...ids], sourceId]);
  const world: number[] = [];
  for (const fact of held) {
    let found = false;
    const read = (text: string | null) => { found ||= !!text && withdrawalFenceBlocks(text)
      .some(block => block.parsed.facts.some(row => row.active && row.rowNum === Number(fact.row_num) && row.visibility === 'world' && row.claim === fact.fact)); };
    if (fact.segmented) {
      const { rewriteLiveSegmentedFences } = await import('../page-body/segment-rewrite.ts');
      await rewriteLiveSegmentedFences(engine, Number(fact.page_id), async fence => { read(fence); return fence; });
    } else [fact.compiled_truth, fact.timeline].forEach(read);
    if (found) world.push(Number(fact.id));
  }
  return world;
}
