/**
 * Benign tag-only metadata edit guard for already-acknowledged imported
 * transcript pages (#11935 Part d.3).
 *
 * Fail-closed contract (aligned with GST-4056 `gbrain_guard_content_author`):
 * - Only applies to `edit_page`, `add_tag`, and `remove_tag` on a live
 *   server-verified imported transcript page (`content_author_hash = content_hash`)
 *   that was ALREADY acknowledged at its exact pre-edit revision.
 * - Body (`compiled_truth`, `timeline`), `title`, `type`, `page_kind`, and
 *   EVERY caller-editable non-tag frontmatter key MUST be byte-identical before
 *   and after the edit. Only `tags` (plus server-owned `GATE_OWNED_FRONTMATTER_KEYS`)
 *   may change — guaranteeing both zero denylist bypasses and GST-4056
 *   `content_author` preservation across repeated edits.
 * - Every added tag must be a bounded string (<= 64 tags, <= 512 chars) and pass
 *   `detectInstructionLike` both individually and joined.
 * - Any prior or next frontmatter write-gate hit, detector error, or new reason
 *   family not already covered by the prior acknowledged receipt fails closed.
 * - Preserving an ack NEVER promotes `trust_tier` and keeps the `verdict='flag'`
 *   receipt in place so `trust.agent_activation=suppress` still holds.
 */
import type { BrainEngine } from '../engine.ts';
import { detectInstructionLike, frontmatterText, tagScanFields, WRITE_GATE_DETECTOR_VERSION, type WriteGateAssessment, type WriteGateOutcome, type WriteGateTier } from '../write-gate.ts';
import { storedTrustTier } from './tier.ts';
import { GATE_OWNED_FRONTMATTER_KEYS } from '../import-screen.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import type { WriteRequest } from '../persistence/model.ts';
import { ACTIVATION_REASON_FAMILIES } from '../eligibility/sql.ts';
import { verifiedContentAuthor } from '../persistence/content-author-schema.ts';
import { hasReceiptAckColumns, isImportedTranscriptPage, pageAckRevision } from './acknowledgments.ts';
import { frontmatterTrustCaps } from './channel.ts';
import { gateField, loadAgentActivationMode } from './gate-outcomes.ts';

/** Only server-owned gate stamp keys may differ silently; caller-editable keys (other than tags) must be identical. */
const IGNORED_DIFF_KEYS: ReadonlySet<string> = new Set(GATE_OWNED_FRONTMATTER_KEYS);

const MAX_BENIGN_TAGS = 64;
const MAX_BENIGN_TAG_CHARS = 512;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function stableJson(value: unknown): string {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '"__invalid_date__"' : JSON.stringify(`__date__:${value.toISOString()}`);
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (!isPlainObject(value)) return JSON.stringify(`__nonplain__:${Object.prototype.toString.call(value)}:${String(value)}`);
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

function extractBoundedTags(value: unknown): string[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_BENIGN_TAGS) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length > MAX_BENIGN_TAG_CHARS) return null;
    out.push(item);
  }
  return out;
}

/** True when any tag (individually, newline-joined raw/sorted, or paired with frontmatter text) triggers the write-gate detector. */
export function tagsHaveInstructionHit(newTags: readonly string[], frontmatter: Record<string, unknown> | null | undefined): boolean {
  const fields = tagScanFields(newTags);
  if (fields.length === 0) return false;
  if (detectInstructionLike(fields).length > 0) return true;
  const fmText = frontmatterText(frontmatter);
  if (!fmText) return false;
  const tokens = newTags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0);
  const raw = tokens.join('\n');
  const sorted = [...tokens].sort().join('\n');
  const paired: Array<readonly ['tags', string]> = [
    ['tags', `${fmText}\n${raw}`],
    ...(sorted !== raw ? [['tags', `${fmText}\n${sorted}`] as const] : []),
  ];
  return detectInstructionLike(paired).length > 0;
}

function resultingTagsClean(newTags: readonly string[], frontmatter: Record<string, unknown>): boolean {
  if (newTags.length > MAX_BENIGN_TAGS) return false;
  for (const tag of newTags) {
    if (typeof tag !== 'string' || tag.length > MAX_BENIGN_TAG_CHARS) return false;
  }
  return !tagsHaveInstructionHit(newTags, frontmatter);
}

