/**
 * byte-cap.ts — shared byte-size parser, upper ceiling, and format-aware cap
 * enforcement for transcript ingestion and conversation archiving (#4149, #10853).
 *
 * Keeps SQLite multi-session stores (Hermes state.db) separate from single-file
 * JSONL transcripts so raising `transcripts.archive.max_bytes` for a large Hermes
 * store never widens the JSONL files that are read whole into RAM past
 * TRANSCRIPT_JSONL_HARD_CAP (50 MiB). Claude Code and Codex files are read in
 * pieces, so nothing limits their size unless the user sets a lower cap.
 */

import { TRANSCRIPT_JSONL_HARD_CAP, type TranscriptFormat } from './types.ts';

/** Hard upper ceiling (16 GiB) on any CLI --max-bytes or transcripts.archive.max_bytes override. */
export const TRANSCRIPT_MAX_BYTES_CEILING = 16 * 1024 ** 3;
export const TRANSCRIPT_MAX_BYTES_CEILING_LABEL = '16gb';

const BYTE_SIZE_RE = /^(\d+(?:\.\d+)?)(b|kb|kib|mb|mib|gb|gib)?$/;

export type ByteCapResult = { ok: true; bytes: number } | { ok: false; error: string };

/** Validate a numeric byte cap against (0, TRANSCRIPT_MAX_BYTES_CEILING]. */
export function validateTranscriptMaxBytes(bytes: number, label = 'max-bytes'): ByteCapResult {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) {
    return {
      ok: false,
      error: `${label} must be a positive size like 800000000, 512mb, or 4gb (up to ${TRANSCRIPT_MAX_BYTES_CEILING_LABEL})`,
    };
  }
  const n = Math.floor(bytes);
  if (!Number.isFinite(n) || n <= 0) {
    return { ok: false, error: `${label} must resolve to a positive byte count` };
  }
  if (n > TRANSCRIPT_MAX_BYTES_CEILING) {
    return {
      ok: false,
      error: `${label} exceeds the ${TRANSCRIPT_MAX_BYTES_CEILING_LABEL} (${TRANSCRIPT_MAX_BYTES_CEILING} bytes) hard ceiling`,
    };
  }
  return { ok: true, bytes: n };
}

/**
 * Parse a human-readable byte size (plain bytes or b/kb/kib/mb/mib/gb/gib)
 * and enforce the (0, TRANSCRIPT_MAX_BYTES_CEILING] bounds.
 */
export function parseTranscriptMaxBytes(raw: string | undefined, label = 'max-bytes'): ByteCapResult {
  const normalized = (raw ?? '').trim().toLowerCase();
  const match = normalized.match(BYTE_SIZE_RE);
  if (!match) {
    return {
      ok: false,
      error: `${label} must be a positive size like 800000000, 512mb, or 4gb (up to ${TRANSCRIPT_MAX_BYTES_CEILING_LABEL}; got '${raw ?? ''}')`,
    };
  }
  const unit = match[2];
  const mult =
    unit === 'kb' || unit === 'kib'
      ? 1024
      : unit === 'mb' || unit === 'mib'
        ? 1024 ** 2
        : unit === 'gb' || unit === 'gib'
          ? 1024 ** 3
          : 1;
  const n = Math.floor(parseFloat(match[1]!) * mult);
  if (!Number.isFinite(n) || n <= 0) {
    return { ok: false, error: `${label} must resolve to a positive byte count (got '${raw ?? ''}')` };
  }
  if (n > TRANSCRIPT_MAX_BYTES_CEILING) {
    return {
      ok: false,
      error: `${label} exceeds the ${TRANSCRIPT_MAX_BYTES_CEILING_LABEL} (${TRANSCRIPT_MAX_BYTES_CEILING} bytes) hard ceiling (got '${raw ?? ''}')`,
    };
  }
  return { ok: true, bytes: n };
}

/** Config-set validator for transcripts.archive.max_bytes (null when valid). */
export function archiveMaxBytesConfigRefusal(value: string): string | null {
  const parsed = parseTranscriptMaxBytes(value, 'transcripts.archive.max_bytes');
  return parsed.ok ? null : parsed.error;
}

/** True for multi-session SQLite stores whose disk size is not read monolithically into RAM. */
export function isSqliteTranscriptFormat(format: TranscriptFormat): boolean {
  return format === 'hermes';
}

/** Formats whose session files are read in pieces (jsonlLines), so their size takes no memory and needs no limit. */
export function isReadInPieces(format: string): boolean {
  return format === 'claude-code' || format === 'codex';
}

/**
 * Resolve the effective archive byte cap for one format.
 * SQLite stores (Hermes) honor overrides up to TRANSCRIPT_MAX_BYTES_CEILING;
 * JSONL formats read whole stay strictly bounded at TRANSCRIPT_JSONL_HARD_CAP
 * so raising the archive cap for Hermes never causes monolithic JSONL RAM OOMs.
 * A format read in pieces only honors a cap below that: a cap raised for Hermes
 * must not leave out a longer Claude Code or Codex session.
 */
export function effectiveArchiveMaxBytes(format: TranscriptFormat, maxBytes?: number): number | undefined {
  if (maxBytes === undefined) return undefined;
  if (isSqliteTranscriptFormat(format)) return maxBytes;
  if (isReadInPieces(format) && maxBytes >= TRANSCRIPT_JSONL_HARD_CAP) return undefined;
  return Math.min(maxBytes, TRANSCRIPT_JSONL_HARD_CAP);
}

/** The size above which the archive does not read a session file completely; undefined when it always does. */
export function archiveFileLimit(format: TranscriptFormat, maxBytes?: number): number | undefined {
  if (isSqliteTranscriptFormat(format)) return undefined;
  return effectiveArchiveMaxBytes(format, maxBytes) ?? (isReadInPieces(format) ? undefined : TRANSCRIPT_JSONL_HARD_CAP);
}
