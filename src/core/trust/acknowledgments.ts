/**
 * Revision-bound, strictly non-promoting owner acknowledgments for trust review
 * warnings (#11935), plus the canonical imported-transcript classifier shared
 * by review grouping and benign metadata-only edit_page preservation.
 *
 * NON-NEGOTIABLE SECURITY INVARIANT:
 * Acknowledging a warning updates ONLY write_gate_receipts (acknowledged_at,
 * acknowledged_by, acknowledged_revision). It NEVER modifies pages.trust_tier,
 * facts.trust_tier, frontmatter, or trust.agent_activation, and it NEVER
 * relaxes activationSuppressedSql.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { Principal } from '../persistence/model.ts';
import { opError } from '../ops/contract.ts';
import { ACTIVATION_REASON_FAMILIES, ACTIVATION_TIER_CEILING } from '../eligibility/sql.ts';
import { hasReceiptAckColumns } from '../write-gate-store.ts';
export { hasReceiptAckColumns };
import { isQuarantined } from '../quarantine.ts';
import { CONNECTOR_AUTHOR_PREFIX, LEGACY_AUTHOR_PREFIX, TRUSTED_IMPORTER_VIAS } from '../persistence/content-author-schema.ts';
import { principalLabel } from './allow-rules.ts';
import { readPageTrustState } from './page-handlers.ts';
import { formatTrustRef, pageRef, resolvePageRef, type TrustRef } from './refs.ts';
import { compareTrust, storedTrustTier, TRUST_TIERS, trustLabel, type TrustTier } from './tier.ts';
import type { OwnerActionPreview, OwnerActionResult } from './owner-actions.ts';

const ACTIVATION_FAMILIES_SQL = ACTIVATION_REASON_FAMILIES.map(f => `'${f}'`).join(',');
const VALID_TRUST_TIERS_SQL = TRUST_TIERS.map(t => `'${t}'`).join(', ');

/**
 * Canonical page acknowledgment token binding `pages.knowledge_revision` and
 * normalized `pages.trust_tier` so tier-only downgrades (e.g. `propagateTierLowering`)
 * invalidate prior acknowledgments immediately even when `knowledge_revision`
 * does not advance.
 */
export function pageAckRevision(knowledgeRevision: string, tier: TrustTier): string {
  return `${knowledgeRevision}@${tier}`;
}

/** SQL mirror of `pageAckRevision` matching `storedTrustTier`. */
export function pageAckRevisionSql(alias: string): string {
  return `(${alias}.knowledge_revision::text || '@' || CASE WHEN ${alias}.trust_tier IN (${VALID_TRUST_TIERS_SQL}) THEN ${alias}.trust_tier ELSE 'unknown' END)`;
}

/**
 * Deterministic SQL digest of a fact's material content columns (TRUST_CONTENT_COLUMNS.facts
 * plus source and trust_tier). Any material change to the fact changes this digest,
 * automatically invalidating any prior revision-bound acknowledgment.
 */
export function factAckRevisionSql(alias: string): string {
  return `encode(sha256(convert_to(jsonb_build_array(
    COALESCE(${alias}.fact, ''),
    COALESCE(${alias}.entity_slug, ''),
    COALESCE(${alias}.kind, ''),
    COALESCE(${alias}.claim_metric, ''),
    COALESCE(${alias}.claim_value::text, ''),
    COALESCE(${alias}.claim_unit, ''),
    COALESCE(${alias}.claim_period, ''),
    COALESCE(${alias}.value, ''),
    COALESCE(${alias}.event_type, ''),
    COALESCE(${alias}.dimension, ''),
    COALESCE(${alias}.context, ''),
    COALESCE(${alias}.source, ''),
    COALESCE(${alias}.trust_tier, '')
  )::text, 'UTF8')), 'hex')`;
}

const VERIFIED_IMPORTER_AUTHORS_SQL = [...TRUSTED_IMPORTER_VIAS, ...TRUSTED_IMPORTER_VIAS.map(v => `${LEGACY_AUTHOR_PREFIX}${v}`)]
  .map(a => `'${a}'`).join(', ');

