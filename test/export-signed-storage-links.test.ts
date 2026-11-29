/**
 * GST-4224: `gbrain export` never writes a signed storage link (an expiring URL whose query carries a token or a
 * signature) into an exported file; it writes the object's stable reference. Real PGLite through runExport, plus the
 * rewriter's own cases and its streamed form (the path segmented pages take).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runExport } from '../src/commands/export.ts';
import { replaceSignedStorageLinks, replaceSignedStorageLinksStream, stableStorageRef } from '../src/core/signed-storage-links.ts';

const SUPABASE_SIGNED = 'https://project-a.supabase.co/storage/v1/object/sign/brain-files/people/alice-example/photo.png?token=example-signed-token';
const S3_SIGNED = 'https://bucket-a.s3.us-east-1.amazonaws.com/archive/2026/report.pdf?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=EXAMPLEKEYID%2F20261129%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20261129T000000Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=0000example';
const PATH_STYLE_SIGNED = 'https://storage.example.com/bucket-b/notes/a.txt?X-Amz-Credential=EXAMPLEKEYID&X-Amz-Signature=0000example';
const GCS_SIGNED = 'https://storage.googleapis.com/bucket-c/media/clip.mp4?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=example&X-Goog-Signature=0000example';
const SIGV2_SIGNED = 'https://bucket-d.s3.amazonaws.com/old/file.bin?AWSAccessKeyId=EXAMPLEKEYID&Expires=1700000000&Signature=example%3D';
const CDN_SIGNED = 'https://cdn.example.com/files/a.jpg?Expires=1700000000&Signature=example&Key-Pair-Id=EXAMPLE';

/** Every credential-bearing shape the exported files must never hold (the public page's own token= stays). */
const SIGNED_MARKERS = /example-signed-token|X-Amz-Signature=|X-Amz-Credential=|X-Goog-Signature=|[?&]Signature=|AWSAccessKeyId=|Key-Pair-Id=|\/object\/sign\//;

describe('stableStorageRef', () => {
  test('maps each signed storage link to the stable reference files upload records', () => {
    expect(stableStorageRef(SUPABASE_SIGNED)).toBe('supabase://brain-files/people/alice-example/photo.png');
    expect(stableStorageRef(S3_SIGNED)).toBe('s3://bucket-a/archive/2026/report.pdf');
    expect(stableStorageRef(PATH_STYLE_SIGNED)).toBe('s3://bucket-b/notes/a.txt');
    expect(stableStorageRef(GCS_SIGNED)).toBe('gs://bucket-c/media/clip.mp4');
    expect(stableStorageRef(SIGV2_SIGNED)).toBe('s3://bucket-d/old/file.bin');
    expect(stableStorageRef(CDN_SIGNED)).toBe('https://cdn.example.com/files/a.jpg');
    expect(stableStorageRef(S3_SIGNED.replace(/&/g, '&amp;'))).toBe('s3://bucket-a/archive/2026/report.pdf');
  });

  test('leaves unsigned links alone, a token on a non-storage page included', () => {
    for (const url of ['https://example.com/page?token=invite', 'https://project-a.supabase.co/storage/v1/object/public/brain-files/a.png', 'https://example.com/a?b=c#d']) {
      expect(stableStorageRef(url)).toBeNull();
      expect(replaceSignedStorageLinks(`see ${url} here`)).toBe(`see ${url} here`);
    }
  });
});

describe('replaceSignedStorageLinksStream', () => {
  test('replaces a link split across pieces, bytes and strings alike, and keeps the rest byte for byte', async () => {
    const text = `head\n![photo](${SUPABASE_SIGNED}) then <${S3_SIGNED}>\nend é\n`;
    const bytes = Buffer.from(text, 'utf8');
    const count = { replaced: 0 };
    async function* pieces() {
      yield 'head\n';
      for (let at = 5; at < bytes.length; at += 7) yield bytes.subarray(at, Math.min(at + 7, bytes.length));
    }
    let out = '';
    for await (const piece of replaceSignedStorageLinksStream(pieces(), count)) out += piece;
    expect(out).toBe(replaceSignedStorageLinks(text));
    expect(out).toBe('head\n![photo](supabase://brain-files/people/alice-example/photo.png) then <s3://bucket-a/archive/2026/report.pdf>\nend é\n');
    expect(count.replaced).toBe(2);
  });
});

let engine: PGLiteEngine;
let tmp: string;
let originalLog: typeof console.log;
let logged: string[];

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-export-signed-')));
  originalLog = console.log;
  logged = [];
  console.log = (...args: unknown[]) => { logged.push(args.join(' ')); };
});

afterEach(() => {
  console.log = originalLog;
  rmSync(tmp, { recursive: true, force: true });
});

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

describe('gbrain export — signed storage links', () => {
  test('pages, frontmatter, timelines and raw sidecars carry stable references, never a signed link', async () => {
    await engine.putPage('people/alice-example', {
      type: 'person', title: 'Alice Example',
      frontmatter: { photo_url: SUPABASE_SIGNED },
      compiled_truth: `![photo](${SUPABASE_SIGNED})\n\nReport: [pdf](${S3_SIGNED}) and ${GCS_SIGNED}\n\nPublic: https://example.com/page?token=invite`,
      timeline: `- 2026-11-29: uploaded <${PATH_STYLE_SIGNED}>`,
    }, { sourceId: 'default' });
    await engine.putRawData('people/alice-example', 'feed', { attachment: SIGV2_SIGNED, cdn: CDN_SIGNED }, { sourceId: 'default' });

    const report = await runExport(engine, ['--dir', join(tmp, 'out')]);

    const page = readFileSync(join(tmp, 'out', 'people', 'alice-example.md'), 'utf8');
    const sidecar = readFileSync(join(tmp, 'out', 'people', '.raw', 'alice-example.json'), 'utf8');
    for (const file of filesUnder(join(tmp, 'out'))) expect(readFileSync(file, 'utf8')).not.toMatch(SIGNED_MARKERS);
    expect(page).toContain('![photo](supabase://brain-files/people/alice-example/photo.png)');
    expect(page).toMatch(/photo_url: (?:>-\n\s+)?supabase:\/\/brain-files\/people\/alice-example\/photo\.png\n/);
    expect(page).toContain('[pdf](s3://bucket-a/archive/2026/report.pdf)');
    expect(page).toContain('gs://bucket-c/media/clip.mp4');
    expect(page).toContain('<s3://bucket-b/notes/a.txt>');
    expect(page).toContain('https://example.com/page?token=invite');
    expect(JSON.parse(sidecar)).toEqual({ feed: { attachment: 's3://bucket-d/old/file.bin', cdn: 'https://cdn.example.com/files/a.jpg' } });
    expect(report?.signed_links_replaced).toBe(7);
    expect(logged.join('\n')).toContain('7 signed storage link(s) were written as stable references');
  });
});