export interface PageComparable {
  content_author?: string | null;
  type?: string | null;
  page_kind?: string | null;
  title?: string | null;
  source_kind?: string | null;
  ingested_via?: string | null;
  frontmatter?: Record<string, unknown> | null;
  tags?: readonly string[] | null;
}

/**
 * Returns true ONLY when a tag-only metadata edit on a server-verified imported
 * transcript page changed strictly `tags` (keeping body, title, type, and every
 * other frontmatter key byte-identical so GST-4056 `content_author` stays intact)
 * and introduced no instruction triggers.
 */
export function isBenignTranscriptMetadataEdit(
  prior: PageComparable,
  next: PageComparable,
  assessment: WriteGateAssessment | null | undefined,
  bodyUnchanged: boolean,
): boolean {
  if (!bodyUnchanged) return false;
  if (!assessment || assessment.verdict !== 'flag' || assessment.detectorError || !assessment.contentHash) return false;
  if (!isImportedTranscriptPage(prior) || !isImportedTranscriptPage(next)) return false;

  // Material content fields must be byte-identical.
  if ((prior.title ?? '') !== (next.title ?? '')) return false;
  if ((prior.type ?? '') !== (next.type ?? '')) return false;
  if ((prior.page_kind ?? null) !== (next.page_kind ?? null)) return false;

  const oldFm = prior.frontmatter ?? {};
  const newFm = next.frontmatter ?? {};
  const keys = new Set([...Object.keys(oldFm), ...Object.keys(newFm)]);
  let tagsChanged = false;

  for (const key of keys) {
    const had = Object.hasOwn(oldFm, key);
    const has = Object.hasOwn(newFm, key);
    const same = had === has && stableJson(oldFm[key]) === stableJson(newFm[key]);
    if (same) continue;
    if (IGNORED_DIFF_KEYS.has(key)) continue;
    // Allowlist strictly aligned with GST-4056 NON_TEXT_FRONTMATTER_KEYS: only `tags` may change.
    if (key !== 'tags') return false;
    tagsChanged = true;
  }

  const oldFmTags = extractBoundedTags(oldFm.tags);
  const newFmTags = extractBoundedTags(newFm.tags);
  if (!oldFmTags || !newFmTags) return false;

  const priorTags = [...new Set([...(prior.tags ?? []), ...oldFmTags])];
  const nextTags = [...new Set([...(next.tags ?? []), ...newFmTags])];
  if (stableJson([...priorTags].sort()) !== stableJson([...nextTags].sort())) tagsChanged = true;
  if (!tagsChanged) return false;

  if (!resultingTagsClean(nextTags, newFm)) return false;

  // Trust-lowering frontmatter signals must not change.
  if (stableJson(frontmatterTrustCaps(oldFm)) !== stableJson(frontmatterTrustCaps(newFm))) return false;

  // Fail closed whenever either prior or next frontmatter triggers any write-gate pattern.
  if (detectInstructionLike([['frontmatter', frontmatterText(oldFm)]]).length > 0) return false;
  if (assessment.hits.some(hit => hit.field === 'frontmatter')) return false;
  return true;
}

export interface PriorAcknowledgedReceipt {
  acknowledged_at: string;
  acknowledged_by: string;
  priorRevision: string;
}

const ACTIVATION_FAMILIES_SQL = ACTIVATION_REASON_FAMILIES.map(f => `'${f}'`).join(',');

/**
 * Inside the page write transaction (before ready.apply replaces receipts),
 * checks if the page already has a current acknowledged flag receipt for
 * `priorRevision` covering every reason family in `assessment` (when provided).
 */
