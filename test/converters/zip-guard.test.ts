import { describe, expect, test } from 'bun:test';
import * as zlib from 'node:zlib';
import {
  DEFAULT_CONVERSION_LIMITS,
  DocumentConversionError,
  resolveConversionLimits,
  runWithConversionBudget,
  SafeZipReader,
} from '../../src/core/converters/index.ts';
import { buildSyntheticZip } from '../helpers/synthetic-documents.ts';

describe('SafeZipReader — Stage 1 ZIP bomb & container guards', () => {
  test('reads valid STORED, DEFLATED, and data-descriptor entries cleanly', () => {
    const zipBuf = buildSyntheticZip([
      { name: 'hello.txt', data: 'hello from stored', method: 0 },
      { name: 'notes/memo.xml', data: '<root>deflated content</root>', method: 8 },
      { name: 'streamed.txt', data: 'with data descriptor', method: 8, useDataDescriptor: true },
      { name: 'streamed-nosig.txt', data: 'raw 12-byte descriptor', method: 8, useDataDescriptor: true, dataDescriptorWithoutSig: true },
    ]);

    const reader = SafeZipReader.open(zipBuf);
    expect(reader.entries).toHaveLength(4);
    expect(reader.readEntry('hello.txt').toString('utf8')).toBe('hello from stored');
    expect(reader.readEntry('notes/memo.xml').toString('utf8')).toBe('<root>deflated content</root>');
    expect(reader.readEntry('streamed.txt').toString('utf8')).toBe('with data descriptor');
    expect(reader.readEntry('streamed-nosig.txt').toString('utf8')).toBe('raw 12-byte descriptor');
  });

  test('blocks high-ratio deflate zip bomb (>200x past 1 MiB grace) via declared ratio', () => {
    // 2 MiB of zeros compresses to ~2 KiB (~1000x ratio, past 1 MiB grace).
    const payload = Buffer.alloc(2 * 1024 * 1024, 0x41);
    const zipBuf = buildSyntheticZip([{ name: 'word/document.xml', data: payload, method: 8 }]);

    expect(() => SafeZipReader.open(zipBuf)).toThrow(DocumentConversionError);
    try {
      SafeZipReader.open(zipBuf);
    } catch (err) {
      expect(err).toBeInstanceOf(DocumentConversionError);
      expect((err as DocumentConversionError).code).toBe('document_limit_exceeded');
      expect((err as DocumentConversionError).docReason).toBe('zip_member_ratio_limit');
    }
  });

  test('blocks lying-header deflate zip bomb deterministically via Bun inflateRawSync ERR_BUFFER_TOO_LARGE', () => {
    // Header lies and claims uncompressedSize = 1024 bytes, while deflate stream inflates to 4 MiB!
    const actualPayload = Buffer.alloc(4 * 1024 * 1024, 0x42);
    const compressed = zlib.deflateRawSync(actualPayload, { level: 9 });
    const zipBuf = buildSyntheticZip([
      {
        name: 'word/document.xml',
        data: Buffer.alloc(1024, 0x42),
        rawCompressedOverride: compressed,
        compSizeOverride: compressed.length,
        uncompSizeOverride: 1024,
        method: 8,
      },
    ]);

    const reader = SafeZipReader.open(zipBuf);
    try {
      reader.readEntry('word/document.xml');
      throw new Error('expected zip bomb refusal');
    } catch (err) {
      expect(err).toBeInstanceOf(DocumentConversionError);
      expect((err as DocumentConversionError).code).toBe('document_limit_exceeded');
      expect((err as DocumentConversionError).docReason).toBe('zip_inflate_limit');
      expect((err as Error).message).toContain('ERR_BUFFER_TOO_LARGE');
    }
  });

  test('allows small legitimate high-ratio entries under the 1 MiB ratioGraceBytes floor', () => {
    // 512 KiB of repetitive XML (< 1 MiB grace floor) compresses >300x, must pass cleanly!
    const payload = Buffer.from('<row><c>acme-example</c></row>'.repeat(15_000), 'utf8');
    expect(payload.byteLength).toBeLessThan(DEFAULT_CONVERSION_LIMITS.ratioGraceBytes);
    const zipBuf = buildSyntheticZip([{ name: 'xl/worksheets/sheet1.xml', data: payload, method: 8 }]);

    const reader = SafeZipReader.open(zipBuf);
    expect(reader.readEntry('xl/worksheets/sheet1.xml').byteLength).toBe(payload.byteLength);
  });

  test('blocks overlapping local-file extents (zbsm-style non-nested zip bomb)', () => {
    // Entry 2 points its localHeaderOffset back to 0 (overlapping Entry 1!).
    const zipBuf = buildSyntheticZip([
      { name: 'part1.xml', data: '<a/>', method: 8 },
      {
        name: 'part2.xml',
        data: '<a/>',
        method: 8,
        localHeaderOffsetOverride: 0,
      },
    ]);

    // Entry 2's LFH name mismatch fires first if names differ; use identical-length overlapping offset
    // by pointing entry 2 inside entry 1's payload with a second valid LFH or matching name check.
    // Build a true zbsm overlap: two CD entries pointing to offset 0 with the same name fails duplicate check,
    // so place Entry 2's LFH inside Entry 1's STORED payload!
    const innerLfhName = Buffer.from('b.xml', 'utf8');
    const innerData = Buffer.from('<b/>', 'utf8');
    const innerLfh = Buffer.alloc(30);
    innerLfh.writeUInt32LE(0x04034b50, 0);
    innerLfh.writeUInt16LE(20, 4);
    innerLfh.writeUInt16LE(0, 6);
    innerLfh.writeUInt16LE(0, 8);
    innerLfh.writeUInt32LE(zlib.crc32(innerData) >>> 0, 14);
    innerLfh.writeUInt32LE(innerData.length, 18);
    innerLfh.writeUInt32LE(innerData.length, 22);
    innerLfh.writeUInt16LE(innerLfhName.length, 26);
    innerLfh.writeUInt16LE(0, 28);
    const innerRecord = Buffer.concat([innerLfh, innerLfhName, innerData]);

    const outerPayload = Buffer.concat([Buffer.from('XXXX'), innerRecord]);
    const outerName = 'a.xml';
    // Entry 1 starts at 0; payload starts at 30 + 5 = 35; innerRecord starts at 35 + 4 = 39!
    const overlapZip = buildSyntheticZip([
      { name: outerName, data: outerPayload, method: 0 },
      {
        name: 'b.xml',
        data: innerData,
        method: 0,
        localHeaderOffsetOverride: 30 + outerName.length + 4,
      },
    ]);

    expect(() => SafeZipReader.open(zipBuf)).toThrow(DocumentConversionError);
    try {
      SafeZipReader.open(overlapZip);
      throw new Error('expected overlapping extent refusal');
    } catch (err) {
      expect(err).toBeInstanceOf(DocumentConversionError);
      expect((err as DocumentConversionError).code).toBe('document_limit_exceeded');
      expect((err as DocumentConversionError).docReason).toBe('zip_overlapping_extents');
    }
  });

  test('rejects ZIP64 sentinel, ZIP64 locator, and ZIP64 extra fields', () => {
    const withSentinel = buildSyntheticZip(
      [{ name: 'a.txt', data: 'hi', method: 0 }],
      { totalEntriesOverride: 0xffff, entriesOnDiskOverride: 0xffff },
    );
    const withLocator = buildSyntheticZip(
      [{ name: 'a.txt', data: 'hi', method: 0 }],
      { prependZip64Locator: true },
    );
    const zip64Extra = Buffer.from([0x01, 0x00, 0x08, 0x00, 0, 0, 0, 0, 0, 0, 0, 0]);
    const withExtra = buildSyntheticZip([
      { name: 'a.txt', data: 'hi', method: 0, cdExtra: zip64Extra },
    ]);

    for (const buf of [withSentinel, withLocator, withExtra]) {
      try {
        SafeZipReader.open(buf);
        throw new Error('expected zip64 refusal');
      } catch (err) {
        expect(err).toBeInstanceOf(DocumentConversionError);
        expect((err as DocumentConversionError).code).toBe('document_unsupported');
        expect((err as DocumentConversionError).docReason).toBe('zip64_unsupported');
      }
    }
  });

  test('rejects multi-disk spans, BZIP2/LZMA codecs, encrypted entries, symlinks, path traversal, and duplicates', () => {
    const multiDisk = buildSyntheticZip([{ name: 'a.txt', data: 'hi', method: 0 }], { diskNumber: 1 });
    const bzip2 = buildSyntheticZip([{ name: 'a.txt', data: 'hi', method: 12 }]);
    const lzma = buildSyntheticZip([{ name: 'a.txt', data: 'hi', method: 14 }]);
    const encrypted = buildSyntheticZip([{ name: 'a.txt', data: 'hi', method: 0, flags: 0x0001 }]);
    const symlink = buildSyntheticZip([
      { name: 'link.xml', data: '/etc/passwd', method: 0, versionMadeBy: (3 << 8) | 20, externalAttrs: (0o120777 << 16) >>> 0 },
    ]);
    const zipSlip = buildSyntheticZip([{ name: '../escape.xml', data: 'x', method: 0 }]);
    const absPath = buildSyntheticZip([{ name: '/etc/passwd', data: 'x', method: 0 }]);
    const backslash = buildSyntheticZip([{ name: 'word\\document.xml', data: 'x', method: 0 }]);
    const nulName = buildSyntheticZip([{ name: 'word/doc\0.xml', data: 'x', method: 0 }]);
    const dupCase = buildSyntheticZip([
      { name: 'word/Document.xml', data: '<a/>', method: 0 },
      { name: 'word/document.xml', data: '<b/>', method: 0 },
    ]);

    expect(() => SafeZipReader.open(multiDisk)).toThrow(/Multi-disk/);
    expect(() => SafeZipReader.open(bzip2)).toThrow(/unsupported compression method 12/);
    expect(() => SafeZipReader.open(lzma)).toThrow(/unsupported compression method 14/);
    try {
      SafeZipReader.open(encrypted);
      throw new Error('expected encrypted refusal');
    } catch (err) {
      expect((err as DocumentConversionError).code).toBe('document_encrypted');
    }
    expect(() => SafeZipReader.open(symlink)).toThrow(/symlink/);
    expect(() => SafeZipReader.open(zipSlip)).toThrow(/path traversal/);
    expect(() => SafeZipReader.open(absPath)).toThrow(/absolute/);
    expect(() => SafeZipReader.open(backslash)).toThrow(/backslash/);
    expect(() => SafeZipReader.open(nulName)).toThrow(/control or NUL/);
    expect(() => SafeZipReader.open(dupCase)).toThrow(/duplicate normalized/);
  });

  test('rejects Central Directory vs Local File Header mismatch, CRC mismatch, and trailing junk after EOCD', () => {
    const lfhMismatch = buildSyntheticZip([
      { name: 'a.xml', data: 'hello', method: 0, lfhUncompSizeOverride: 999 },
    ]);
    const crcBad = buildSyntheticZip([
      { name: 'a.xml', data: 'hello', method: 0, crcOverride: 0xdeadbeef },
    ]);
    const trailingJunk = buildSyntheticZip(
      [{ name: 'a.xml', data: 'hello', method: 0 }],
      { trailingJunk: Buffer.from('polyglot-tail') },
    );

    expect(() => SafeZipReader.open(lfhMismatch)).toThrow(DocumentConversionError);
    expect(() => SafeZipReader.open(trailingJunk)).toThrow(DocumentConversionError);

    const reader = SafeZipReader.open(crcBad);
    try {
      reader.readEntry('a.xml');
      throw new Error('expected CRC refusal');
    } catch (err) {
      expect((err as DocumentConversionError).code).toBe('document_unreadable');
      expect((err as DocumentConversionError).docReason).toBe('zip_crc_mismatch');
    }
  });

  test('enforces cumulative maxTotalDecompressedBytes across repeated reads of the same entry', async () => {
    const payload = Buffer.alloc(4096, 0x61);
    const zipBuf = buildSyntheticZip([{ name: 'a.xml', data: payload, method: 0 }]);
    const tightLimits = resolveConversionLimits({ maxTotalDecompressedBytes: 10_000 });

    // Also proves the sticky budget latch: even if the caller catches the 3rd read,
    // runWithConversionBudget rethrows the latched terminal error at exit!
    await expect(
      runWithConversionBudget(tightLimits, () => {
        const reader = SafeZipReader.open(zipBuf, tightLimits);
        expect(reader.readEntry('a.xml').byteLength).toBe(4096);
        expect(reader.readEntry('a.xml').byteLength).toBe(4096);
        expect(() => reader.readEntry('a.xml')).toThrow(DocumentConversionError);
      }),
    ).rejects.toThrow(DocumentConversionError);
  });
});
