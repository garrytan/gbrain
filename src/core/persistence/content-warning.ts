/**
 * Actionable content-sanity bloat warnings for write receipts and notices
 * (GST-6467). Pure, compact, text-free metadata safe under `no_stored_text`
 * redaction and persisted in `persistence_requests.outcome`.
 */
import type { Notice } from '../agent-output.ts';
import { DEFAULT_BYTES_BLOCK, DEFAULT_BYTES_WARN, type ContentSanityResult } from '../content-sanity.ts';

export type ContentWarningReason = 'oversize_warn' | 'markup_heavy' | 'oversized';
export type ContentWarningAction = 'split_by_topic' | 'strip_markup' | 'split_to_embed';
export type ContentWarningEffect = 'searchable' | 'embedding_skipped';

export interface ContentWarning {
  reason: ContentWarningReason;
  action: ContentWarningAction;
  bytes: number;
  threshold_bytes: number;
  markup_ratio?: number;
  effect: ContentWarningEffect;
}

const WARNING_REASONS: ReadonlySet<string> = new Set(['oversize_warn', 'markup_heavy', 'oversized']);
const WARNING_ACTIONS: ReadonlySet<string> = new Set(['split_by_topic', 'strip_markup', 'split_to_embed']);
const WARNING_EFFECTS: ReadonlySet<string> = new Set(['searchable', 'embedding_skipped']);

export interface ContentWarningThresholdOpts {
  disabled: boolean;
  bytesWarn?: number;
  bytesBlock?: number;
  defaultBytesBlock?: number;
  embedSkipped?: boolean;
}

/**
 * Derive a compact receipt warning directly from `ContentSanityResult` before
 * write-gate markers can overwrite `content_flag`. Returns undefined when
 * sanity is disabled, the page was quarantined, or no bloat signal fired.
 */
export function buildContentWarningFromSanity(
  sanity: ContentSanityResult,
  opts: ContentWarningThresholdOpts,
): ContentWarning | undefined {
  if (opts.disabled || sanity.shouldQuarantine) return undefined;
  const thresholdBlock = opts.bytesBlock ?? opts.defaultBytesBlock ?? DEFAULT_BYTES_BLOCK;
  const thresholdWarn = opts.bytesWarn ?? DEFAULT_BYTES_WARN;
  if (sanity.flag_reason === 'oversized') {
    return {
      reason: 'oversized',
      action: 'split_to_embed',
      bytes: sanity.bytes,
      threshold_bytes: thresholdBlock,
      effect: 'embedding_skipped',
    };
  }
  if (sanity.flag_reason === 'markup_heavy') {
    return {
      reason: 'markup_heavy',
      action: 'strip_markup',
      bytes: sanity.bytes,
      threshold_bytes: thresholdWarn,
      ...(sanity.markup_ratio !== null ? { markup_ratio: Number(sanity.markup_ratio.toFixed(2)) } : {}),
      effect: 'searchable',
    };
  }
  if (sanity.reasons.includes('oversize_warn')) {
    return {
      reason: 'oversize_warn',
      action: 'split_by_topic',
      bytes: sanity.bytes,
      threshold_bytes: thresholdWarn,
      effect: 'searchable',
    };
  }
  return undefined;
}

/**
 * O(1) size-only warning for segmented splices (`append_page` / `edit_page`):
 * inspects total bytes and configured thresholds without reading untouched
 * segments or inferring markup ratio.
 */
export function contentWarningForSize(
  bytes: number,
  opts: ContentWarningThresholdOpts,
): ContentWarning | undefined {
  if (opts.disabled) return undefined;
  const thresholdBlock = opts.bytesBlock ?? opts.defaultBytesBlock ?? DEFAULT_BYTES_BLOCK;
  const thresholdWarn = opts.bytesWarn ?? DEFAULT_BYTES_WARN;
  const effect: ContentWarningEffect = opts.embedSkipped ? 'embedding_skipped' : 'searchable';
  if (bytes > thresholdBlock) {
    return {
      reason: 'oversized',
      action: 'split_to_embed',
      bytes,
      threshold_bytes: thresholdBlock,
      effect,
    };
  }
  if (bytes > thresholdWarn) {
    return {
      reason: 'oversize_warn',
      action: 'split_by_topic',
      bytes,
      threshold_bytes: thresholdWarn,
      effect,
    };
  }
  return undefined;
}