export async function readPriorAcknowledgedTranscriptReceipt(
  tx: Pick<BrainEngine, 'executeRaw'>,
  input: {
    pageId: number;
    priorRevision: string;
    priorTier?: WriteGateTier;
    expectedTier?: WriteGateTier;
    expectedDetectorVersion?: number;
    assessment?: WriteGateAssessment | null;
  },
): Promise<PriorAcknowledgedReceipt | null> {
  if (!(await hasReceiptAckColumns(tx))) return null;
  const expectedTier = input.expectedTier ?? input.assessment?.tier;
  if (expectedTier && input.priorTier && input.priorTier !== expectedTier) return null;
  const expectedDetectorVersion = input.expectedDetectorVersion ?? input.assessment?.detectorVersion ?? WRITE_GATE_DETECTOR_VERSION;
  const rows = await tx.executeRaw<{
    page_trust_tier: string | null;
    tier: string;
    detector_version: number;
    acknowledged_at: string | Date | null;
    acknowledged_by: string | null;
    acknowledged_revision: string | null;
    reason_families: string[];
  }>(
    `SELECT p.trust_tier AS page_trust_tier, r.tier, r.detector_version, r.acknowledged_at, r.acknowledged_by, r.acknowledged_revision, r.reason_families
       FROM write_gate_receipts r
       JOIN pages p ON p.id = $2::bigint AND p.deleted_at IS NULL
      WHERE r.target_table = 'pages' AND r.target_id = $1 AND r.verdict = 'flag'
        AND r.reason_families && ARRAY[${ACTIVATION_FAMILIES_SQL}]::text[]
      ORDER BY r.acknowledged_at DESC NULLS FIRST, r.id DESC`,
    [String(input.pageId), input.pageId],
  );
  if (rows.length === 0) return null;
  const pageTier = storedTrustTier(rows[0]!.page_trust_tier);
  const requiredTier = expectedTier ?? pageTier;
  if (pageTier !== requiredTier) return null;
  const priorAckRevision = pageAckRevision(input.priorRevision, pageTier);
  // Fail closed: EVERY existing active flag receipt on this page must already be acknowledged at priorAckRevision and matching tier.
  if (!rows.every(r =>
    r.acknowledged_at !== null
    && r.acknowledged_by
    && r.acknowledged_revision === priorAckRevision
    && r.tier === requiredTier
  )) return null;
  const matchingVersion = rows.filter(r => Number(r.detector_version) === expectedDetectorVersion);
  if (matchingVersion.length === 0) return null;
  if (input.assessment) {
    const coveredFamilies = new Set(matchingVersion.flatMap(r => r.reason_families ?? []));
    for (const family of input.assessment.families) {
      if (!coveredFamilies.has(family)) return null;
    }
  }
  const latest = matchingVersion[0]!;
  return {
    acknowledged_at: new Date(latest.acknowledged_at as string).toISOString(),
    acknowledged_by: latest.acknowledged_by!,
    priorRevision: priorAckRevision,
  };
}

const BENIGN_TAG_OPERATIONS: ReadonlySet<string> = new Set(['edit_page', 'add_tag', 'remove_tag']);

/** Convenience entry for page-prepare.ts: checks tag-only metadata criteria and reads prior ack before apply. */
export async function captureBenignTranscriptAck(
  tx: Pick<BrainEngine, 'executeRaw'>,
  row: Pick<WriteRequest, 'operation'>,
  snapshot: PageSnapshot | null,
  nextPage: PageComparable,
  assessment: WriteGateAssessment | null | undefined,
  bodyUnchanged: boolean,
): Promise<PriorAcknowledgedReceipt | null> {
  if (!bodyUnchanged || !BENIGN_TAG_OPERATIONS.has(row.operation) || !snapshot || snapshot.page.deleted_at) return null;
  const author = await verifiedContentAuthor(tx, Number(snapshot.page.id), snapshot.revision);
  const prior: PageComparable = {
    content_author: author,
    type: snapshot.page.type,
    title: snapshot.page.title,
    source_kind: snapshot.page.source_kind,
    ingested_via: snapshot.page.ingested_via,
    frontmatter: snapshot.page.frontmatter,
    tags: snapshot.tags,
  };
  const next: PageComparable = {
    ...nextPage,
    content_author: nextPage.content_author ?? author,
    source_kind: nextPage.source_kind !== undefined ? nextPage.source_kind : snapshot.page.source_kind,
    ingested_via: nextPage.ingested_via !== undefined ? nextPage.ingested_via : snapshot.page.ingested_via,
  };
  if (!isBenignTranscriptMetadataEdit(prior, next, assessment, bodyUnchanged)) return null;
  return readPriorAcknowledgedTranscriptReceipt(tx, {
    pageId: Number(snapshot.page.id),
    priorRevision: snapshot.revision,
    expectedTier: assessment!.tier,
    assessment: assessment!,
  });
}

