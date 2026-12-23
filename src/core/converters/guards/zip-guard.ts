import * as zlib from 'node:zlib';
import { currentConversionBudget, runWithIsolatedBudget } from '../budget.ts';
import {
  DEFAULT_CONVERSION_LIMITS,
  DocumentConversionError,
  type ConversionBudgetLimits,
  type OoxmlFormat,
} from '../types.ts';

const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_CD = 0x02014b50;
const SIG_LFH = 0x04034b50;
const SIG_DATA_DESC = 0x08074b50;

const ZIP64_EXTRA_ID = 0x0001;
const METHOD_STORED = 0;
const METHOD_DEFLATED = 8;

const GP_ENCRYPTED = 0x0001;
const GP_COMP_OPT_1 = 0x0002;
const GP_COMP_OPT_2 = 0x0004;
const GP_DATA_DESCRIPTOR = 0x0008;
const GP_PATCHED = 0x0020;
const GP_STRONG_ENCRYPTED = 0x0040;
const GP_UTF8 = 0x0800;
const GP_MASKED_LOCAL = 0x2000;
const ALLOWED_GP_FLAGS = GP_COMP_OPT_1 | GP_COMP_OPT_2 | GP_DATA_DESCRIPTOR | GP_UTF8;

const UNIX_MODE_TYPE_MASK = 0o170000;
const UNIX_S_IFLNK = 0o120000;
const UNIX_S_IFIFO = 0o010000;
const UNIX_S_IFCHR = 0o020000;
const UNIX_S_IFBLK = 0o060000;
const UNIX_S_IFSOCK = 0o140000;

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

let crcTable: Uint32Array | null = null;
function computeCrc32(buf: Buffer): number {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(buf) >>> 0;
  }
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      crcTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = crcTable[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface SafeZipEntry {
  readonly name: string;
  readonly isDirectory: boolean;
  readonly method: number;
  readonly flags: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
  readonly payloadOffset: number;
  readonly extentEnd: number;
}

function fail(
  code: 'document_limit_exceeded' | 'document_encrypted' | 'document_unreadable' | 'document_unsupported',
  message: string,
  suggestion: string,
  reason: string,
): never {
  const err = new DocumentConversionError(code, message, suggestion, reason);
  const budget = currentConversionBudget();
  if (budget) budget.trip(err);
  throw err;
}

function validateExtraField(buf: Buffer, offset: number, length: number, where: string): void {
  let pos = offset;
  const end = offset + length;
  if (end > buf.length) {
    fail(
      'document_unreadable',
      `ZIP ${where} extra field extends past archive bounds.`,
      'Re-export the file from its native application; the archive header is truncated.',
      'zip_extra_truncated',
    );
  }
  while (pos < end) {
    if (pos + 4 > end) {
      fail(
        'document_unreadable',
        `ZIP ${where} extra field has a truncated sub-header.`,
        'Re-export the file from its native application; the archive metadata is malformed.',
        'zip_extra_malformed',
      );
    }
    const headerId = buf.readUInt16LE(pos);
    const dataSize = buf.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + dataSize > end) {
      fail(
        'document_unreadable',
        `ZIP ${where} extra field sub-block exceeds declared length.`,
        'Re-export the file from its native application; the archive metadata is malformed.',
        'zip_extra_malformed',
      );
    }
    if (headerId === ZIP64_EXTRA_ID) {
      fail(
        'document_unsupported',
        'ZIP64 archives are not supported by the v1 offline converter.',
        'Re-save the document as a standard ZIP-based Office file under 32 MiB without ZIP64 extensions.',
        'zip64_unsupported',
      );
    }
    pos += dataSize;
  }
}

