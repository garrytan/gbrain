/**
 * GST-4224: `gbrain export` never writes a signed storage link (an expiring URL whose query carries a token or a
 * signature) into an exported file; it writes the object's stable reference. Real PGLite through runExport, plus the
 * rewriter's own cases and its streamed form (the path segmented pages take).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runExport } from '../src/commands/export.ts';
import { runProfileExport } from '../src/commands/profile-export.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { replaceSignedStorageLinks, replaceSignedStorageLinksDeep, replaceSignedStorageLinksStream, stableStorageRef } from '../src/core/signed-storage-links.ts';

const SUPABASE_SIGNED = 'https://project-a.supabase.co/storage/v1/object/sign/brain-files/people/alice-example/photo.png?token=example-signed-token';
const S3_SIGNED = 'https://bucket-a.s3.us-east-1.amazonaws.com/archive/2026/report.pdf?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=EXAMPLEKEYID%2F20261129%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20261129T000000Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=0000example';
const PATH_STYLE_SIGNED = 'https://storage.example.com/bucket-b/notes/a.txt?X-Amz-Credential=EXAMPLEKEYID&X-Amz-Signature=0000example';
const R2_SIGNED = 'https://account-a.r2.cloudflarestorage.com/bucket-b/notes/a.txt?X-Amz-Credential=EXAMPLEKEYID&X-Amz-Signature=0000example';
const GCS_SIGNED = 'https://storage.googleapis.com/bucket-c/media/clip.mp4?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=example&X-Goog-Signature=0000example';
const SIGV2_SIGNED = 'https://bucket-d.s3.amazonaws.com/old/file.bin?AWSAccessKeyId=EXAMPLEKEYID&Expires=86400&Signature=example%3D';
const CDN_SIGNED = 'https://cdn.example.com/files/a.jpg?Expires=86400&Signature=example&Key-Pair-Id=EXAMPLE';

/** The credential values the fixtures carry; no exported file may hold one. */
const CREDENTIALS = /example-signed-token|EXAMPLEKEYID|0000example|1111example|example-download-token|example-session|example%3D|Signature=example|sig=example/;
/** Every credential-bearing shape the exported files must never hold (the public page's own token= stays). */
const SIGNED_MARKERS = /example-signed-token|X-Amz-Signature|X-Amz-Credential|X-Goog-Signature|[?&]Signature=|AWSAccessKeyId|Key-Pair-Id|Authorization=|\/object\/sign\//;