/**
 * SQL predicate: true ONLY when page alias `p`'s live text was written by a
 * server-verified transcript/chat importer (`content_author_hash = content_hash`,
 * GST-4056). Never trusts caller-writable frontmatter (`transcript_import`,
 * `captured_via`) or first-ingest-sticky `ingested_via` so remote/agent writes
 * and tampered transcripts always surface in actionable trust review items.
 */
export function isTranscriptPageSql(alias: string): string {
  return `(
    ${alias}.content_author_hash IS NOT NULL
    AND ${alias}.content_author_hash = ${alias}.content_hash
    AND (${alias}.revision_principal_kind IS NULL OR ${alias}.revision_principal_kind NOT IN ('oauth_client', 'legacy_token', 'local_stdio'))
    AND NOT EXISTS (
      SELECT 1 FROM write_gate_receipts fm_r
       WHERE fm_r.target_table = 'pages' AND fm_r.target_id = ${alias}.id::text
         AND fm_r.verdict = 'flag'
         AND EXISTS (SELECT 1 FROM unnest(fm_r.reasons) AS reason WHERE reason LIKE 'frontmatter:%' OR reason LIKE 'tags:%')
    )
    AND (
      ${alias}.content_author IN (${VERIFIED_IMPORTER_AUTHORS_SQL})
      OR (
        (${alias}.content_author LIKE '${CONNECTOR_AUTHOR_PREFIX}%' OR ${alias}.content_author LIKE '${LEGACY_AUTHOR_PREFIX}${CONNECTOR_AUTHOR_PREFIX}%')
        AND (
          COALESCE(${alias}.type, '') = 'conversation'
          OR COALESCE(${alias}.source_kind, '') LIKE 'transcript%'
          OR COALESCE(${alias}.source_kind, '') LIKE 'chat%'
        )
      )
    )
  )`;
}

/** SQL expression: human-readable transcript provider/harness label for grouping (sanitized in JS before rendering). */
export function transcriptProviderSql(alias: string): string {
  return `COALESCE(
    NULLIF(TRIM(${alias}.frontmatter->'transcript_import'->>'provider'), ''),
    NULLIF(TRIM(${alias}.frontmatter->'transcript_import'->>'harness'), ''),
    NULLIF(TRIM(${alias}.source_kind), ''),
    'transcript'
  )`;
}

/**
 * JS mirror of `isTranscriptPageSql`: requires a verified live-text content author
 * from `pages.content_author` (where `content_author_hash = content_hash`).
 */
export function isImportedTranscriptPage(page: {
  content_author?: string | null;
  type?: string | null;
  source_kind?: string | null;
}): boolean {
  const author = typeof page.content_author === 'string' ? page.content_author : '';
  if (!author) return false;
  const bare = author.startsWith(LEGACY_AUTHOR_PREFIX) ? author.slice(LEGACY_AUTHOR_PREFIX.length) : author;
  if (TRUSTED_IMPORTER_VIAS.includes(bare)) return true;
  if (bare.startsWith(CONNECTOR_AUTHOR_PREFIX)) {
    const sourceKind = typeof page.source_kind === 'string' ? page.source_kind : '';
    return page.type === 'conversation' || sourceKind.startsWith('transcript') || sourceKind.startsWith('chat');
  }
  return false;
}

/**
 * SQL predicate: true when the target row has at least one matching flag receipt
 * that is NOT currently acknowledged for `revisionSql`.
 * If `includeAcknowledged` is true, matches any matching flag receipt regardless of ack state.
 */
export function unacknowledgedFlagReceiptSql(
  table: 'pages' | 'facts',
  alias: string,
  revisionSql: string,
  opts: { family?: 'standing_instruction' | 'activation'; includeAcknowledged?: boolean; hasAckColumns?: boolean } = {},
): string {
  const familyClause = opts.family === 'standing_instruction'
    ? `'standing_instruction' = ANY(ack_r.reason_families)`
    : `ack_r.reason_families && ARRAY[${ACTIVATION_FAMILIES_SQL}]::text[]`;
  const ackClause = opts.includeAcknowledged || opts.hasAckColumns === false
    ? ''
    : ` AND (ack_r.acknowledged_at IS NULL OR ack_r.acknowledged_revision IS DISTINCT FROM ${revisionSql})`;
  return `EXISTS (SELECT 1 FROM write_gate_receipts ack_r
    WHERE ack_r.target_table = '${table}' AND ack_r.target_id = ${alias}.id::text
      AND ack_r.verdict = 'flag' AND ${familyClause}${ackClause})`;
}