function validateAndNormalizeEntryName(rawBytes: Buffer): { name: string; isDirectory: boolean; key: string } {
  let decoded: string;
  try {
    decoded = UTF8_DECODER.decode(rawBytes);
  } catch {
    fail(
      'document_unreadable',
      'ZIP archive contains a non-UTF-8 entry name.',
      'Re-save the document using standard UTF-8 filenames and retry.',
      'zip_invalid_entry_name',
    );
  }

  if (decoded.length === 0) {
    fail(
      'document_unsupported',
      'ZIP archive contains an empty entry name.',
      'Re-export the archive cleanly without empty path entries.',
      'zip_empty_entry_name',
    );
  }

  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(decoded)) {
    fail(
      'document_unsupported',
      'ZIP archive contains an entry name with control or NUL characters.',
      'Reject suspicious archives; re-export from a trusted source.',
      'zip_path_traversal',
    );
  }

  if (decoded.includes('\\')) {
    fail(
      'document_unsupported',
      `ZIP archive entry "${decoded}" contains a backslash path separator.`,
      'Re-export the archive with POSIX forward-slash entry paths.',
      'zip_path_traversal',
    );
  }

  if (decoded.startsWith('/') || /^[a-zA-Z]:/.test(decoded)) {
    fail(
      'document_unsupported',
      `ZIP archive entry "${decoded}" uses an absolute or drive-prefixed path.`,
      'Reject archives containing absolute paths; re-export from a trusted source.',
      'zip_path_traversal',
    );
  }

  const isDirectory = decoded.endsWith('/');
  const trimmed = isDirectory ? decoded.slice(0, -1) : decoded;
  if (trimmed.length === 0) {
    fail(
      'document_unsupported',
      'ZIP archive contains a root-only directory entry.',
      'Re-export the archive with valid relative paths.',
      'zip_path_traversal',
    );
  }

  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      fail(
        'document_unsupported',
        `ZIP archive entry "${decoded}" contains a forbidden path traversal or empty segment.`,
        'Reject archives containing path-traversal segments; re-export from a trusted source.',
        'zip_path_traversal',
      );
    }
  }

  return {
    name: decoded,
    isDirectory,
    key: trimmed.toLowerCase(),
  };
}

/**
 * Checks whether buffer starts with a recognized ZIP magic header
 * (local file header, empty archive EOCD, or spanned header).
 */
export function hasZipMagic(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  return (
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    ((buf[2] === 0x03 && buf[3] === 0x04) ||
      (buf[2] === 0x05 && buf[3] === 0x06) ||
      (buf[2] === 0x07 && buf[3] === 0x08))
  );
}

/**
 * Stage 1 strict 0-dep ZIP container and decompression guard.
 *
 * Enforces:
 *  - Single-disk archive with one unambiguous EOCD terminating cleanly at EOF
 *  - Rejects ZIP64, multi-disk spans, encrypted entries, Unix symlinks, path
 *    traversal, duplicate normalized entry names, and unsupported GP flags
 *  - Compression method allowlist: STORED (0) and DEFLATED (8) only
 *  - Full Central Directory vs Local File Header consistency and strict
 *    non-overlapping byte extents (defeats overlapping zip bombs like zbsm.zip)
 *  - Decompression via Bun 1.4.4 enforced `zlib.inflateRawSync({ maxOutputLength })`
 *    (never `createInflateRaw`), with consumed-byte, length, and CRC-32 checks
 *  - Cumulative decompressed byte cap and per-entry + aggregate ratio caps
 */
interface ParsedEocd {
  readonly eocdOffset: number;
  readonly totalEntries: number;
  readonly cdSize: number;
  readonly cdOffset: number;
}

