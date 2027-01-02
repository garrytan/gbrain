import type { BrainEngine } from '../engine.ts';
import type { ParsedFact } from '../facts-fence.ts';
import { OperationError, opError, type WithdrawnDetail } from '../ops/contract.ts';
import { fenceOperationError } from '../fence-repair/refusal.ts';
import { strikeFactsFenceRows, withdrawnFact, withdrawalFenceBlocks } from './withdrawal-overlay.ts';
export { FACT_WITHDRAWN_SUGGESTION } from './withdrawal-discovery.ts';
import { ambiguousFenceClaims, discoverWithdrawalTargets, forgetDiscoveryFailure, withdrawalMatchBatches } from './withdrawal-discovery.ts';
import { privateFactLostInput } from './private-fact-pages.ts';
import { transitionTrustProposal } from '../trust/proposals.ts';
import { dropPurgedFenceRows, type PurgedRows } from './purge-overlay.ts';
import { remoteProvenanceFloorSql } from '../search/private-visibility.ts';
import { outcomeMarkerSql } from './audit-sources.ts';
import { coverageActive, noteBelief, readLedgerSource, withBeliefBatch } from '../belief/ledger.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { createPageVersion } from '../page-state/versions.ts';
import { validateSlug } from '../utils.ts';
import { factWithdrawalSubjectSql, onOwnedMemoryPageSql, withdrawalReachedFactSql } from '../access/member-facts.ts';
import { ownedMemorySubjectSql, unbackedEntitySql, unbackedNameSql } from './withdrawal-schema.ts';
import { dropWithdrawnLabels } from '../people/purge.ts';
import { bumpWithdrawalVersion } from '../context/withdrawal-version.ts';
import { oldKey } from '../entities/name-key.ts';

export interface WithdrawalCommit {
  withdrawn: boolean;
  pages: Array<{ sourceId: string; slug: string; revision: string }>;
}

export const FACT_WITHDRAWN_MESSAGE = 'fact_withdrawn: this exact claim was explicitly forgotten in this source and visibility.';
/** DB-first: no filesystem ownership, provider work or root lock is required. */
/**
 * Called inside the withdrawal transaction after the ledger row commits with
 * it: projections derived from the withdrawn claim (beyond pages and chunks,
 * which this module invalidates) register here to invalidate in the same unit.
 */
export type WithdrawalInvalidation = (tx: BrainEngine, w: { sourceId: string; factId: number; subject: string; pages: WithdrawalCommit['pages'] }) => Promise<void>;
const withdrawalInvalidations: WithdrawalInvalidation[] = [];
export function registerWithdrawalInvalidation(fn: WithdrawalInvalidation): void {
  if (!withdrawalInvalidations.includes(fn)) withdrawalInvalidations.push(fn);
}

/** Remove a previously registered withdrawal invalidation callback (primarily for tests and teardown). */
export function unregisterWithdrawalInvalidation(fn: WithdrawalInvalidation): void {
  const idx = withdrawalInvalidations.indexOf(fn);
  if (idx >= 0) withdrawalInvalidations.splice(idx, 1);
}

/** The DB-plane switch for overnight semantic withdrawal review (decide review lane). */
export const REVIEW_WITHDRAW_KEY = 'decide.slots.conflict.review_withdraw';

/**
 * `decide.slots.conflict.review_withdraw`: on unless explicitly turned off. The
 * held-out qualification passed (docs/eval/decisions/p8/SEALED_VERDICTS.md); the
 * lane still proposes only where the conflict slot is on with a decision provider.
 */
export function reviewWithdrawOn(raw: string | null | undefined): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  return v === '' || ['true', 'on', '1', 'yes'].includes(v);
}

/**
 * GST-359 D: the facts a withdrawal admits besides world facts for a remote caller: an attested person's own
 * member-page fact (`memberPage`, positional $4; the caller checked it). Positional $3 is worldOnly.
 */
function withdrawalAdmitSql(excludePrivate?: boolean): string {
  return `AND ($3::boolean=false OR visibility='world' OR (visibility='private' AND source_markdown_slug=$4::text))${excludePrivate ? ` AND ${remoteProvenanceFloorSql('facts')}` : ''}`;
}

type Label = 'private' | 'world';
/**
 * The labels a withdrawal of fact `id` covers its claim under, for `subject` (its own when left out): the fact's, or both when
 * a page that a private fact it ends came from is gone (privateFactLostInput), or when a private fact is taken back whose
 * repetition the page's text still has as `world` (heldRowSaysWorld). A caller that takes back `world` facts only
 * (`worldOnly`) never reaches a private copy of one.
 */
