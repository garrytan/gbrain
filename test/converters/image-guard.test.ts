import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  assertIsobmffPixelBudget,
  DEFAULT_MAX_IMAGE_PIXELS,
  DocumentConversionError,
  parseMaxImagePixelsConfig,
} from '../../src/core/converters/index.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importImageFile } from '../../src/core/import-file.ts';
import { loadImageInput } from '../../src/core/search/image-loader.ts';
import { buildSyntheticIsobmff } from '../helpers/synthetic-documents.ts';

describe('image-guard — container-aware ISOBMFF (HEIC/HEIF/AVIF) pixel-bomb guard', () => {
  test('allows 48.8M px iPhone HEIF Max (8064x6048) and 200MP Android photo under default 268.4M px ceiling', () => {
    const iphoneHeifMax = buildSyntheticIsobmff({
      majorBrand: 'heic',
      ispes: [{ width: 8064, height: 6048 }],
    });
    const report1 = assertIsobmffPixelBudget(iphoneHeifMax);
    expect(report1.maxWidth).toBe(8064);
    expect(report1.maxHeight).toBe(6048);
    expect(report1.maxPixels).toBe(48_771_072);
    expect(report1.maxPixels).toBeLessThan(DEFAULT_MAX_IMAGE_PIXELS);

    const android200mp = buildSyntheticIsobmff({
      majorBrand: 'avif',
      ispes: [{ width: 16320, height: 12240 }], // 199,756,800 px
    });
    const report2 = assertIsobmffPixelBudget(android200mp);
    expect(report2.maxPixels).toBe(199_756_800);
  });

  test('refuses 900M px (30000x30000) HEIC/AVIF ispe bomb BEFORE any WASM RGBA allocation', () => {
    const bomb = buildSyntheticIsobmff({
      majorBrand: 'heic',
      ispes: [{ width: 30_000, height: 30_000 }],
    });
    try {
      assertIsobmffPixelBudget(bomb);
      throw new Error('expected pixel bomb refusal');
    } catch (err) {
      expect(err).toBeInstanceOf(DocumentConversionError);
      expect((err as DocumentConversionError).code).toBe('document_limit_exceeded');
      expect((err as DocumentConversionError).docReason).toBe('image_pixel_limit');
    }
  });

  test('refuses derived grid pixel bomb (100x100 tiles of 3000x3000) BEFORE WASM decode', () => {
    const gridBomb = buildSyntheticIsobmff({
      majorBrand: 'heic',
      ispes: [{ width: 512, height: 512 }], // innocent primary-looking ispe
      grid: {
        rows: 10,
        cols: 10,
        outWidth: 30_000,
        outHeight: 30_000,
        tileWidth: 3_000,
        tileHeight: 3_000,
      },
    });
    try {
      assertIsobmffPixelBudget(gridBomb);
      throw new Error('expected derived grid bomb refusal');
    } catch (err) {
      expect(err).toBeInstanceOf(DocumentConversionError);
      expect((err as DocumentConversionError).code).toBe('document_limit_exceeded');
    }
  });

  test('fails closed when ISOBMFF container omits ispe dimensions or is an animated avis sequence', () => {
    const noIspe = buildSyntheticIsobmff({ majorBrand: 'avif', ispes: [] });
    try {
      assertIsobmffPixelBudget(noIspe);
      throw new Error('expected missing ispe refusal');
    } catch (err) {
      expect(err).toBeInstanceOf(DocumentConversionError);
      expect((err as DocumentConversionError).code).toBe('document_unreadable');
      expect((err as DocumentConversionError).docReason).toBe('image_missing_dimensions');
    }

    const avisSeq = buildSyntheticIsobmff({
      majorBrand: 'avis',
      ispes: [{ width: 512, height: 512 }],
      includeMoov: true,
    });
    try {
      assertIsobmffPixelBudget(avisSeq);
      throw new Error('expected sequence refusal');
    } catch (err) {
      expect(err).toBeInstanceOf(DocumentConversionError);
      expect((err as DocumentConversionError).code).toBe('document_unsupported');
      expect((err as DocumentConversionError).docReason).toBe('isobmff_sequence_unsupported');
    }
  });

  test('parseMaxImagePixelsConfig respects valid overrides and falls back safely', () => {
    expect(parseMaxImagePixelsConfig(null)).toBe(DEFAULT_MAX_IMAGE_PIXELS);
    expect(parseMaxImagePixelsConfig('50000000')).toBe(50_000_000);
    expect(parseMaxImagePixelsConfig('not-a-number')).toBe(DEFAULT_MAX_IMAGE_PIXELS);
    expect(parseMaxImagePixelsConfig('10')).toBe(DEFAULT_MAX_IMAGE_PIXELS);
  });

  test('loadImageInput rejects oversized data: base64 URI BEFORE Buffer.from allocation', async () => {
    // 28,000,000 base64 chars => ~21 MiB > 20 MiB IMAGE_MAX_BYTES cap.
    const hugeBase64 = 'A'.repeat(28_000_000);
    const uri = `data:image/png;base64,${hugeBase64}`;
    await expect(loadImageInput(uri)).rejects.toThrow(/exceeds|too large|maximum/i);
  });

});

describe('image-guard — importImageFile integration', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 30_000);

  afterAll(async () => {
    await engine.disconnect();
  }, 30_000);

  test('importImageFile refuses a 900M px HEIC pixel-bomb BEFORE any WASM RGBA decode', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-heic-bomb-'));
    try {
      const bomb = buildSyntheticIsobmff({
        majorBrand: 'heic',
        ispes: [{ width: 30_000, height: 30_000 }],
      });
      const bombPath = path.join(tmpDir, 'bomb.heic');
      fs.writeFileSync(bombPath, bomb);
      const res = await importImageFile(engine, bombPath, 'bomb.heic', { noEmbed: true });
      expect(res.status).toBe('error');
      expect(res.error ?? '').toMatch(/pixel|limit|268402689/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);
});