function locateZipEocd(buf: Buffer, limits: ConversionBudgetLimits): ParsedEocd {
  if (buf.length < 22) {
    fail(
      'document_unreadable',
      'ZIP archive is truncated (shorter than 22-byte EOCD record).',
      'Verify the file is a complete archive and re-export it from its native application.',
      'zip_truncated_eocd',
    );
  }

  const minPos = Math.max(0, buf.length - (22 + 0xffff));
  const eocdCandidates: number[] = [];
  for (let pos = buf.length - 22; pos >= minPos; pos--) {
    if (buf.readUInt32LE(pos) === SIG_EOCD) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) {
        eocdCandidates.push(pos);
      }
    }
  }

  if (eocdCandidates.length === 0) {
    fail(
      'document_unreadable',
      'ZIP archive has no valid End-of-Central-Directory record terminating cleanly at EOF.',
      'Verify the file is not corrupted or padded with trailing bytes, then re-export it.',
      'zip_missing_eocd',
    );
  }
  if (eocdCandidates.length > 1) {
    fail(
      'document_unsupported',
      'ZIP archive contains ambiguous End-of-Central-Directory markers.',
      'Re-export the document cleanly with a standard ZIP writer.',
      'zip_ambiguous_eocd',
    );
  }

  const eocdOffset = eocdCandidates[0]!;
  if (eocdOffset >= 20 && buf.readUInt32LE(eocdOffset - 20) === SIG_ZIP64_LOCATOR) {
    fail(
      'document_unsupported',
      'ZIP64 End-of-Central-Directory Locator is not supported by the v1 offline converter.',
      'Re-save the document as a standard non-ZIP64 Office file under 32 MiB.',
      'zip64_unsupported',
    );
  }

  const diskNumber = buf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (
    diskNumber === 0xffff ||
    cdStartDisk === 0xffff ||
    entriesOnDisk === 0xffff ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    fail(
      'document_unsupported',
      'ZIP64 sentinel values in EOCD are not supported by the v1 offline converter.',
      'Re-save the document as a standard non-ZIP64 Office file under 32 MiB.',
      'zip64_unsupported',
    );
  }

  if (diskNumber !== 0 || cdStartDisk !== 0 || entriesOnDisk !== totalEntries) {
    fail(
      'document_unsupported',
      'Multi-disk spanned ZIP archives are not supported.',
      'Combine or re-export the document as a single-file standard archive.',
      'zip_multidisk_unsupported',
    );
  }

  if (totalEntries > limits.maxEntries) {
    fail(
      'document_limit_exceeded',
      `ZIP archive entry count (${totalEntries}) exceeds the ${limits.maxEntries}-entry limit.`,
      'Simplify or split the archive so it contains at most 5,000 entries.',
      'zip_max_entries_limit',
    );
  }

  if (cdOffset > eocdOffset || cdOffset + cdSize !== eocdOffset) {
    fail(
      'document_unreadable',
      'ZIP Central Directory bounds do not align cleanly with the EOCD record.',
      'Verify the archive is not corrupted or polyglot-concatenated and re-export it.',
      'zip_invalid_cd_bounds',
    );
  }

  return { eocdOffset, totalEntries, cdSize, cdOffset };
}

function crossCheckZipLocalHeader(
  buf: Buffer,
  cdOffset: number,
  name: string,
  nameBytes: Buffer,
  nameLen: number,
  localHeaderOffset: number,
  flags: number,
  method: number,
  crc32: number,
  compSize: number,
  uncompSize: number,
): { payloadOffset: number; extentEnd: number } {
  if (localHeaderOffset + 30 > cdOffset) {
    fail(
      'document_unreadable',
      `ZIP Local File Header for "${name}" lies outside data bounds.`,
      'Verify the archive is intact and re-export it.',
      'zip_lfh_out_of_bounds',
    );
  }
  if (buf.readUInt32LE(localHeaderOffset) !== SIG_LFH) {
    fail(
      'document_unreadable',
      `ZIP Local File Header for "${name}" has an invalid signature.`,
      'Verify the archive is intact and re-export it.',
      'zip_lfh_bad_sig',
    );
  }

  const lfhFlags = buf.readUInt16LE(localHeaderOffset + 6);
  const lfhMethod = buf.readUInt16LE(localHeaderOffset + 8);
  const lfhCrc = buf.readUInt32LE(localHeaderOffset + 14);
  const lfhCompSize = buf.readUInt32LE(localHeaderOffset + 18);
  const lfhUncompSize = buf.readUInt32LE(localHeaderOffset + 22);
  const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
  const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);

  if (lfhFlags !== flags || lfhMethod !== method) {
    fail(
      'document_unreadable',
      `ZIP Local File Header flags/method mismatch Central Directory for "${name}".`,
      'Verify the archive is intact and re-export it from its native application.',
      'zip_lfh_cd_mismatch',
    );
  }

  const lfhNameStart = localHeaderOffset + 30;
  const lfhExtraStart = lfhNameStart + lfhNameLen;
  const payloadOffset = lfhExtraStart + lfhExtraLen;
  if (payloadOffset > cdOffset) {
    fail(
      'document_unreadable',
      `ZIP Local File Header variable fields for "${name}" intrude into Central Directory.`,
      'Verify the archive is intact and re-export it.',
      'zip_lfh_cd_intrusion',
    );
  }

  if (lfhNameLen !== nameLen || !buf.subarray(lfhNameStart, lfhExtraStart).equals(nameBytes)) {
    fail(
      'document_unreadable',
      `ZIP Local File Header filename disagrees with Central Directory for "${name}".`,
      'Verify the archive is intact and re-export it.',
      'zip_lfh_name_mismatch',
    );
  }

  validateExtraField(buf, lfhExtraStart, lfhExtraLen, 'Local File Header');

  const payloadEnd = payloadOffset + compSize;
  if (payloadEnd > cdOffset) {
    fail(
      'document_unreadable',
      `ZIP payload for "${name}" intrudes into Central Directory.`,
      'Verify the archive is intact and re-export it.',
      'zip_payload_cd_intrusion',
    );
  }

  let extentEnd = payloadEnd;
  if ((flags & GP_DATA_DESCRIPTOR) === 0) {
    if (lfhCrc !== crc32 || lfhCompSize !== compSize || lfhUncompSize !== uncompSize) {
      fail(
        'document_unreadable',
        `ZIP Local File Header CRC or sizes disagree with Central Directory for "${name}".`,
        'Verify the archive is intact and re-export it.',
        'zip_lfh_cd_mismatch',
      );
    }
  } else {
    const lfhZeroOrMatches =
      (lfhCrc === 0 && lfhCompSize === 0 && lfhUncompSize === 0) ||
      (lfhCrc === crc32 && lfhCompSize === compSize && lfhUncompSize === uncompSize);
    if (!lfhZeroOrMatches) {
      fail(
        'document_unreadable',
        `ZIP Local File Header with data descriptor has inconsistent sizes for "${name}".`,
        'Verify the archive is intact and re-export it.',
        'zip_lfh_descriptor_mismatch',
      );
    }
    const hasSigDesc =
      payloadEnd + 16 <= cdOffset &&
      buf.readUInt32LE(payloadEnd) === SIG_DATA_DESC &&
      buf.readUInt32LE(payloadEnd + 4) === crc32 &&
      buf.readUInt32LE(payloadEnd + 8) === compSize &&
      buf.readUInt32LE(payloadEnd + 12) === uncompSize;
    const hasRawDesc =
      !hasSigDesc &&
      payloadEnd + 12 <= cdOffset &&
      buf.readUInt32LE(payloadEnd) === crc32 &&
      buf.readUInt32LE(payloadEnd + 4) === compSize &&
      buf.readUInt32LE(payloadEnd + 8) === uncompSize;
    if (hasSigDesc) {
      extentEnd = payloadEnd + 16;
    } else if (hasRawDesc) {
      extentEnd = payloadEnd + 12;
    } else {
      fail(
        'document_unreadable',
        `ZIP data descriptor for "${name}" is missing or disagrees with Central Directory.`,
        'Verify the archive is intact and re-export it.',
        'zip_bad_data_descriptor',
      );
    }
  }

  return { payloadOffset, extentEnd };
}