export async function withdrawnLabels(engine: BrainEngine, id: number, sourceId: string, opts: { subject?: string; worldOnly?: boolean } = {}): Promise<Label[]> {
  return (await withdrawalLabels(engine, id, sourceId, opts)).labels;
}

/** withdrawnLabels, and whether `world` is among them only for the row of a repetition: nothing else that the withdrawal reaches is taken back for everyone then. */
async function withdrawalLabels(engine: BrainEngine, id: number, sourceId: string, opts: { subject?: string; worldOnly?: boolean }): Promise<{ labels: Label[]; repeated: boolean }> {
  const reached = (await engine.executeRaw<{ id: number; visibility: Label; live: boolean; slug: string | null; fact: string }>(`SELECT l.id, l.visibility, l.expired_at IS NULL AS live, l.source_markdown_slug AS slug, l.fact FROM facts u
    CROSS JOIN LATERAL (SELECT COALESCE($3::text, ${factWithdrawalSubjectSql('u')}) AS subject) q
    JOIN facts l ON l.source_id=u.source_id AND l.visibility IN ('private','world') AND gbrain_fact_fingerprint(l.fact)=gbrain_fact_fingerprint(u.fact)
      AND (l.id=u.id OR ${withdrawalReachedFactSql('q', 'l')})
    WHERE u.id=$1 AND u.source_id=$2`, [id, sourceId, opts.subject ?? null])).map(row => ({ ...row, id: Number(row.id) }));
  const label = reached.find(row => row.id === Number(id))?.visibility;
  if (!label) return { labels: [], repeated: false };
  if (label === 'world' && opts.worldOnly) return { labels: [label], repeated: false };
  const copies = reached.filter(row => row.visibility === 'private' && (row.live || row.id === Number(id))).map(row => row.id);
  if (copies.length && await privateFactLostInput(engine, 'f.id = ANY($1::bigint[])', [copies])) return { labels: ['private', 'world'], repeated: false };
  const repeated = label === 'private' && await (await import('../trust/fence-guard.ts')).heldRowSaysWorld(engine, sourceId, reached);
  return { labels: repeated ? ['private', 'world'] : [label], repeated };
}

/**
 * What withdrawing fact `id` changes: its claim (the labels it is withdrawn under, fingerprint, subject), whether a withdrawal already
 * covers it, the pages discovery finds carrying the claim for that subject (`affected`), and every page key the
 * withdrawal holds (`slugs`: those pages and the belief streams of the facts it expires). Null when the fact is not
 * visible to the caller. Read-only; forget's preparation (persistence/forget-prepare.ts) and the withdrawal share it.
 * A fact on a member page is withdrawn for that page alone (its subject is the page's slug, GST-359 D).
 */
export async function planFactWithdrawal(engine: BrainEngine, id: number, sourceId: string, worldOnly: boolean, excludePrivate?: boolean, memberPage?: string | null, loadedSubject?: string) {
  const visible = await engine.executeRaw<{ fact: string; fact_hash: string; subject: string; expired: boolean }>(
    `SELECT fact,gbrain_fact_fingerprint(fact) AS fact_hash,${factWithdrawalSubjectSql('facts')} AS subject,expired_at IS NOT NULL AS expired FROM facts WHERE id=$1 AND source_id=$2
      AND NOT ${outcomeMarkerSql('facts')} ${withdrawalAdmitSql(excludePrivate)}`, [id, sourceId, worldOnly, memberPage ?? null]);
  if (!visible.length) return null;
  const { fact, fact_hash, expired } = visible[0], subject = loadedSubject ?? visible[0].subject;
  // Discovery is keyed on the claim and its subject: a subject-scoped
  // withdrawal changes only that entity's pages and its facts' provenance.
  // Only an existing withdrawal covering this subject makes it a no-op.
  const { labels, repeated } = await withdrawalLabels(engine, id, sourceId, { subject: loadedSubject, worldOnly });
  const covered = new Set((await engine.executeRaw<{ visibility: Label }>(`SELECT DISTINCT visibility FROM fact_withdrawals
    WHERE source_id=$1 AND visibility=ANY($2::text[]) AND fact_hash IN ($3,gbrain_fact_fingerprint_v1($5)) AND (subject='*' OR subject=$4)`,
  [sourceId, labels, fact_hash, subject, fact])).map(row => row.visibility));
  const claims = labels.filter(label => !covered.has(label)).map(label => ({ visibility: label, fact_hash, subject, claim: fact }));
  const existing = !claims.length;
  const affected = existing ? [] : await discoverWithdrawalTargets(engine, sourceId, claims).catch(forgetDiscoveryFailure);
  // The belief ledger's streams of the facts this withdrawal expires (fence pages and database-only subjects), locked with the pages.
  const streams = (await engine.executeRaw<{ slug: string }>(`SELECT DISTINCT COALESCE(source_markdown_slug, entity_slug) AS slug FROM facts
    WHERE source_id=$1 AND visibility=ANY($2::text[]) AND gbrain_fact_fingerprint(fact)=$3 AND ($4='*' OR entity_slug=$4 OR (${unbackedEntitySql('facts')} AND NOT ${ownedMemorySubjectSql('$4::text')}) OR (${onOwnedMemoryPageSql('facts')} AND source_markdown_slug=$4)) AND expired_at IS NULL
      AND COALESCE(source_markdown_slug, entity_slug) IS NOT NULL`, [sourceId, labels, fact_hash, subject]))
    .map(r => r.slug).filter(slug => { try { validateSlug(slug); return true; } catch { return false; } });
  const slugs = [...new Set([...affected.map(page => page.slug), ...streams])].sort();
  return { labels, repeated, fact, fact_hash, subject, expired: expired === true, existing, affected, slugs };
}