/** Validate a persisted `content_warning` value from a write receipt outcome. */
export function parseContentWarning(raw: unknown): ContentWarning | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.reason !== 'string' || !WARNING_REASONS.has(obj.reason)
    || typeof obj.action !== 'string' || !WARNING_ACTIONS.has(obj.action)
    || typeof obj.bytes !== 'number' || !Number.isFinite(obj.bytes)
    || typeof obj.threshold_bytes !== 'number' || !Number.isFinite(obj.threshold_bytes)
    || typeof obj.effect !== 'string' || !WARNING_EFFECTS.has(obj.effect)
  ) return null;
  const markupRatio = typeof obj.markup_ratio === 'number' && Number.isFinite(obj.markup_ratio)
    ? obj.markup_ratio
    : undefined;
  return {
    reason: obj.reason as ContentWarningReason,
    action: obj.action as ContentWarningAction,
    bytes: obj.bytes,
    threshold_bytes: obj.threshold_bytes,
    ...(markupRatio !== undefined ? { markup_ratio: markupRatio } : {}),
    effect: obj.effect as ContentWarningEffect,
  };
}

/** One per-call info notice for a single bloated page write (never leaks page text). */
export function pageContentWarningNotice(slug: string, warning: ContentWarning): Notice {
  if (warning.reason === 'oversized') {
    const state = warning.effect === 'embedding_skipped'
      ? 'saved with embedding skipped (keyword search only)'
      : 'saved above the block size threshold';
    return {
      code: 'page_content_warning',
      kind: 'info',
      why: `Page ${slug} is ${warning.bytes} bytes (above the ${warning.threshold_bytes}-byte embed limit); ${state}. Split into smaller topic pages so chunks embed, or use remember for atomic facts.`,
    };
  }
  if (warning.reason === 'markup_heavy') {
    const ratio = warning.markup_ratio !== undefined ? ` (${warning.markup_ratio.toFixed(2)})` : '';
    return {
      code: 'page_content_warning',
      kind: 'info',
      why: `Page ${slug} is ${warning.bytes} bytes with high markup ratio${ratio}; saved and flagged as markup_heavy (searchable). Strip HTML or boilerplate, or split into concise topic notes.`,
    };
  }
  return {
    code: 'page_content_warning',
    kind: 'info',
    why: `Page ${slug} is ${warning.bytes} bytes (above the ${warning.threshold_bytes}-byte warn threshold); saved and searchable. Prefer concise pages split by topic, edit_page/append_page for targeted updates, or remember for atomic facts.`,
  };
}

const REASON_RANK: Record<ContentWarningReason, number> = {
  oversized: 3,
  markup_heavy: 2,
  oversize_warn: 1,
};

/** One aggregated info notice for `put_pages` batches with one or more bloated pages. */
export function batchContentWarningNotice(
  flagged: ReadonlyArray<{ slug: string; warning: ContentWarning }>,
): Notice {
  if (flagged.length === 1) {
    return pageContentWarningNotice(flagged[0]!.slug, flagged[0]!.warning);
  }
  const worst = [...flagged].sort((a, b) => REASON_RANK[b.warning.reason] - REASON_RANK[a.warning.reason])[0]!;
  const sample = flagged.slice(0, 3).map(entry => entry.slug).join(', ');
  const more = flagged.length > 3 ? ', ...' : '';
  return {
    code: 'page_content_warning',
    kind: 'info',
    why: `${flagged.length} pages (${sample}${more}) triggered content warnings (most severe: ${worst.warning.reason}, ${worst.warning.bytes} bytes). Inspect each page's content_warning field; split oversized pages by topic, strip boilerplate markup, or use remember for atomic facts.`,
  };
}