function assertNonOverlappingExtents(entries: readonly SafeZipEntry[]): void {
  const sortedExtents = [...entries].sort((a, b) => a.localHeaderOffset - b.localHeaderOffset);
  for (let i = 1; i < sortedExtents.length; i++) {
    const prev = sortedExtents[i - 1]!;
    const curr = sortedExtents[i]!;
    if (curr.localHeaderOffset < prev.extentEnd) {
      fail(
        'document_limit_exceeded',
        `ZIP entries "${prev.name}" and "${curr.name}" have overlapping byte extents (possible overlapping zip bomb).`,
        'Reject archives with overlapping entries; re-export from a trusted application.',
        'zip_overlapping_extents',
      );
    }
  }
}

export class SafeZipReader {
  private readonly buf: Buffer;
  private readonly limits: ConversionBudgetLimits;
  private readonly entriesList: SafeZipEntry[];
  private readonly entriesByName: Map<string, SafeZipEntry>;
  private readonly entriesByLower: Map<string, SafeZipEntry>;
  private totalDecompressedRead = 0;
  private totalCompressedRead = 0;

  private constructor(buf: Buffer, limits: ConversionBudgetLimits, entries: SafeZipEntry[]) {
    this.buf = buf;
    this.limits = limits;
    this.entriesList = entries;
    this.entriesByName = new Map();
    this.entriesByLower = new Map();
    for (const e of entries) {
      this.entriesByName.set(e.name, e);
      this.entriesByLower.set(e.name.toLowerCase(), e);
    }
  }