export type FactWithdrawalPlan = NonNullable<Awaited<ReturnType<typeof planFactWithdrawal>>>;

/** A question whether to open a private fact for everyone ends with the fact. */
async function closeWideningQuestions(tx: BrainEngine, sourceId: string, fact: string, subject: string): Promise<void> {
  const [schema] = await tx.executeRaw<{ present: boolean }>("SELECT pg_catalog.to_regclass('public.trust_proposals') IS NOT NULL AS present");
  if (!schema?.present) return;
  for (const { id } of await tx.executeRaw<{ id: number }>(`SELECT DISTINCT tp.id FROM facts f JOIN trust_proposals tp ON tp.related_table='facts' AND tp.related_id=f.id AND tp.status='pending'
      AND tp.action IN ('supersede_fact','confirm') AND tp.before_state->'visibility' IS NOT NULL CROSS JOIN (SELECT $3::text AS subject) q
    WHERE f.source_id=$1 AND f.visibility='private' AND f.expired_at IS NOT NULL AND gbrain_fact_fingerprint(f.fact)=gbrain_fact_fingerprint($2) AND ${withdrawalReachedFactSql('q', 'f')}`, [sourceId, fact, subject])) await transitionTrustProposal(tx, Number(id), 'pending', 'superseded');
}

/** Whether withdrawing fact `id` would expire another active fact with it, among the rows `expireFactsByWithdrawal` reaches. */
export async function withdrawsOtherFacts(engine: BrainEngine, id: number, sourceId: string): Promise<boolean> {
  const rows = await engine.executeRaw(
    `SELECT 1
       FROM (SELECT gbrain_fact_fingerprint(fact) AS fact_hash, ${factWithdrawalSubjectSql('facts')} AS subject FROM facts WHERE id = $1 AND source_id = $2) t
       JOIN facts o ON o.source_id = $2 AND o.visibility = ANY($3::text[]) AND gbrain_fact_fingerprint(o.fact) = t.fact_hash AND o.id <> $1
        AND (t.subject = '*' OR o.entity_slug = t.subject OR (${unbackedEntitySql('o')} AND NOT ${ownedMemorySubjectSql('t.subject')}) OR (${onOwnedMemoryPageSql('o')} AND o.source_markdown_slug = t.subject))
        AND o.expired_at IS NULL AND (o.valid_until IS NULL OR o.valid_until > now()) AND NOT ${outcomeMarkerSql('o')}
      LIMIT 1`, [id, sourceId, await withdrawnLabels(engine, id, sourceId)]);
  return rows.length > 0;
}

