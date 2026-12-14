/**
 * Persistent per-content-hash hold for confirmed invalid/corrupt image bytes.
 *
 * Stored in the existing `op_checkpoints` table via BrainEngine's portable
 * checkpoint methods (`readOpCheckpointRecords`, `writeOpCheckpointRecords`,
 * `deleteOpCheckpoint`) so PGLite, PostgreSQL 16, and Rust share identical
 * persistence with zero schema migrations.
 *
 * Only confirmed content-specific image defects (`ImageHoldReason`) enter a
 * hold. Generic HTTP 400s (bad parameter, bad model, malformed JSON) and
 * transient 429/5xx errors never enter a hold. Original image files on disk
 * are read-only and never mutated.
 */
import type { BrainEngine } from './engine.ts';
import { rethrowCapabilityRefusal } from './engine-capability-refusal.ts';
import { isImageHoldReason, sanitizeProviderErrorText, type ImageHoldReason } from './ai/errors.ts';

export const IMAGE_BAD_BYTES_HOLD_OP = 'embed-image-bad-bytes-hold';
const TOUCH_REFRESH_MS = 24 * 60 * 60 * 1000;

export interface ImageBadBytesHoldRecord {
  source_id: string;
  slug: string;
  content_hash: string;
  reason: ImageHoldReason;
  held_at: string;
  last_seen_at?: string;
  status?: number;
}

export function imageHoldFingerprint(sourceId: string, slug: string): string {
  return JSON.stringify([sourceId, slug]);
}

function parseHoldRecord(raw: unknown): ImageBadBytesHoldRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.source_id !== 'string'
    || typeof r.slug !== 'string'
    || typeof r.content_hash !== 'string'
    || !isImageHoldReason(r.reason)
    || typeof r.held_at !== 'string'
  ) {
    return null;
  }
  return {
    source_id: r.source_id,
    slug: r.slug,
    content_hash: r.content_hash,
    reason: r.reason,
    held_at: r.held_at,
    ...(typeof r.last_seen_at === 'string' ? { last_seen_at: r.last_seen_at } : {}),
    ...(typeof r.status === 'number' ? { status: r.status } : {}),
  };
}

export async function readImageBadBytesHolds(
  engine: BrainEngine,
  rows: ReadonlyArray<{ source_id: string; slug: string }>,
): Promise<Map<string, ImageBadBytesHoldRecord>> {
  const out = new Map<string, ImageBadBytesHoldRecord>();
  if (!rows.length) return out;
  const fingerprints = [...new Set(rows.map(r => imageHoldFingerprint(r.source_id, r.slug)))];
  try {
    const records = await engine.readOpCheckpointRecords(IMAGE_BAD_BYTES_HOLD_OP, fingerprints);
    for (const raw of records) {
      const parsed = parseHoldRecord(raw);
      if (parsed) out.set(imageHoldFingerprint(parsed.source_id, parsed.slug), parsed);
    }
  } catch (err) {
    rethrowCapabilityRefusal(err);
    const msg = err instanceof Error ? err.message : String(err);
    // silent-read-ok: pre-v117 brains lack op_checkpoints; all other DB errors propagate
    if (!/relation .* does not exist|no such table/i.test(msg)) throw err;
  }
  return out;
}

export async function recordImageBadBytesHold(
  engine: BrainEngine,
  entry: {
    source_id: string;
    slug: string;
    content_hash: string;
    reason: ImageHoldReason;
    status?: number;
  },
): Promise<ImageBadBytesHoldRecord> {
  const nowIso = new Date().toISOString();
  const record: ImageBadBytesHoldRecord = {
    source_id: entry.source_id,
    slug: entry.slug,
    content_hash: entry.content_hash,
    reason: entry.reason,
    held_at: nowIso,
    last_seen_at: nowIso,
    ...(typeof entry.status === 'number' ? { status: entry.status } : {}),
  };
  try {
    await engine.writeOpCheckpointRecords(IMAGE_BAD_BYTES_HOLD_OP, [{
      fingerprint: imageHoldFingerprint(entry.source_id, entry.slug),
      record,
    }]);
  } catch (err) {
    rethrowCapabilityRefusal(err);
    throw err;
  }
  return record;
}

export function shouldTouchHold(record: ImageBadBytesHoldRecord, nowMs = Date.now()): boolean {
  const stamp = Date.parse(record.last_seen_at ?? record.held_at);
  return !Number.isFinite(stamp) || nowMs - stamp >= TOUCH_REFRESH_MS;
}