describe('stableStorageRef', () => {
  test('maps each signed storage link to the stable reference files upload records', () => {
    expect(stableStorageRef(SUPABASE_SIGNED)).toBe('supabase://brain-files/people/alice-example/photo.png');
    expect(stableStorageRef(S3_SIGNED)).toBe('s3://bucket-a/archive/2026/report.pdf');
    expect(stableStorageRef(PATH_STYLE_SIGNED)).toBe('https://storage.example.com/bucket-b/notes/a.txt');
    expect(stableStorageRef(R2_SIGNED)).toBe('s3://bucket-b/notes/a.txt');
    expect(stableStorageRef(GCS_SIGNED)).toBe('gs://bucket-c/media/clip.mp4');
    expect(stableStorageRef(SIGV2_SIGNED)).toBe('s3://bucket-d/old/file.bin');
    expect(stableStorageRef(CDN_SIGNED)).toBe('https://cdn.example.com/files/a.jpg');
    expect(stableStorageRef(S3_SIGNED.replace(/&/g, '&amp;'))).toBe('s3://bucket-a/archive/2026/report.pdf');
  });

  test('a link whose path holds a parenthesis keeps its path and loses only its credential, inline and streamed', async () => {
    const supabase = "https://project-a.supabase.co/storage/v1/object/sign/brain-files/Screenshot%20(1)/Bob's%20photo.png?token=example-signed-token";
    const s3 = "https://bucket-a.s3.us-east-1.amazonaws.com/shots/Screenshot%20(2).png?X-Amz-Credential=EXAMPLEKEYID&X-Amz-Signature=0000example";
    const text = `see ![a](${supabase}) and (${s3}) end`;
    const expected = "see ![a](https://project-a.supabase.co/storage/v1/object/sign/brain-files/Screenshot%20(1)/Bob's%20photo.png?token=REDACTED) and (https://bucket-a.s3.us-east-1.amazonaws.com/shots/Screenshot%20(2).png?X-Amz-Credential=REDACTED&X-Amz-Signature=REDACTED) end";
    expect(replaceSignedStorageLinks(text)).toBe(expected);
    let streamed = '';
    for await (const piece of replaceSignedStorageLinksStream((async function* () { for (let at = 0; at < text.length; at += 5) yield text.slice(at, at + 5); })())) streamed += piece;
    expect(streamed).toBe(expected);
    expect(replaceSignedStorageLinks("https://bucket-a.s3.amazonaws.com/k.png?X-Amz-Algorithm=AWS4&#38;X-Amz-Credential=EXAMPLEKEYID&#38;X-Amz-Signature=0000example")).toBe('s3://bucket-a/k.png');
  });

  test('covers image-transform, Azure SAS, JSON-escaped, nested and unparsable signed links', () => {
    expect(stableStorageRef('https://project-a.supabase.co/storage/v1/render/image/sign/brain-files/a.png?token=example-signed-token&width=200')).toBe('supabase://brain-files/a.png');
    expect(stableStorageRef('https://account-a.blob.core.windows.net/container-a/b.pdf?sv=2022-11-02&se=2026-11-30&sp=r&sig=example')).toBe('https://account-a.blob.core.windows.net/container-a/b.pdf');
    const escaped = S3_SIGNED.replace(/&/g, '\\u0026');
    const redacted = escaped.replace('EXAMPLEKEYID%2F20261129%2Fus-east-1%2Fs3%2Faws4_request', 'REDACTED').replace('0000example', 'REDACTED');
    expect(replaceSignedStorageLinks(`{"a": "${escaped}"}`)).toBe(`{"a": "${redacted}"}`);
    expect(replaceSignedStorageLinks(JSON.stringify(escaped))).toBe(JSON.stringify(redacted));
    expect(stableStorageRef(`https://app.example.com/_next/image?url=${encodeURIComponent(S3_SIGNED)}&w=640`)).toBe('https://app.example.com/_next/image');
    expect(stableStorageRef('https://storage.example.com:99999/bucket-b/k.txt?X-Amz-Signature=0000example')).toBe('https://storage.example.com:99999/bucket-b/k.txt');
  });

  test('closes the leak gaps: native B2, relative Supabase, an unencoded space in the query, brackets and escapes in the path', () => {
    const cases: Array<[string, string]> = [
      ['https://f002.backblazeb2.com/file/bucket-e/k.png?Authorization=example-download-token', 'https://f002.backblazeb2.com/file/bucket-e/k.png'],
      ['/object/sign/brain-files/a.png?token=example-signed-token', '/object/sign/brain-files/a.png?token=REDACTED'],
      ['/storage/v1/object/sign/brain-files/b.png?token=example-signed-token', '/storage/v1/object/sign/brain-files/b.png?token=REDACTED'],
      ['https://bucket-a.s3.amazonaws.com/k.pdf?response-content-disposition=attachment; filename=a.pdf&X-Amz-Signature=0000example', 'https://bucket-a.s3.amazonaws.com/k.pdf?response-content-disposition=attachment; filename=a.pdf&X-Amz-Signature=REDACTED'],
      ['https://bucket-a.s3.amazonaws.com/a[1].png?X-Amz-Credential=EXAMPLEKEYID&X-Amz-Signature=0000example', 'https://bucket-a.s3.amazonaws.com/a[1].png?X-Amz-Credential=REDACTED&X-Amz-Signature=REDACTED'],
      ['https://bucket-a.s3.amazonaws.com/my\\_file.png?X-Amz-Credential=EXAMPLEKEYID&X-Amz-Signature=0000example', 'https://bucket-a.s3.amazonaws.com/my\\_file.png?X-Amz-Credential=REDACTED&X-Amz-Signature=REDACTED'],
      ["https://project-a.supabase.co/storage/v1/object/sign/b/Bob's (1).png?token=example-signed-token", "https://project-a.supabase.co/storage/v1/object/sign/b/Bob's (1).png?token=REDACTED"],
    ];
    for (const [link, out] of cases) {
      expect(replaceSignedStorageLinks(`see ${link} end`)).toBe(`see ${out} end`);
      expect(replaceSignedStorageLinks(JSON.stringify({ signedURL: link }))).not.toMatch(CREDENTIALS);
    }
    expect(replaceSignedStorageLinks('{"signedURL":"/object/sign/brain-files/a.png?token=example-signed-token"}')).toBe('{"signedURL":"/object/sign/brain-files/a.png?token=REDACTED"}');
  });

  test('a table row or a sentence keeps its cells and punctuation: | and a trailing , or . stay outside the link', () => {
    const ref = 's3://bucket-a/archive/2026/report.pdf';
    expect(replaceSignedStorageLinks(`| photo | ${S3_SIGNED}| told me |`)).toBe(`| photo | ${ref}| told me |`);
    expect(replaceSignedStorageLinks(`|${S3_SIGNED}|next|`)).toBe(`|${ref}|next|`);
    expect(replaceSignedStorageLinks(`see ${S3_SIGNED}, then ${S3_SIGNED}.`)).toBe(`see ${ref}, then ${ref}.`);
    const facts = `| id | claim | source |\n|---|---|---|\n| 1 | photo at ${SUPABASE_SIGNED} | user_said |\n`;
    const out = replaceSignedStorageLinks(facts);
    expect(out.split('\n')[2]!.split('|').length).toBe(facts.split('\n')[2]!.split('|').length);
    expect(out).toContain('| 1 | photo at supabase://brain-files/people/alice-example/photo.png | user_said |');
  });

  test('a Markdown-escaped query still loses every credential after the escape', () => {
    const link = 'https://bucket-a.s3.amazonaws.com/k.png?X-Amz-Credential=EXAMPLEKEYID%2Fus-east-1%2Fs3%2Faws4\\_request&X-Amz-Security-Token=example-session&X-Amz-Signature=0000example';
    expect(replaceSignedStorageLinks(`see ${link} end`)).toBe('see https://bucket-a.s3.amazonaws.com/k.png?X-Amz-Credential=REDACTED&X-Amz-Security-Token=REDACTED&X-Amz-Signature=REDACTED end');
  });

  test('a percent-encoded Supabase link inside a proxy link loses its token, absolute or relative', () => {
    const encoded = encodeURIComponent(SUPABASE_SIGNED);
    expect(replaceSignedStorageLinks(`see https://app.example.com/_next/image?url=${encoded}&w=640 end`)).toBe('see https://app.example.com/_next/image end');
    const relative = replaceSignedStorageLinks(`![a](/_next/image?url=${encoded}&w=640)`);
    expect(relative).not.toMatch(CREDENTIALS);
    expect(relative).toContain('%3Ftoken%3DREDACTED&w=640)');
  });

  test('a relative Supabase link after an absolute link on the same line is still redacted', () => {
    expect(replaceSignedStorageLinks(`<https://example.com/a> then /object/sign/brain-files/a.png?token=example-signed-token`))
      .toBe('<https://example.com/a> then /object/sign/brain-files/a.png?token=REDACTED');
    expect(replaceSignedStorageLinks(`${S3_SIGNED} then /storage/v1/object/sign/brain-files/a.png?token=example-signed-token`))
      .toBe('s3://bucket-a/archive/2026/report.pdf then /storage/v1/object/sign/brain-files/a.png?token=REDACTED');
  });

  test('a link longer than 16 KiB is replaced whole, inline and streamed', async () => {
    const key = `big/${'k'.repeat(20 * 1024)}.bin`;
    const text = `a https://bucket-a.s3.us-east-1.amazonaws.com/${key}?X-Amz-Credential=EXAMPLEKEYID&X-Amz-Signature=0000example b\n`;
    expect(replaceSignedStorageLinks(text)).toBe(`a s3://bucket-a/${key} b\n`);
    let streamed = '';
    for await (const piece of replaceSignedStorageLinksStream((async function* () { for (let at = 0; at < text.length; at += 4096) yield text.slice(at, at + 4096); })())) streamed += piece;
    expect(streamed).toBe(`a s3://bucket-a/${key} b\n`);
  });

  test('a signature whose companion comes after it, or a CloudFront policy link, loses its signature without a clean end', () => {
    const cases: Array<[string, string]> = [
      ['https://d.cloudfront.net/a.jpg?Policy=e&Signature=AbC\\_example-session&Key-Pair-Id=K x', 'https://d.cloudfront.net/a.jpg?Policy=e&Signature=REDACTED&Key-Pair-Id=K x'],
      ['https://d.cloudfront.net/a(1).jpg?Signature=example-session&Key-Pair-Id=K x', 'https://d.cloudfront.net/a(1).jpg?Signature=REDACTED&Key-Pair-Id=K x'],
      ['https://bucket-a.s3.amazonaws.com/a(1).png?Signature=example-session&Expires=86400&AWSAccessKeyId=EXAMPLEKEYID x', 'https://bucket-a.s3.amazonaws.com/a(1).png?Signature=REDACTED&Expires=86400&AWSAccessKeyId=REDACTED x'],
      ['https://account-a.blob.core.windows.net/c/a\\_b?sig=example-session&sv=2022-11-02 x', 'https://account-a.blob.core.windows.net/c/a\\_b?sig=REDACTED&sv=2022-11-02 x'],
    ];
    for (const [link, out] of cases) expect(replaceSignedStorageLinks(link)).toBe(out);
  });

  test('a signed link percent-encoded in a proxy path loses its credentials', () => {
    const out = replaceSignedStorageLinks(`see https://proxy.example.com/img/${encodeURIComponent(S3_SIGNED)} end`);
    expect(out).not.toMatch(CREDENTIALS);
    expect(out).toStartWith('see https://proxy.example.com/img/https%3A%2F%2Fbucket-a.s3.us-east-1.amazonaws.com%2Farchive%2F2026%2Freport.pdf%3F');
    expect(out).toEndWith(' end');
    const supabase = replaceSignedStorageLinks(`see https://proxy.example.com/img/${encodeURIComponent(SUPABASE_SIGNED)} end`);
    expect(supabase).not.toMatch(CREDENTIALS);
    expect(supabase).toContain('%3Ftoken%3DREDACTED end');
  });

  test('a Supabase link with JSON-escaped slashes loses its token, absolute or relative', () => {
    const absolute = '{"url":"https:\\/\\/project-a.supabase.co\\/storage\\/v1\\/object\\/sign\\/b\\/k.png?token=example-signed-token"}';
    expect(replaceSignedStorageLinks(absolute)).toBe(absolute.replace('example-signed-token', 'REDACTED'));
    const relative = '{"signedURL":"\\/object\\/sign\\/b\\/k.png?token=example-signed-token"}';
    expect(replaceSignedStorageLinks(relative)).toBe(relative.replace('example-signed-token', 'REDACTED'));
  });

  test('Unicode whitespace ends a link, so the words after it stay', () => {
    for (const space of ['\u2003', '\u3000', '\u2028']) expect(replaceSignedStorageLinks(`see ${S3_SIGNED}${space}and more`)).toBe(`see s3://bucket-a/archive/2026/report.pdf${space}and more`);
  });

  test('keys: an unchanged key keeps its own entry beside a rewritten one, and a __proto__ key stays a key', () => {
    const ref = 's3://bucket-a/archive/2026/report.pdf';
    expect(replaceSignedStorageLinksDeep<Record<string, string>>({ [S3_SIGNED]: 'a', [ref]: 'b' })).toEqual({ [`${ref}~2`]: 'a', [ref]: 'b' });
    const raw = '{"__proto__":{"a":1},"b":2}';
    expect(JSON.stringify(replaceSignedStorageLinksDeep(JSON.parse(raw)))).toBe(raw);
  });

  test('keeps an Azure snapshot or version pin', () => {
    expect(stableStorageRef('https://account-a.blob.core.windows.net/c/b.pdf?snapshot=2026-11-29T00%3A00%3A00Z&sv=2022-11-02&sig=example')).toBe('https://account-a.blob.core.windows.net/c/b.pdf?snapshot=2026-11-29T00%3A00%3A00Z');
    expect(stableStorageRef('https://account-a.blob.core.windows.net/c/b.pdf?versionid=2026-11-29T00%3A00%3A00Z&sv=2022-11-02&sig=example')).toBe('https://account-a.blob.core.windows.net/c/b.pdf?versionid=2026-11-29T00%3A00%3A00Z');
  });

  test('keeps the exact key, a version pin and a dotted bucket, and never swallows a neighbouring link', () => {
    expect(stableStorageRef('https://bucket-a.s3.us-east-1.amazonaws.com/a//b/?X-Amz-Signature=0000example')).toBe('s3://bucket-a/a//b/');
    expect(stableStorageRef('https://bucket-a.s3.us-east-1.amazonaws.com/k.pdf?versionId=v1&X-Amz-Signature=0000example')).toBe('s3://bucket-a/k.pdf?versionId=v1');
    expect(stableStorageRef('https://docs.s3.backup.s3.us-east-1.amazonaws.com/k?X-Amz-Signature=0000example')).toBe('s3://docs.s3.backup/k');
    expect(replaceSignedStorageLinks(`[a](https://example.com/foo)(${S3_SIGNED})`)).toBe('[a](https://example.com/foo)(s3://bucket-a/archive/2026/report.pdf)');
    expect(replaceSignedStorageLinks(`['https://cdn.example.com/x.png','${S3_SIGNED}']`)).toBe("['https://cdn.example.com/x.png','s3://bucket-a/archive/2026/report.pdf']");
    expect(replaceSignedStorageLinks('https://example.com/docs/object/sign/x/y?token=invite')).toBe('https://example.com/docs/object/sign/x/y?token=invite');
  });

  test('runs in linear time on a long run of link starts and markers with no delimiter', () => {
    const run = 'http://a?sig=1&Signature=2'.repeat(40_000);
    const starts = 'http://a/'.repeat(150_000);
    const started = performance.now();
    expect(replaceSignedStorageLinks(run)).toBe(run);
    expect(replaceSignedStorageLinks(starts)).toBe(starts);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test('leaves unsigned links alone, a token or a bare sig= on an ordinary page included', () => {
    for (const url of ['https://example.com/page?token=invite', 'https://example.com/x?id=5&sig=abc', 'https://example.com/x?Signature=mine', 'https://project-a.supabase.co/storage/v1/object/public/brain-files/a.png', 'https://example.com/a?b=c#d']) {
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

  test('a forced release of a long run never splits a surrogate pair', async () => {
    const size = 70 * 1024;
    const text = 'x'.repeat(size - 8193) + '\u{1F600}' + 'y'.repeat(8191);
    expect(text.length).toBe(size);
    const pieces: string[] = [];
    for await (const piece of replaceSignedStorageLinksStream((async function* () { yield text; })())) pieces.push(piece);
    expect(pieces.join('')).toBe(text);
    for (const piece of pieces) expect(piece.isWellFormed()).toBe(true);
  });

  test('a long link not yet seen as signed at a forced release still loses its token', async () => {
    const link = `https://project-a.supabase.co/storage/v1/object/sign/brain-files/${'a'.repeat(9000)}`;
    const text = `${'x'.repeat(60000)} ${link}?token=example-signed-token more\n`;
    async function* pieces() { yield `${'x'.repeat(60000)} ${link}`; yield '?token=example-signed-token more\n'; }
    let out = '';
    for await (const piece of replaceSignedStorageLinksStream(pieces())) out += piece;
    expect(out).not.toMatch(CREDENTIALS);
    expect(out).toBe(replaceSignedStorageLinks(text));
  });

  test('a link longer than the carry keeps no credential, and the carry stays bounded', async () => {
    const link = `https://project-a.supabase.co/storage/v1/object/sign/brain-files/${'a'.repeat(80_000)}`;
    async function* pieces() { for (let at = 0; at < link.length; at += 4096) yield link.slice(at, at + 4096); yield '?token=example-signed-token more\n'; }
    const sizes: number[] = [];
    let out = '';
    for await (const piece of replaceSignedStorageLinksStream(pieces())) { out += piece; sizes.push(piece.length); }
    expect(out).not.toMatch(CREDENTIALS);
    expect(out).toEndWith('?token=REDACTED more\n');
    expect(out.length).toBe(link.length + '?token=REDACTED more\n'.length);
    expect(sizes.length).toBeGreaterThan(1);
  });

  test('a credential value longer than the carry is redacted whole and its rest dropped as it arrives', async () => {
    const text = `/object/sign/brain-files/k?token=${'A'.repeat(100_000)} tail\n`;
    async function* pieces() { for (let at = 0; at < text.length; at += 10_000) yield text.slice(at, at + 10_000); }
    const yielded: string[] = [];
    for await (const piece of replaceSignedStorageLinksStream(pieces())) yielded.push(piece);
    const out = yielded.join('');
    expect(yielded.length).toBeGreaterThan(2);
    expect(out).toBe('/object/sign/brain-files/k?token=REDACTED tail\n');
    expect(out).toBe(replaceSignedStorageLinks(text));
  });

  test('a byte order mark at the start of a streamed byte piece is kept, as the inline path keeps it', async () => {
    let out = '';
    for await (const piece of replaceSignedStorageLinksStream((async function* () { yield 'head\n'; yield new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x0a]); })())) out += piece;
    expect(out).toBe('head\n\uFEFFa\n');
  });

  test('a scheme split across a forced release of a long run is still found', async () => {
    const filler = 'x'.repeat(70 * 1024);
    async function* pieces() {
      yield filler + 'htt';
      yield S3_SIGNED.slice(3);
    }
    let out = '';
    for await (const piece of replaceSignedStorageLinksStream(pieces())) out += piece;
    expect(out).toBe(filler + 's3://bucket-a/archive/2026/report.pdf');
  });

  test('a run longer than the carry with no link end is released at its last link start, and the link is still replaced', async () => {
    const filler = 'x'.repeat(70 * 1024);
    const text = filler + SUPABASE_SIGNED;
    async function* pieces() {
      yield filler.slice(0, 40 * 1024);
      yield filler.slice(40 * 1024) + SUPABASE_SIGNED.slice(0, 30);
      yield SUPABASE_SIGNED.slice(30);
    }
    let out = '';
    for await (const piece of replaceSignedStorageLinksStream(pieces())) out += piece;
    expect(out).toBe(replaceSignedStorageLinks(text));
    expect(out).toBe(filler + 'supabase://brain-files/people/alice-example/photo.png');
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
    await engine.addTag('people/alice-example', `photo-${SUPABASE_SIGNED}`, { sourceId: 'default' });
    await engine.putRawData('people/alice-example', S3_SIGNED, { note: 'source key' }, { sourceId: 'default' });
    await engine.putRawData('people/alice-example', 'feed', { attachment: SIGV2_SIGNED, cdn: CDN_SIGNED, [S3_SIGNED]: 'first', [S3_SIGNED.replace('0000example', '1111example')]: 'second' }, { sourceId: 'default' });

    const report = await runExport(engine, ['--dir', join(tmp, 'out')]);

    const page = readFileSync(join(tmp, 'out', 'people', 'alice-example.md'), 'utf8');
    const sidecar = readFileSync(join(tmp, 'out', 'people', '.raw', 'alice-example.json'), 'utf8');
    expect(page).not.toMatch(SIGNED_MARKERS);
    expect(`${page}\n${sidecar}`).not.toMatch(CREDENTIALS);
    expect(page).toContain('![photo](supabase://brain-files/people/alice-example/photo.png)');
    expect(page).toMatch(/photo_url: (?:>-\n\s+)?supabase:\/\/brain-files\/people\/alice-example\/photo\.png\n/);
    expect(page).toContain('[pdf](s3://bucket-a/archive/2026/report.pdf)');
    expect(page).toContain('gs://bucket-c/media/clip.mp4');
    expect(page).toContain('<https://storage.example.com/bucket-b/notes/a.txt>');
    expect(page).toContain('https://example.com/page?token=invite');
    expect(JSON.parse(sidecar)['s3://bucket-a/archive/2026/report.pdf']).toEqual({ note: 'source key' });
    expect(JSON.parse(sidecar).feed).toEqual({ attachment: 's3://bucket-d/old/file.bin', cdn: 'https://cdn.example.com/files/a.jpg', 's3://bucket-a/archive/2026/report.pdf': 'first', 's3://bucket-a/archive/2026/report.pdf~2': 'second' });
    expect(report?.signed_links_replaced).toBe(11);
    expect(logged.join('\n')).toContain('11 signed storage link(s) were written without their expiring credentials');
  });

  test('a segmented page streams out with stable references, links across its read pieces included', async () => {
    await engine.setConfig('pages.segmented_storage', 'on');
    const lines: string[] = [];
    for (let i = 0; i < 36_000; i++) lines.push(i % 3000 === 1500 ? `line ${i} ![photo](${SUPABASE_SIGNED}) and <${S3_SIGNED}>` : `line ${String(i).padStart(6, '0')} acme-example noted the widget plan`);
    const body = '---\ntitle: Segmented example\ntype: note\n---\n' + lines.join('\n') + '\n';
    expect((await importFromContent(engine, 'notes/segmented-example', body, { sourceId: 'default', noEmbed: true })).status).toBe('imported');
    const [row] = await engine.executeRaw<{ body_storage: string }>("SELECT body_storage FROM pages WHERE slug='notes/segmented-example'");
    expect(row?.body_storage).toBe('segmented');

    const report = await runExport(engine, ['--dir', join(tmp, 'seg'), '--slug-prefix', 'notes/segmented-']);

    const page = readFileSync(join(tmp, 'seg', 'notes', 'segmented-example.md'), 'utf8');
    expect(page).not.toMatch(SIGNED_MARKERS);
    expect(page.split('![photo](supabase://brain-files/people/alice-example/photo.png)').length - 1).toBe(12);
    expect(page.split('<s3://bucket-a/archive/2026/report.pdf>').length - 1).toBe(12);
    expect(page).toContain('line 035999 acme-example noted the widget plan');
    expect(report?.signed_links_replaced).toBe(24);
  }, 300_000);
});

describe('gbrain profile export — signed storage links', () => {
  test('a fact holding a signed link is exported with its stable reference', async () => {
    const claim = `Headshot at ${S3_SIGNED}`;
    const fact = { fact_id: '1', source_id: 'default', facet: 'photo', claim, provenance: 'told me', content_origin: 'user_said', valid_from: '2026-11-01T00:00:00.000Z', visibility: 'world', confidence: 1 };
    const out: string[] = [];
    const write = spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; }) as never);
    try {
      await runProfileExport(['--format', 'memory-text'], async () => ({ profile: { entity: { slug: 'memory/owner', basis: 'reserved_page' }, constraints: [], facets: [fact], preferences: [], relationships: [], withheld: 0 } }));
    } finally { write.mockRestore(); }
    const text = out.join('');
    expect(text).not.toMatch(SIGNED_MARKERS);
    expect(text).toBe('[2026-11-01] - Headshot at s3://bucket-a/archive/2026/report.pdf\n');
  });

  test('a fact the brain cut at the claim cap is still reported as cut after its link shrinks', async () => {
    const claim = `${'Headshot '.repeat(40)}${S3_SIGNED}`.slice(0, 500);
    const fact = { fact_id: '1', source_id: 'default', facet: 'photo', claim, provenance: 'told me', content_origin: 'user_said', valid_from: '2026-11-01T00:00:00.000Z', visibility: 'world', confidence: 1 };
    const out: string[] = [];
    const errors: string[] = [];
    const write = spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; }) as never);
    const error = spyOn(console, 'error').mockImplementation(((...args: unknown[]) => { errors.push(args.join(' ')); }) as never);
    try {
      await runProfileExport(['--format', 'memory-text'], async () => ({ profile: { entity: { slug: 'memory/owner', basis: 'reserved_page' }, constraints: [], facets: [fact], preferences: [], relationships: [], withheld: 0 } }));
    } finally { write.mockRestore(); error.mockRestore(); }
    expect(out.join('')).not.toMatch(CREDENTIALS);
    expect(out.join('')).toContain('s3://bucket-a/archive/2026/report.pdf');
    expect(errors.join('\n')).toContain('1 fact(s) longer than 500 characters were cut');
  });
});