  static open(buf: Buffer, limits: ConversionBudgetLimits = DEFAULT_CONVERSION_LIMITS): SafeZipReader {
    currentConversionBudget()?.check();

    if (buf.byteLength > limits.maxInputBytes) {
      fail(
        'document_limit_exceeded',
        `Archive size (${buf.byteLength} bytes) exceeds the ${limits.maxInputBytes}-byte input limit.`,
        'Split or shrink the source document so it stays under 32 MiB before importing.',
        'zip_input_size_limit',
      );
    }

    // 1. Find unambiguous EOCD whose comment terminates cleanly at EOF.
    const { eocdOffset, totalEntries, cdOffset } = locateZipEocd(buf, limits);

    // 2. Parse Central Directory and cross-check every Local File Header.
    const entries: SafeZipEntry[] = [];
    const seenKeys = new Set<string>();
    let cdPos = cdOffset;
    let totalDeclaredUncomp = 0;

    for (let i = 0; i < totalEntries; i++) {
      if (cdPos + 46 > eocdOffset) {
        fail(
          'document_unreadable',
          `ZIP Central Directory entry ${i} is truncated.`,
          'Verify the archive is intact and re-export it from its native application.',
          'zip_cd_truncated',
        );
      }
      if (buf.readUInt32LE(cdPos) !== SIG_CD) {
        fail(
          'document_unreadable',
          `ZIP Central Directory entry ${i} has an invalid header signature.`,
          'Verify the archive is intact and re-export it from its native application.',
          'zip_cd_bad_sig',
        );
      }

      const versionMadeBy = buf.readUInt16LE(cdPos + 4);
      const flags = buf.readUInt16LE(cdPos + 8);
      const method = buf.readUInt16LE(cdPos + 10);
      const crc32 = buf.readUInt32LE(cdPos + 16);
      const compSize = buf.readUInt32LE(cdPos + 20);
      const uncompSize = buf.readUInt32LE(cdPos + 24);
      const nameLen = buf.readUInt16LE(cdPos + 28);
      const extraLen = buf.readUInt16LE(cdPos + 30);
      const commentLen = buf.readUInt16LE(cdPos + 32);
      const diskStart = buf.readUInt16LE(cdPos + 34);
      const externalAttrs = buf.readUInt32LE(cdPos + 38);
      const localHeaderOffset = buf.readUInt32LE(cdPos + 42);

      const nextCdPos = cdPos + 46 + nameLen + extraLen + commentLen;
      if (nextCdPos > eocdOffset) {
        fail(
          'document_unreadable',
          `ZIP Central Directory entry ${i} variable fields exceed CD bounds.`,
          'Verify the archive is intact and re-export it from its native application.',
          'zip_cd_truncated',
        );
      }

      if ((flags & GP_ENCRYPTED) !== 0 || (flags & GP_STRONG_ENCRYPTED) !== 0) {
        fail(
          'document_encrypted',
          'ZIP archive contains an encrypted or password-protected entry.',
          'Remove password protection from a local copy of the document and retry.',
          'zip_encrypted_entry',
        );
      }

      if ((flags & GP_PATCHED) !== 0 || (flags & GP_MASKED_LOCAL) !== 0 || (flags & ~ALLOWED_GP_FLAGS) !== 0) {
        fail(
          'document_unsupported',
          `ZIP archive entry uses unsupported general-purpose flags (0x${flags.toString(16)}).`,
          'Re-save the document with a standard ZIP/OOXML writer.',
          'zip_unsupported_flags',
        );
      }

      if (method !== METHOD_STORED && method !== METHOD_DEFLATED) {
        fail(
          'document_unsupported',
          `ZIP archive uses unsupported compression method ${method}; only STORED (0) and DEFLATED (8) are allowed.`,
          'Re-save the document using standard DEFLATE compression.',
          'zip_unsupported_method',
        );
      }

      if (
        diskStart !== 0 ||
        compSize === 0xffffffff ||
        uncompSize === 0xffffffff ||
        localHeaderOffset === 0xffffffff
      ) {
        fail(
          'document_unsupported',
          'ZIP archive entry uses multi-disk or ZIP64 sentinel fields.',
          'Re-save the document as a single-file standard ZIP archive under 32 MiB.',
          'zip64_unsupported',
        );
      }

      // Check Unix symlink and special device entries.
      const hostOs = versionMadeBy >> 8;
      if (hostOs === 3) {
        const fileType = (externalAttrs >>> 16) & UNIX_MODE_TYPE_MASK;
        if (
          fileType === UNIX_S_IFLNK ||
          fileType === UNIX_S_IFIFO ||
          fileType === UNIX_S_IFCHR ||
          fileType === UNIX_S_IFBLK ||
          fileType === UNIX_S_IFSOCK
        ) {
          fail(
            'document_unsupported',
            'ZIP archive contains a symlink or special filesystem entry.',
            'Reject archives containing symlinks or device nodes; re-export from a trusted source.',
            'zip_symlink_unsupported',
          );
        }
      }

      const nameBytes = buf.subarray(cdPos + 46, cdPos + 46 + nameLen);
      const { name, isDirectory, key } = validateAndNormalizeEntryName(nameBytes);

      if (seenKeys.has(key)) {
        fail(
          'document_unsupported',
          `ZIP archive contains duplicate normalized entry name "${name}".`,
          'Re-export the document so every archive entry has a unique path.',
          'zip_duplicate_entry',
        );
      }
      seenKeys.add(key);

      validateExtraField(buf, cdPos + 46 + nameLen, extraLen, 'Central Directory');

      if (isDirectory && (compSize !== 0 || uncompSize !== 0)) {
        fail(
          'document_unreadable',
          `ZIP directory entry "${name}" declares non-zero payload size.`,
          'Verify the archive is intact and re-export it.',
          'zip_invalid_directory_entry',
        );
      }

      if (method === METHOD_STORED && compSize !== uncompSize) {
        fail(
          'document_unreadable',
          `ZIP STORED entry "${name}" has mismatched compressed (${compSize}) and uncompressed (${uncompSize}) sizes.`,
          'Verify the archive is intact and re-export it.',
          'zip_stored_size_mismatch',
        );
      }

      if (uncompSize > limits.maxMemberBytes) {
        fail(
          'document_limit_exceeded',
          `ZIP entry "${name}" declares ${uncompSize} uncompressed bytes, exceeding the ${limits.maxMemberBytes}-byte per-member cap.`,
          'Split or shrink the source document so no embedded archive part exceeds 16 MiB.',
          'zip_member_size_limit',
        );
      }

      if (uncompSize > limits.ratioGraceBytes) {
        const ratio = compSize === 0 ? Number.POSITIVE_INFINITY : uncompSize / compSize;
        if (ratio > limits.maxCompressionRatio) {
          fail(
            'document_limit_exceeded',
            `ZIP entry "${name}" declares compression ratio ${Number.isFinite(ratio) ? ratio.toFixed(1) : 'infinite'}x, exceeding the ${limits.maxCompressionRatio}x limit.`,
            'Verify the file is not a zip bomb; for a known-safe repetitive spreadsheet, raise ingestion.zip_max_ratio via gbrain config set.',
            'zip_member_ratio_limit',
          );
        }
      }

      totalDeclaredUncomp += uncompSize;
      if (totalDeclaredUncomp > limits.maxTotalDecompressedBytes) {
        fail(
          'document_limit_exceeded',
          `ZIP archive total declared uncompressed size (${totalDeclaredUncomp} bytes) exceeds the ${limits.maxTotalDecompressedBytes}-byte cap.`,
          'Split the document into smaller files before importing.',
          'zip_total_decompressed_limit',
        );
      }

      const { payloadOffset, extentEnd } = crossCheckZipLocalHeader(
        buf,
        cdOffset,
        name,
        nameBytes,
        nameLen,
        localHeaderOffset,
        flags,
        method,
        crc32,
        compSize,
        uncompSize,
      );

      entries.push({
        name,
        isDirectory,
        method,
        flags,
        crc32,
        compressedSize: compSize,
        uncompressedSize: uncompSize,
        localHeaderOffset,
        payloadOffset,
        extentEnd,
      });

      cdPos = nextCdPos;
    }

    if (cdPos !== eocdOffset) {
      fail(
        'document_unreadable',
        'ZIP Central Directory has trailing unparsed bytes before EOCD.',
        'Verify the archive is intact and re-export it.',
        'zip_cd_trailing_bytes',
      );
    }

    // 3. Sort all entry extents and reject any overlap (defeats zbsm-style overlapping zip bombs).
    assertNonOverlappingExtents(entries);

    return new SafeZipReader(buf, limits, entries);
  }