const hash8 = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 8);
const bindingOf = (value: unknown): string => createHash('sha256')
  .update(JSON.stringify(value, (_key, v: unknown) => typeof v === 'bigint' ? v.toString() : v)).digest('hex');
const snippet = (text: unknown, max = 80): string => {
  const flat = String(text ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u2800\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, ' ')
    .replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
};

interface ActiveFlagReceipt {
  id: number;
  content_hash: string;
  detector_version: number;
  reason_families: string[];
  acknowledged_at: string | null;
  acknowledged_revision: string | null;
}

async function activeFlagReceipts(engine: Pick<BrainEngine, 'executeRaw'>, table: 'pages' | 'facts', targetId: number): Promise<ActiveFlagReceipt[]> {
  if (!(await hasReceiptAckColumns(engine))) {
    throw opError('invalid_params', 'This brain schema does not yet have write-gate receipt acknowledgment columns (migration v356).',
      'Upgrade the brain schema first (gbrain doctor or gbrain sync), then rerun gbrain trust acknowledge.');
  }
  const rows = await engine.executeRaw<{
    id: string | number; content_hash: string; detector_version: number; reason_families: string[];
    acknowledged_at: string | Date | null; acknowledged_revision: string | null;
  }>(
    `SELECT r.id, r.content_hash, r.detector_version, r.reason_families, r.acknowledged_at, r.acknowledged_revision
       FROM write_gate_receipts r
      WHERE r.target_table = $1 AND r.target_id = $2 AND r.verdict = 'flag'
        AND r.reason_families && ARRAY[${ACTIVATION_FAMILIES_SQL}]::text[]
      ORDER BY r.id`,
    [table, String(targetId)],
  );
  return rows.map(r => ({
    id: Number(r.id),
    content_hash: r.content_hash,
    detector_version: Number(r.detector_version),
    reason_families: r.reason_families ?? [],
    acknowledged_at: r.acknowledged_at ? new Date(r.acknowledged_at as string).toISOString() : null,
    acknowledged_revision: r.acknowledged_revision ?? null,
  }));
}

interface AckTargetState {
  table: 'pages' | 'facts';
  targetId: number;
  ref: string;
  tier: TrustTier;
  revision: string;
  receipts: ActiveFlagReceipt[];
  alreadyCurrent: boolean;
  summary: string;
  confirmCode: string;
  binding: string;
}