export async function recordFactWithdrawal(
  engine: BrainEngine, id: number, sourceId: string, worldOnly = false,
  opts: { requestId?: string; publicationId?: string; semanticReview?: boolean; excludePrivate?: boolean; beliefReport?: { appended: number }; commitMeta?: { found?: boolean; subject?: string; visibility?: string; expiredIds?: number[] }; memberPage?: string;
    /** Pushes out no saved version. A segmented page gets no new one: its history may lack revisions (belief/preimages.ts). */
    keepOldVersions?: boolean;
    /**
     * GBRA-190 G4: the withdrawal is the database half of a coordinated publication (forget-prepare.ts) whose page
     * files the coordinator already published and committed, under page keys and a belief batch the publication holds.
     * Nothing is locked, batched or queued here; the ledger row carries the timestamp the files were struck with, and
     * a discovery that no longer finds exactly `expectedSlugs` refuses `revision_conflict` so the request prepares again.
     */
    publication?: { withdrawnAt: string; expectedSlugs: readonly string[];
      /** Planned in this transaction before a holding page's rows were struck, when its text still said what the repetition was told as. */
      plan?: FactWithdrawalPlan | null };
    /** The withdrawal was made elsewhere and read from Git (withdrawal-files.ts): its own subject and time count, never what this fact would give. */
    loaded?: { subject: string; withdrawnAt: string } } = {},
): Promise<WithdrawalCommit> {
  const admit = withdrawalAdmitSql(opts.excludePrivate);
  let expiredCount = 0;
  return engine.transaction(async tx => {
    // A managed caller takes this EXCLUSIVE source lock before authority,
    // counters and request rows. Repeating an already-held lock is safe.
    if (!opts.publication) await tx.executeRaw('SELECT id FROM sources WHERE id=$1 FOR UPDATE', [sourceId]);
    const plan = opts.publication?.plan ?? await planFactWithdrawal(tx, id, sourceId, worldOnly, opts.excludePrivate, opts.memberPage, opts.loaded?.subject);
    if (!plan) {
      if (opts.commitMeta) { opts.commitMeta.found = false; opts.commitMeta.expiredIds = []; }
      return { withdrawn: false, pages: [] };
    }
    const { affected, slugs, labels, repeated } = plan;
    if (opts.publication) {
      if (JSON.stringify(slugs) !== JSON.stringify([...opts.publication.expectedSlugs].sort())) {
        throw new OperationError('revision_conflict', 'The pages this withdrawal changes moved during preparation.',
          'Read the fact again and submit the forget with a new request_id; nothing was withdrawn.');
      }
    } else await tx.lockPageKeys(slugs.map(slug => ({ sourceId, slug })));
    const rows = await tx.executeRaw<{ visibility: string; fact: string; subject: string }>(
      `SELECT visibility,fact,${factWithdrawalSubjectSql('facts')} AS subject FROM facts WHERE id=$1 AND source_id=$2
        ${admit} FOR UPDATE`, [id, sourceId, worldOnly, opts.memberPage ?? null]);
    if (!rows.length) {
      if (opts.commitMeta) { opts.commitMeta.found = false; opts.commitMeta.expiredIds = []; }
      return { withdrawn: false, pages: [] };
    }
    const row = opts.loaded ? { ...rows[0], subject: opts.loaded.subject } : rows[0];
    if (opts.commitMeta) opts.commitMeta.found = true;
    const ledger = affected.length ? await readLedgerSource(tx, sourceId) : null;
    // W1 (docs/designs/BELIEF_LEDGER.md section 10): the pre-withdrawal body stays readable at its revision.
    if (ledger && coverageActive(ledger.coverage)) {
      for (const page of affected) {
        const preimage = await tx.readPageSnapshot(page.slug, { sourceId, includeDeleted: true });
        if (preimage && !(opts.keepOldVersions && isSegmentedPage(preimage.page))) await createPageVersion(tx, page.slug, sourceId, preimage, { keepOld: opts.keepOldVersions });
      }
    }
    const batch = async (fn: () => Promise<WithdrawalCommit>) => opts.publication ? fn()
      : withBeliefBatch(tx, { sourceId, slugs, publicationId: opts.requestId ?? opts.publicationId ?? null, op: 'forget', pageEventType: 'page.view_changed',
        remote: worldOnly, ...(opts.beliefReport ? { report: opts.beliefReport } : {}) }, fn);
    return batch(async () => {
      // Scoped to the forgotten row's entity: the same claim about another
      // entity stays active and rememberable. A subjectless fact withdraws
      // source-wide ('*'), and so does one on an unbacked name key (GBRA-574),
      // whose rows every withdrawal of the claim reaches, except one on an owned memory page.
      const inserted = await tx.executeRaw(`INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash,withdrawn_at)
        SELECT $1,label,$4,gbrain_fact_fingerprint($3),COALESCE($5::timestamptz,now()) FROM unnest($2::text[]) AS label ON CONFLICT DO NOTHING RETURNING fact_hash`, [sourceId,labels,row.fact,row.subject,opts.publication?.withdrawnAt ?? opts.loaded?.withdrawnAt ?? null]);
      const expiredIds: number[] = [];
      for (const label of labels) expiredIds.push(...(await tx.expireFactsByWithdrawal(sourceId, label, row.fact, row.subject)).map(r => Number(r.id)));
      expiredCount = expiredIds.length;
      // A row on an owned memory page is read again under that page, whose own withdrawals alone cover it there. A repetition takes nothing of somebody else's page along.
      if (labels.length > 1 && !repeated && expiredIds.length) await tx.executeRaw(`INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash,withdrawn_at)
        SELECT DISTINCT w.source_id,w.visibility,f.source_markdown_slug,w.fact_hash,w.withdrawn_at FROM fact_withdrawals w JOIN facts f ON f.source_id=w.source_id AND f.id=ANY($3::bigint[])
          WHERE w.source_id=$1 AND w.fact_hash=gbrain_fact_fingerprint($2) AND w.subject=$4 AND ${onOwnedMemoryPageSql('f')} AND f.source_markdown_slug<>$4 ON CONFLICT DO NOTHING`, [sourceId, row.fact, expiredIds, row.subject]);
      if (labels.includes('private')) await closeWideningQuestions(tx, sourceId, row.fact, row.subject);
      noteBelief({ kind: 'withdrawn', factIds: expiredIds });
      await dropWithdrawnLabels(tx, sourceId, expiredIds);
      if (!inserted.length) {
        if (opts.commitMeta) opts.commitMeta.expiredIds = expiredIds;
        return { withdrawn: false, pages: [] };
      }
      // Overnight semantic review (decide review lane): queued with the ledger row so a late commit is never skipped.
      // Not queued when the caller opted out (`semantic_review: false`, also used by review-accepted withdrawals).
      if (opts.semanticReview !== false && reviewWithdrawOn(await tx.getConfig(REVIEW_WITHDRAW_KEY))) {
        await tx.executeRaw(`INSERT INTO decide_review_queue(kind,source_id,a_ref) VALUES ('withdraw',$1,$2) ON CONFLICT DO NOTHING`, [sourceId, String(id)]);
      }
      // Wave B (spec 11): a segmented page's withdrawn rows are struck in the segment holding the fence, a new
      // generation whose flip retires only the chunks of the occurrences it rewrote.
      const affectedRows = affected.length ? await tx.executeRaw<{ id: number; slug: string; body_storage: string | null; knowledge_revision: string | null; body_generation: number | null }>(
        'SELECT id,slug,body_storage,knowledge_revision::text AS knowledge_revision,body_generation FROM pages WHERE source_id=$1 AND slug=ANY($2::text[])',
        [sourceId, affected.map(page => page.slug)],
      ) : [];
      const priorById = new Map(affectedRows.map(r => [Number(r.id), { revision: r.knowledge_revision, bodyGeneration: r.body_generation == null ? null : Number(r.body_generation) }]));
      const segmented = affectedRows.filter(r => r.body_storage === 'segmented');
      if (segmented.length) {
        const { rewriteLiveSegmentedFences } = await import('../page-body/segment-rewrite.ts');
        for (const page of segmented) await rewriteLiveSegmentedFences(tx, Number(page.id), fence => preserveWithdrawnFenceRows(tx, sourceId, fence, page.slug));
      }
      // Logical revision and projection invalidation commit with the withdrawal.
      // The revision trigger queues durable rebuild work even for unmanaged calls.
      const inline = affected.length ? await tx.executeRaw<{ id: number; slug: string; knowledge_revision: string }>(
        `UPDATE pages SET knowledge_revision=gen_random_uuid(),text_projection_revision=NULL,embedding_signature=NULL
          WHERE source_id=$1 AND slug=ANY($2::text[]) AND body_storage<>'segmented' RETURNING id,slug,knowledge_revision`, [sourceId, affected.map(page => page.slug)]) : [];
      if (inline.length) await tx.executeRaw('DELETE FROM content_chunks WHERE page_id=ANY($1::integer[])', [inline.map(page => page.id)]);
      const segmentedPages = segmented.length ? await tx.executeRaw<{ id: number; slug: string; knowledge_revision: string; body_generation: number | null }>(
        'SELECT id,slug,knowledge_revision,body_generation FROM pages WHERE id=ANY($1::int[])', [segmented.map(page => page.id)]) : [];
      const pages: Array<{ id: number; slug: string; knowledge_revision: string; body_generation?: number | null }> = [...inline, ...segmentedPages];
      if (pages.length) {
        const { advanceCoverageOnFactsFenceRewriteSql } = await import('../engine-sql/derived-coverage.ts');
        const { isMissingDerivedCoverageSchemaError } = await import('./durable-coverage.ts');
        for (const page of pages) {
          const prior = priorById.get(Number(page.id));
          await advanceCoverageOnFactsFenceRewriteSql(tx, {
            pageId: Number(page.id),
            readRevision: page.knowledge_revision,
            bodyGeneration: page.body_generation == null ? null : Number(page.body_generation),
            previousRevision: prior?.revision ?? null,
            previousBodyGeneration: prior?.bodyGeneration ?? null,
            inTransaction: true,
            lockedPage: { id: Number(page.id), knowledgeRevision: page.knowledge_revision, deletedAt: null },
          }).catch(err => { if (!isMissingDerivedCoverageSchemaError(err)) throw err; });
        }
      }
      if (opts.requestId && !opts.publication) {
        await tx.executeRaw(`INSERT INTO persistence_effects(request_id,kind,data,source_id,source_incarnation,worktree_id)
          SELECT $1::uuid,k.kind,$3::text::jsonb,s.id,s.incarnation,b.worktree_id
          FROM sources s LEFT JOIN persistence_source_bindings b ON b.source_id=s.id AND b.source_incarnation=s.incarnation
          CROSS JOIN (VALUES ('withdrawal-mirror'),('git'),('embedding')) AS k(kind)
          WHERE s.id=$2 ON CONFLICT(request_id,kind) DO NOTHING`, [opts.requestId, sourceId, JSON.stringify({ version: 2, targets: pages.map(page => ({ slug: page.slug, page_id: page.id, revision: page.knowledge_revision })).sort((a, b) => a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0) })]);
      }
      const committed = pages.map(page => ({ sourceId, slug: page.slug, revision: page.knowledge_revision }));
      for (const invalidate of withdrawalInvalidations) await invalidate(tx, { sourceId, factId: id, subject: row.subject, pages: committed });
      if (opts.commitMeta) {
        opts.commitMeta.subject = row.subject;
        opts.commitMeta.visibility = labels.includes('world') ? 'world' : row.visibility;
        opts.commitMeta.expiredIds = expiredIds;
      }
      return { withdrawn: true, pages: committed };
    });
  }).then((res) => {
    if (res.withdrawn || expiredCount > 0) bumpWithdrawalVersion();
    return res;
  });
}