/**
 * Convenience entry for `prepareSegmentedTagMutation` in page-prepare.ts:
 * checks verified importer provenance, bounded clean added tags, and prior ack
 * before a segmented `add_tag` / `remove_tag` rotates `pages.knowledge_revision`.
 */
export async function captureBenignSegmentedTagAck(
  tx: Pick<BrainEngine, 'executeRaw'>,
  snapshot: PageSnapshot,
  nextTags: readonly string[],
): Promise<PriorAcknowledgedReceipt | null> {
  if (snapshot.page.deleted_at) return null;
  const author = await verifiedContentAuthor(tx, Number(snapshot.page.id), snapshot.revision);
  if (!isImportedTranscriptPage({ content_author: author, type: snapshot.page.type, source_kind: snapshot.page.source_kind })) return null;
  const fm = snapshot.page.frontmatter ?? {};
  if (!resultingTagsClean(nextTags, fm)) return null;
  if (detectInstructionLike([['frontmatter', frontmatterText(fm)]]).length > 0) return null;
  return readPriorAcknowledgedTranscriptReceipt(tx, {
    pageId: Number(snapshot.page.id),
    priorRevision: snapshot.revision,
    expectedDetectorVersion: WRITE_GATE_DETECTOR_VERSION,
  });
}

/**
 * Re-applies the carried acknowledgment onto the page's newly recorded receipt
 * (and advances any other previously acknowledged active flag receipt on the
 * same page that carried `priorRevision`, such as an older detector version or
 * a segmented tag flip), binding it to the page's new `knowledge_revision`.
 * Keeps verdict='flag' and never promotes trust_tier.
 */
export async function reapplyPreservedTranscriptAck(
  tx: Pick<BrainEngine, 'executeRaw'>,
  input: { pageId: number; contentHash: string; detectorVersion: number; priorAck: PriorAcknowledgedReceipt },
): Promise<boolean> {
  const [page] = await tx.executeRaw<{ rev: string; trust_tier: string | null }>(
    'SELECT knowledge_revision::text AS rev, trust_tier FROM pages WHERE id = $1 AND deleted_at IS NULL',
    [input.pageId],
  );
  if (!page?.rev) return false;
  const nextAckRevision = pageAckRevision(page.rev, storedTrustTier(page.trust_tier));
  const updated = await tx.executeRaw<{ id: string }>(
    `UPDATE write_gate_receipts
        SET acknowledged_at = $4::timestamptz, acknowledged_by = $5, acknowledged_revision = $6
      WHERE target_table = 'pages' AND target_id = $1 AND verdict = 'flag'
        AND ((content_hash = $2 AND detector_version = $3)
             OR (acknowledged_at IS NOT NULL AND acknowledged_revision = $7))
      RETURNING id::text AS id`,
    [String(input.pageId), input.contentHash, input.detectorVersion, input.priorAck.acknowledged_at, input.priorAck.acknowledged_by, nextAckRevision, input.priorAck.priorRevision],
  );
  return updated.length > 0;
}

/**
 * Resolves the DX-1 `gate` field for a page write in `page-prepare.ts`,
 * preserving prior acknowledgments for benign tag-only transcript edits
 * and reading effective `trust.agent_activation` via `loadAgentActivationMode`.
 */
export async function resolvePageGateAfterApply(
  tx: Pick<BrainEngine, 'executeRaw' | 'getConfig'>,
  opts: {
    noop: boolean;
    sourceId: string;
    slug: string;
    pageId?: number;
    assessment: WriteGateAssessment | null | undefined;
    priorAck: PriorAcknowledgedReceipt | null;
  },
): Promise<WriteGateOutcome | undefined> {
  if (opts.noop || !opts.assessment || opts.assessment.verdict === 'allow') return undefined;
  if (opts.priorAck && opts.pageId !== undefined && opts.assessment.contentHash) {
    const preserved = await reapplyPreservedTranscriptAck(tx, {
      pageId: opts.pageId,
      contentHash: opts.assessment.contentHash,
      detectorVersion: opts.assessment.detectorVersion,
      priorAck: opts.priorAck,
    });
    if (preserved) return undefined;
  }
  return gateField(opts.assessment, `p:${opts.sourceId}/${opts.slug}`, null, await loadAgentActivationMode(tx));
}