async function loadAckTarget(engine: BrainEngine, ref: TrustRef, source?: string | null): Promise<AckTargetState> {
  if (ref.kind === 'fact') {
    const label = formatTrustRef(ref);
    const [row] = await engine.executeRaw<{ id: number; kind: string; fact: string; trust_tier: string; expired_at: unknown; rev: string }>(
      `SELECT f.id, f.kind, f.fact, f.trust_tier, f.expired_at, ${factAckRevisionSql('f')} AS rev FROM facts f WHERE f.id = $1`,
      [ref.id],
    );
    if (!row) throw opError('not_found', `No fact ${label}.`, 'Check the ref; gbrain trust review lists what is waiting for you.');
    if (row.expired_at) throw opError('invalid_params', `${label} is no longer active (expired, superseded or forgotten); there is nothing to acknowledge.`, 'Check gbrain trust review for active warnings.');
    const tier = storedTrustTier(row.trust_tier);
    if (compareTrust(tier, ACTIVATION_TIER_CEILING) > 0) {
      throw opError('invalid_params', `${label} is already "${trustLabel(tier)}" and has no active unconfirmed warning to acknowledge.`, 'Nothing to acknowledge.');
    }
    const receipts = await activeFlagReceipts(engine, 'facts', ref.id);
    if (receipts.length === 0) {
      throw opError('invalid_params', `${label} has no active write-gate warning to acknowledge.`, 'gbrain trust review lists items with active warnings.');
    }
    const alreadyCurrent = receipts.every(r => r.acknowledged_at !== null && r.acknowledged_revision === row.rev);
    return {
      table: 'facts',
      targetId: ref.id,
      ref: label,
      tier,
      revision: row.rev,
      receipts,
      alreadyCurrent,
      confirmCode: `ack-${label}`,
      binding: bindingOf({ kind: 'ack_fact', id: ref.id, tier, revision: row.rev, receipts: receipts.map(r => [r.id, r.content_hash, r.detector_version, r.reason_families]) }),
      summary: `Acknowledge warning on ${row.kind} ${label} (${JSON.stringify(snippet(row.fact))}) at its current revision; clears it from default trust review without raising its trust tier ("${trustLabel(tier)}") or changing activation policy`,
    };
  }
  if (ref.kind === 'page') {
    const { sourceId, slug } = await resolvePageRef(engine, ref, source);
    const label = pageRef(sourceId, slug);
    const state = await readPageTrustState(engine, sourceId, slug);
    if (!state) throw opError('not_found', `No page ${label}.`, 'Check the ref; gbrain trust review lists what is waiting for you.');
    if (isQuarantined(state.snapshot.page.frontmatter)) {
      throw opError('invalid_params', `${label} is quarantined; acknowledging cannot clear a quarantine.`,
        `Review it first; clearing the quarantine is a separate owner step: gbrain quarantine clear ${slug} --source-id ${sourceId}.`);
    }
    if (compareTrust(state.tier, ACTIVATION_TIER_CEILING) > 0) {
      throw opError('invalid_params', `${label} is already "${trustLabel(state.tier)}" and has no active unconfirmed warning to acknowledge.`, 'Nothing to acknowledge.');
    }
    const receipts = await activeFlagReceipts(engine, 'pages', state.pageId);
    if (receipts.length === 0) {
      throw opError('invalid_params', `${label} has no active write-gate warning to acknowledge.`, 'gbrain trust review lists items with active warnings.');
    }
    const ackRevision = pageAckRevision(state.revision, state.tier);
    const alreadyCurrent = receipts.every(r => r.acknowledged_at !== null && r.acknowledged_revision === ackRevision);
    return {
      table: 'pages',
      targetId: state.pageId,
      ref: label,
      tier: state.tier,
      revision: ackRevision,
      receipts,
      alreadyCurrent,
      confirmCode: `ack-${hash8(`${label}@${ackRevision}`)}`,
      binding: bindingOf({ kind: 'ack_page', pageId: state.pageId, tier: state.tier, revision: ackRevision, receipts: receipts.map(r => [r.id, r.content_hash, r.detector_version, r.reason_families]) }),
      summary: `Acknowledge warning on page ${label} at revision ${state.revision.slice(0, 8)}; clears it from default trust review without raising its trust tier ("${trustLabel(state.tier)}") or changing activation policy`,
    };
  }
  throw opError('invalid_params', `trust acknowledge does not apply to ${formatTrustRef(ref)}.`,
    'acknowledge takes a flagged page (p:default/notes/alice-example) or an unconfirmed standing preference/commitment fact (f12).');
}

/** Preview a revision-bound, strictly non-promoting owner acknowledgment. */
export async function previewAcknowledgeTarget(engine: BrainEngine, ref: TrustRef, source?: string | null): Promise<OwnerActionPreview> {
  const target = await loadAckTarget(engine, ref, source);
  return {
    action: 'acknowledge',
    ref: target.ref,
    token: target.confirmCode,
    command: ['gbrain', 'trust', 'acknowledge', target.ref],
    raises: false,
    requires_owner_confirmation: !target.alreadyCurrent,
    binding: target.binding,
    tier: target.tier,
    ...(target.table === 'pages' ? { revision: target.revision } : {}),
    summary: target.summary,
  };
}

/**
 * Apply a revision-bound acknowledgment after owner confirmation and binding check.
 * Writes ONLY write_gate_receipts. Never promotes trust_tier or alters eligibility.
 */