// Fingerprint each incoming claim once and unpivot (fp, fp_v1) into scalar
// fact_hash rows so Postgres joins on w.fact_hash = keys.fact_hash (Hash/Merge/
// Index Cond) rather than an OR Join Filter over every (claim, withdrawal) pair.
const FINGERPRINTED_CLAIMS = 'SELECT i.visibility, gbrain_fact_fingerprint(i.claim) AS fp, gbrain_fact_fingerprint_v1(i.claim) AS fp_v1';

async function ambiguousFenceMatchesWithdrawal(engine: BrainEngine, sourceId: string, bodies: readonly string[], subject: string | null): Promise<boolean> {
  const subjectClause = subject !== null ? " AND subject = ANY(ARRAY['*', $3::text])" : '';
  const sql = `WITH incoming AS MATERIALIZED (${FINGERPRINTED_CLAIMS}
      FROM jsonb_to_recordset($2::text::jsonb) i(claim text,visibility text)),
    keys AS (
      SELECT visibility, fp AS fact_hash FROM incoming
      UNION ALL
      SELECT visibility, fp_v1 AS fact_hash FROM incoming WHERE fp_v1 IS DISTINCT FROM fp
    )
    SELECT 1 FROM keys
    JOIN (SELECT visibility, fact_hash FROM fact_withdrawals WHERE source_id=$1${subjectClause}
      UNION ALL SELECT visibility, fact_hash FROM fact_purges WHERE source_id=$1${subjectClause}) w
      ON w.fact_hash = keys.fact_hash
      AND (keys.visibility IS NULL OR w.visibility = keys.visibility) LIMIT 1`;
  for (const batch of withdrawalMatchBatches(bodies.flatMap(ambiguousFenceClaims))) {
    const params = subject !== null ? [sourceId, JSON.stringify(batch), subject] : [sourceId, JSON.stringify(batch)];
    const rows = await engine.executeRaw(sql, params);
    if (rows.length) return true;
  }
  return false;
}