export async function touchImageBadBytesHolds(
  engine: BrainEngine,
  records: readonly ImageBadBytesHoldRecord[],
): Promise<void> {
  if (!records.length) return;
  const nowIso = new Date().toISOString();
  try {
    await engine.writeOpCheckpointRecords(
      IMAGE_BAD_BYTES_HOLD_OP,
      records.map(record => ({
        fingerprint: imageHoldFingerprint(record.source_id, record.slug),
        record: { ...record, last_seen_at: nowIso },
      })),
    );
  } catch (err) {
    rethrowCapabilityRefusal(err);
    throw err;
  }
}

export async function clearImageBadBytesHold(
  engine: BrainEngine,
  sourceId: string,
  slug: string,
): Promise<void> {
  try {
    await engine.deleteOpCheckpoint(IMAGE_BAD_BYTES_HOLD_OP, imageHoldFingerprint(sourceId, slug));
  } catch (err) {
    rethrowCapabilityRefusal(err);
    throw err;
  }
}

export function formatHoldReasonsSummary(
  reasons: Partial<Record<ImageHoldReason, number>> | undefined,
): string {
  if (!reasons) return '';
  const pairs = Object.entries(reasons)
    .filter(([, count]) => typeof count === 'number' && count > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, count]) => `${code}=${count}`);
  return pairs.length ? `; reasons: ${pairs.join(', ')}` : '';
}

function replaceAllCaseInsensitive(text: string, needle: string, replacement: string): string {
  const lowerNeedle = needle.toLowerCase();
  if (!lowerNeedle) return text;
  const lowerText = text.toLowerCase();
  if (lowerText.length !== text.length || lowerNeedle.length !== needle.length) {
    return text.split(needle).join(replacement);
  }
  let idx = lowerText.indexOf(lowerNeedle);
  if (idx === -1) return text;
  let out = '';
  let last = 0;
  while (idx !== -1) {
    out += text.slice(last, idx) + replacement;
    last = idx + needle.length;
    idx = lowerText.indexOf(lowerNeedle, last);
  }
  return out + text.slice(last);
}

const GENERIC_ERROR_WORDS = new Set(['image', 'images', 'file', 'data', 'error', 'invalid', 'format', 'bytes', 'default', 'media', 'photo', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'heic', 'avif']);

function stripKnownTokens(text: string, tokens: readonly string[]): string {
  let out = text;
  const ordered = [...new Set(tokens.filter(t => t && t.length >= 3 && !GENERIC_ERROR_WORDS.has(t.toLowerCase())))].sort((a, b) => b.length - a.length);
  for (const token of ordered) {
    out = replaceAllCaseInsensitive(out, token, '[redacted]');
  }
  return out;
}

function extractHttpDetail(rawError: string): { status?: number; detail: string } {
  const m = rawError.match(/returned\s+(\d{3}):\s*(.+)$/i);
  if (m) {
    return { status: Number(m[1]), detail: (m[2] ?? '').replace(/\.$/, '').trim() };
  }
  return { detail: rawError };
}

/**
 * Build a privacy-safe, bounded diagnostic sample string for an image embed
 * failure: never includes filesystem paths, filenames, slugs, or sample byte
 * payloads, while keeping the status code and short reason.
 */
export function formatSafeImageFailureSample(opts: {
  holdReason: ImageHoldReason | null;
  status?: number;
  rawError?: string;
  redactTokens?: readonly string[];
}): string {
  const { holdReason, rawError = '', redactTokens = [] } = opts;
  const extracted = extractHttpDetail(rawError);
  const status = opts.status ?? extracted.status;
  const scrubbedDetail = sanitizeProviderErrorText(
    stripKnownTokens(extracted.detail, redactTokens),
    120,
  );
  if (holdReason === 'empty_image') {
    return 'empty image (held by content hash; reason: empty_image)';
  }
  if (holdReason === 'image_too_large' && status === undefined) {
    return 'image too large (held by content hash; reason: image_too_large)';
  }
  if (holdReason === 'image_decode_failed' && status === undefined) {
    return 'image decode failed (held by content hash; reason: image_decode_failed)';
  }
  if (holdReason) {
    const lead = status !== undefined
      ? `${status}: ${scrubbedDetail || holdReason}`
      : (scrubbedDetail || holdReason);
    return `${lead} (held by content hash; reason: ${holdReason})`;
  }
  if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return `${status}: ${scrubbedDetail || 'provider request rejected'} (not held; reason: provider_request_rejected)`;
  }
  if (status !== undefined) {
    return `${status}: transient image embedding error (not held; reason: transient_provider_error)`;
  }
  return 'image import failed (not held; reason: image_import_error)';
}