  get entries(): readonly SafeZipEntry[] {
    return this.entriesList;
  }

  hasEntry(name: string): boolean {
    return this.entriesByName.has(name) || this.entriesByLower.has(name.toLowerCase());
  }

  getEntry(name: string): SafeZipEntry | undefined {
    return this.entriesByName.get(name) ?? this.entriesByLower.get(name.toLowerCase());
  }

  /**
   * Detects OOXML document type strictly from validated Central Directory entries
   * without inflating any payload.
   */
  detectOoxmlFormat(): OoxmlFormat | null {
    if (this.hasEntry('word/document.xml')) return 'docx';
    if (this.hasEntry('xl/workbook.xml')) return 'xlsx';
    if (this.hasEntry('ppt/presentation.xml')) return 'pptx';
    return null;
  }

  /**
   * Reads and verifies a single archive member using Bun-enforced
   * `zlib.inflateRawSync({ maxOutputLength })`. Cumulative reads are charged
   * against `maxTotalDecompressedBytes` so repeated reads cannot bypass budgets.
   */
  readEntry(name: string): Buffer {
    const budget = currentConversionBudget();
    budget?.check();

    const entry = this.getEntry(name);
    if (!entry) {
      fail(
        'document_unreadable',
        `Required archive entry "${name}" is missing.`,
        'Verify the file is a valid Office document and re-export it.',
        'zip_missing_entry',
      );
    }
    if (entry.isDirectory) {
      fail(
        'document_unreadable',
        `Archive entry "${name}" is a directory, not a file.`,
        'Verify the file is a valid Office document and re-export it.',
        'zip_entry_is_directory',
      );
    }

    const remainingLocal = this.limits.maxTotalDecompressedBytes - this.totalDecompressedRead;
    const remainingBudget = budget
      ? budget.limits.maxTotalDecompressedBytes - budget.totalDecompressedBytes
      : remainingLocal;
    const remaining = Math.min(remainingLocal, remainingBudget);
    if (remaining < 0 || entry.uncompressedSize > remaining) {
      fail(
        'document_limit_exceeded',
        `Reading "${entry.name}" would exceed the cumulative ${this.limits.maxTotalDecompressedBytes}-byte decompression budget.`,
        'Split the source document into smaller files before importing.',
        'zip_total_decompressed_limit',
      );
    }

    const output = this.inflateVerified(entry, remaining);

    // Charge cumulative counters locally AND on the active AsyncLocalStorage budget.
    this.totalDecompressedRead += output.byteLength;
    this.totalCompressedRead += entry.compressedSize;
    if (this.totalDecompressedRead > this.limits.maxTotalDecompressedBytes) {
      fail(
        'document_limit_exceeded',
        `Archive cumulative decompressed size (${this.totalDecompressedRead} bytes) exceeded the ${this.limits.maxTotalDecompressedBytes}-byte budget.`,
        'Split the archive into smaller files before importing.',
        'zip_total_decompressed_limit',
      );
    }
    if (this.totalDecompressedRead > this.limits.ratioGraceBytes) {
      const aggRatio =
        this.totalCompressedRead === 0
          ? Number.POSITIVE_INFINITY
          : this.totalDecompressedRead / this.totalCompressedRead;
      if (aggRatio > this.limits.maxCompressionRatio) {
        fail(
          'document_limit_exceeded',
          `Archive aggregate compression ratio (${Number.isFinite(aggRatio) ? aggRatio.toFixed(1) : 'infinite'}x) exceeded the ${this.limits.maxCompressionRatio}x limit.`,
          'Verify the archive is not a zip bomb; for a known-safe repetitive workbook, raise ingestion.zip_max_ratio via gbrain config set.',
          'zip_aggregate_ratio_limit',
        );
      }
    }
    budget?.chargeDecompressed(output.byteLength, entry.compressedSize);

    return output;
  }