async function withdrawalDates(engine: BrainEngine, sourceId: string, facts: readonly ParsedFact[], subject: string | null): Promise<Map<number,string>> {
  const dates = new Map<number, string>();
  const subjectClause = subject !== null ? " AND w.subject = ANY(ARRAY['*', $3::text])" : '';
  const sql = `WITH incoming AS MATERIALIZED (${FINGERPRINTED_CLAIMS}, i.row_num
      FROM jsonb_to_recordset($2::text::jsonb) AS i(row_num integer,claim text,visibility text)),
    keys AS (
      SELECT row_num, visibility, fp AS fact_hash FROM incoming
      UNION ALL
      SELECT row_num, visibility, fp_v1 AS fact_hash FROM incoming WHERE fp_v1 IS DISTINCT FROM fp
    )
    SELECT keys.row_num, min(w.withdrawn_at)::text AS withdrawn_at FROM keys
    JOIN fact_withdrawals w ON w.source_id=$1 AND w.visibility=keys.visibility
      AND w.fact_hash=keys.fact_hash${subjectClause}
    GROUP BY keys.row_num`;
  for (const batch of withdrawalMatchBatches(facts.map(f => ({ row_num: f.rowNum, claim: f.claim, visibility: f.visibility })))) {
    const params = subject !== null ? [sourceId, JSON.stringify(batch), subject] : [sourceId, JSON.stringify(batch)];
    const rows = await engine.executeRaw<{ row_num: number; withdrawn_at: string }>(sql, params);
    for (const row of rows) dates.set(row.row_num, new Date(row.withdrawn_at).toISOString().slice(0,10));
  }
  return dates;
}