export async function applyAcknowledgeTarget(
  engine: BrainEngine,
  ref: TrustRef,
  opts: { source?: string | null; binding: string; by: Principal | null },
): Promise<OwnerActionResult> {
  const target = await loadAckTarget(engine, ref, opts.source);
  if (target.binding !== opts.binding) {
    throw opError('preview_changed', `${target.ref} changed after you approved it; nothing was changed.`,
      'Run the command again: it shows the current state and asks for a new confirmation.');
  }
  if (target.alreadyCurrent) {
    return {
      action: 'acknowledge',
      ref: target.ref,
      status: 'unchanged',
      tier: target.tier,
      prior_tier: target.tier,
      detail: { revision: target.revision, receipts_acknowledged: 0, trust_promoted: false },
    };
  }
  const byLabel = principalLabel(opts.by);
  const receiptIds = target.receipts.map(r => r.id);
  const updatedCount = await engine.transaction(async tx => {
    if (target.table === 'pages') {
      const [locked] = await tx.executeRaw<{ revision: string; trust_tier: string; deleted_at: unknown }>(
        'SELECT knowledge_revision::text AS revision, trust_tier, deleted_at FROM pages WHERE id = $1 FOR SHARE',
        [target.targetId],
      );
      const lockedTier = storedTrustTier(locked?.trust_tier);
      if (!locked || locked.deleted_at || lockedTier !== target.tier || pageAckRevision(locked.revision, lockedTier) !== target.revision) {
        throw opError('preview_changed', `${target.ref} changed after you approved it; nothing was changed.`, 'Run the command again.');
      }
    } else {
      const [locked] = await tx.executeRaw<{ rev: string; trust_tier: string; expired_at: unknown }>(
        `SELECT ${factAckRevisionSql('f')} AS rev, f.trust_tier, f.expired_at FROM facts f WHERE f.id = $1 FOR SHARE`,
        [target.targetId],
      );
      if (!locked || locked.expired_at || locked.rev !== target.revision || storedTrustTier(locked.trust_tier) !== target.tier) {
        throw opError('preview_changed', `${target.ref} changed after you approved it; nothing was changed.`, 'Run the command again.');
      }
    }
    const lockedReceipts = await tx.executeRaw<{ id: string; content_hash: string; detector_version: number; reason_families: string[] }>(
      `SELECT r.id::text AS id, r.content_hash, r.detector_version, r.reason_families
         FROM write_gate_receipts r
        WHERE r.target_table = $1 AND r.target_id = $2 AND r.verdict = 'flag'
          AND r.reason_families && ARRAY[${ACTIVATION_FAMILIES_SQL}]::text[]
        ORDER BY r.id
        FOR UPDATE`,
      [target.table, String(target.targetId)],
    );
    const liveBinding = bindingOf(target.table === 'pages'
      ? { kind: 'ack_page', pageId: target.targetId, tier: target.tier, revision: target.revision, receipts: lockedReceipts.map(r => [Number(r.id), r.content_hash, Number(r.detector_version), r.reason_families ?? []]) }
      : { kind: 'ack_fact', id: target.targetId, tier: target.tier, revision: target.revision, receipts: lockedReceipts.map(r => [Number(r.id), r.content_hash, Number(r.detector_version), r.reason_families ?? []]) });
    if (liveBinding !== opts.binding || lockedReceipts.length !== receiptIds.length) {
      throw opError('preview_changed', `${target.ref} changed after you approved it; nothing was changed.`, 'Run the command again.');
    }
    const updated = await tx.executeRaw<{ id: string }>(
      `UPDATE write_gate_receipts
          SET acknowledged_at = now(), acknowledged_by = $3, acknowledged_revision = $4
        WHERE target_table = $1 AND target_id = $2 AND id = ANY($5::bigint[]) AND verdict = 'flag'
          AND reason_families && ARRAY[${ACTIVATION_FAMILIES_SQL}]::text[]
        RETURNING id::text AS id`,
      [target.table, String(target.targetId), byLabel, target.revision, receiptIds],
    );
    if (updated.length !== receiptIds.length) {
      throw opError('preview_changed', `${target.ref} changed after you approved it; nothing was changed.`, 'Run the command again.');
    }
    return updated.length;
  });
  return {
    action: 'acknowledge',
    ref: target.ref,
    status: 'acknowledged',
    tier: target.tier,
    prior_tier: target.tier,
    detail: { revision: target.revision, receipts_acknowledged: updatedCount, trust_promoted: false },
  };
}