  private inflateVerified(entry: SafeZipEntry, remaining: number): Buffer {
    const compressedSlice = this.buf.subarray(entry.payloadOffset, entry.payloadOffset + entry.compressedSize);
    let output: Buffer;

    if (entry.method === METHOD_STORED) {
      if (compressedSlice.byteLength > this.limits.maxMemberBytes || compressedSlice.byteLength > remaining) {
        fail(
          'document_limit_exceeded',
          `ZIP entry "${entry.name}" exceeds the decompression budget.`,
          'Split or shrink the source document before importing.',
          'zip_member_size_limit',
        );
      }
      output = Buffer.from(compressedSlice);
    } else {
      // CRITICAL BUN 1.4.4 INVARIANT:
      // zlib.createInflateRaw({ maxOutputLength }) silently ignores maxOutputLength
      // in Bun 1.4.4, whereas zlib.inflateRawSync(buf, { maxOutputLength })
      // enforces ERR_BUFFER_TOO_LARGE deterministically.
      const ratioCap =
        entry.compressedSize === 0
          ? this.limits.ratioGraceBytes
          : Math.max(
              this.limits.ratioGraceBytes,
              Math.floor(entry.compressedSize * this.limits.maxCompressionRatio),
            );
      const effectiveCap = Math.min(this.limits.maxMemberBytes, remaining, ratioCap);

      try {
        const inflated = zlib.inflateRawSync(compressedSlice, {
          maxOutputLength: effectiveCap,
          info: true,
        }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
        output = inflated.buffer;
        if (
          typeof inflated.engine?.bytesWritten === 'number' &&
          inflated.engine.bytesWritten !== compressedSlice.byteLength
        ) {
          fail(
            'document_unreadable',
            `ZIP deflate stream for "${entry.name}" left unconsumed trailing bytes (${inflated.engine.bytesWritten} of ${compressedSlice.byteLength}).`,
            'Verify the archive is intact and re-export it from its native application.',
            'zip_trailing_deflate_bytes',
          );
        }
      } catch (err) {
        if (err instanceof DocumentConversionError) throw err;
        const code = (err as { code?: string })?.code;
        const msg = err instanceof Error ? err.message : String(err);
        if (code === 'ERR_BUFFER_TOO_LARGE' || /Cannot create a Buffer larger than|maxOutputLength/i.test(msg)) {
          fail(
            'document_limit_exceeded',
            `Decompressing "${entry.name}" exceeded the ${effectiveCap}-byte safety cap (ERR_BUFFER_TOO_LARGE).`,
            'Verify the file is not a zip bomb; for a known-safe repetitive workbook, raise ingestion.zip_max_ratio via gbrain config set.',
            'zip_inflate_limit',
          );
        }
        fail(
          'document_unreadable',
          `Failed to decompress ZIP entry "${entry.name}": ${msg}`,
          'Verify the archive is not corrupted and re-export it from its native application.',
          'zip_corrupt_deflate',
        );
      }
    }

    if (output.byteLength !== entry.uncompressedSize) {
      fail(
        'document_unreadable',
        `ZIP entry "${entry.name}" inflated to ${output.byteLength} bytes, disagreeing with declared ${entry.uncompressedSize} bytes.`,
        'Verify the archive is not corrupted or tampered with, then re-export it.',
        'zip_size_mismatch',
      );
    }

    const actualCrc = computeCrc32(output);
    if (actualCrc !== entry.crc32) {
      fail(
        'document_unreadable',
        `ZIP entry "${entry.name}" CRC-32 mismatch (expected 0x${entry.crc32.toString(16)}, got 0x${actualCrc.toString(16)}).`,
        'Verify the archive is not corrupted and re-export it from its native application.',
        'zip_crc_mismatch',
      );
    }

    return output;
  }

  readEntryIfPresent(name: string): Buffer | null {
    if (!this.hasEntry(name)) return null;
    return this.readEntry(name);
  }

  /**
   * Reads a part the content can do without. Its declared size is charged before it is inflated, and nothing
   * past that size is; `null` means the archive totals have no room for it. Read such parts after the
   * content: they share its totals, and neither a full total nor a damaged part trips the budget.
   */
  readOptionalEntry(name: string): Buffer | null {
    const budget = currentConversionBudget();
    budget?.check();
    const entry = this.getEntry(name);
    if (!entry || entry.isDirectory) return null;
    const hasRoom = (limits: ConversionBudgetLimits, decompressedBefore: number, compressedBefore: number): boolean => {
      const decompressed = decompressedBefore + entry.uncompressedSize;
      if (decompressed > limits.maxTotalDecompressedBytes) return false;
      // The same division as the charge below, so that rounding cannot make the two disagree.
      return decompressed <= limits.ratioGraceBytes
        || decompressed / (compressedBefore + entry.compressedSize) <= limits.maxCompressionRatio;
    };
    if (!hasRoom(this.limits, this.totalDecompressedRead, this.totalCompressedRead)) return null;
    if (budget && !hasRoom(budget.limits, budget.totalDecompressedBytes, budget.totalCompressedBytes)) return null;
    this.totalDecompressedRead += entry.uncompressedSize;
    this.totalCompressedRead += entry.compressedSize;
    budget?.chargeDecompressed(entry.uncompressedSize, entry.compressedSize);
    // One byte more than declared is enough to tell a part that lies about its size.
    return runWithIsolatedBudget(this.limits, () => this.inflateVerified(entry, entry.uncompressedSize + 1));
  }
}