/**
 * Overlay stale source files before hashing/chunking, retaining an explicit
 * retraction. Fence rows belong to the page's entity, so pass the page slug
 * as `subject`; without it every subject's withdrawal applies (conservative).
 * `left` collects the numbers of the rows a purge left out.
 */
export async function preserveWithdrawnFenceRows(engine: BrainEngine, sourceId: string, body: string, subject?: string, left?: PurgedRows): Promise<string> {
  body = await dropPurgedFenceRows(engine, sourceId, body, subject, left);
  if (!body.includes('gbrain:facts:begin')) return body;
  const blocks = withdrawalFenceBlocks(body);
  for (const block of blocks.reverse()) {
    // Preserve malformed-fence diagnostics; never re-render a partial parse.
    if (block.parsed.warnings.length) continue;
    const dates = await withdrawalDates(engine, sourceId, block.parsed.facts, subject ?? null);
    if (!dates.size) continue;
    const strikeRows = new Map<number, ParsedFact>();
    for (const f of block.parsed.facts) {
      const date = dates.get(f.rowNum);
      if (date) strikeRows.set(f.rowNum, withdrawnFact(f, date));
    }
    body = body.slice(0, block.start) + strikeFactsFenceRows(body.slice(block.start, block.end), strikeRows) + body.slice(block.end);
  }
  return body;
}

/**
 * Refuse provider-free preparation that raced a newly committed withdrawal.
 * `subject` is the page slug the prepared body belongs to (see
 * preserveWithdrawnFenceRows); without it every subject's withdrawal counts.
 */
export async function assertPreparedFactWithdrawals(engine: BrainEngine, sourceId: string, body: string, timeline: string, subject?: string): Promise<void> {
  const changed = await preserveWithdrawnFenceRows(engine, sourceId, body, subject) !== body ||
    await preserveWithdrawnFenceRows(engine, sourceId, timeline, subject) !== timeline;
  const blocked = await ambiguousFenceMatchesWithdrawal(engine, sourceId, [body, timeline], subject ?? null);
  if (changed) {
    throw new OperationError('revision_conflict', 'A fact withdrawal changed during import preparation. Retry the import.',
      'Read the current page revision, then submit the updated import with a new request_id.');
  }
  if (blocked) {
    // Typed invalid_fence, wire invalid_params (E6): a managed sync holds this file instead of blocking.
    const section = await ambiguousFenceMatchesWithdrawal(engine, sourceId, [body], subject ?? null) ? 'body' : 'timeline';
    throw fenceOperationError({ reason: 'withdrawn_claim_in_malformed_fence', fence: 'facts', section, rows: [], columns: [], line: null }, subject, sourceId);
  }
}

/**
 * Explicit remember is not an implicit restore operation for that entity. A purged claim counts as withdrawn for every writer.
 * A null `visibility` matches a withdrawal or purge at any visibility: automatic writers never admit a claim forgotten at
 * another visibility, so narrowing the default visibility cannot bring it back.
 */
export async function isFactWithdrawn(
  engine: BrainEngine, sourceId: string, visibility: string | null, claim: string, entitySlug: string | null, memberPage: string | null = null,
): Promise<boolean> {
  // GST-359 D: `memberPage` (a claim saved on a member page) also matches that page's own withdrawals.
  const rows = await engine.executeRaw(`SELECT 1 FROM fact_withdrawals
    WHERE source_id=$1 AND ($2::text IS NULL OR visibility=$2) AND fact_hash IN (gbrain_fact_fingerprint($3),gbrain_fact_fingerprint_v1($3))
      AND (subject = '*' OR subject = $4::text OR subject = $5::text)
    UNION ALL SELECT 1 FROM fact_purges WHERE source_id=$1 AND ($2::text IS NULL OR visibility=$2) AND fact_hash=gbrain_fact_fingerprint($3)
      AND (subject = '*' OR subject = $4::text) LIMIT 1`, [sourceId,visibility,claim,entitySlug,memberPage]);
  // GST-7207: a claim forgotten under the key its name had before stays forgotten.
  const before = oldKey(entitySlug);
  return rows.length > 0 || before !== null && isFactWithdrawn(engine, sourceId, visibility, claim, before);
}

/**
 * Whether the insert guard would save a claim about `entitySlug`, a name without a page, as withdrawn: a withdrawal of it about anybody reaches such a name
 * (unbackedEntitySql), unless it is one of an owned memory page.
 */
export async function isUnbackedClaimWithdrawn(engine: BrainEngine, sourceId: string, visibility: string, claim: string, entitySlug: string): Promise<boolean> {
  return (await engine.executeRaw(`SELECT 1 FROM fact_withdrawals WHERE source_id=$1 AND visibility=$2 AND fact_hash IN (gbrain_fact_fingerprint($3),gbrain_fact_fingerprint_v1($3))
    AND NOT ${ownedMemorySubjectSql('subject')} AND ${unbackedNameSql('$4::text', '$1')} LIMIT 1`, [sourceId, visibility, claim, entitySlug])).length > 0;
}

export async function isBoundFactWithdrawn(
  engine: BrainEngine, sourceId: string, visibility: string | null, claim: string, entitySlug: string | null, originalSubject?: string | null,
): Promise<boolean> {
  if (await isFactWithdrawn(engine, sourceId, visibility, claim, entitySlug)) return true;
  return originalSubject != null && originalSubject !== entitySlug && isFactWithdrawn(engine, sourceId, visibility, claim, originalSubject);
}

/** #5575: the claim matches a purge tombstone (the facts guard raises the same typed code on insert). */
export async function isFactPurged(engine: BrainEngine, sourceId: string, visibility: string, claim: string, entitySlug: string | null): Promise<boolean> {
  const before = oldKey(entitySlug);
  return await engine.isFactPurged(sourceId, visibility, claim, entitySlug) || before !== null && engine.isFactPurged(sourceId, visibility, claim, before);
}

/**
 * Writers check this before isFactWithdrawn so a purged claim refuses with typed purged_content, before any provider work.
 * A purge at either visibility refuses the claim.
 */
export async function assertFactNotPurged(engine: BrainEngine, sourceId: string, input: { fact: string; entity_slug: string | null }): Promise<void> {
  if (!await isFactPurged(engine, sourceId, 'world', input.fact, input.entity_slug)
    && !await isFactPurged(engine, sourceId, 'private', input.fact, input.entity_slug)) return;
  throw opError('purged_content', 'purged_content: this claim was purged from this source and cannot be saved again.',
    'Purged content stays out of the brain. If it is still true, remember it in new words; only the owner can clear a purge tombstone.');
}

export const WITHDRAWN_DETAIL_VERSION = 1;
/** The bounded, versioned `error_detail` a `fact_withdrawn` refusal stores, so a failed receipt keeps its `withdrawn` object. */
export interface WithdrawalFailureDetail { origin: 'withdrawal'; withdrawn: WithdrawnDetail & { version: typeof WITHDRAWN_DETAIL_VERSION } }

export function withdrawalFailureDetail(error: Pick<OperationError, 'withdrawn'>): WithdrawalFailureDetail | undefined {
  return error.withdrawn ? { origin: 'withdrawal', withdrawn: { version: WITHDRAWN_DETAIL_VERSION, ...error.withdrawn } } : undefined;
}

/** The `withdrawn` object a stored `error_detail` carries, validated field by field, or undefined. */
export function withdrawnFromDetail(detail: unknown): WithdrawnDetail | undefined {
  if (!detail || typeof detail !== 'object' || (detail as { origin?: unknown }).origin !== 'withdrawal') return undefined;
  const w = (detail as { withdrawn?: Record<string, unknown> }).withdrawn;
  if (!w || w.version !== WITHDRAWN_DETAIL_VERSION || typeof w.at !== 'string' || !Number.isFinite(Date.parse(w.at))) return undefined;
  if (typeof w.subject !== 'string' || !w.subject || w.subject.length > 500 || (w.visibility !== 'world' && w.visibility !== 'private')) return undefined;
  return { at: w.at, subject: w.subject, visibility: w.visibility };
}
