import { expect, test } from 'bun:test';
import { sha256 } from '../src/core/persistence/digest.ts';
import { SourceRawContentHasher, sourceRawContentProof } from '../src/core/persistence/source-raw-content.ts';

test('old producer envelope hashes original body bytes, not Unicode header characters or parser-normalized timeline text', () => {
  const body = '\r\n# Exact body 🧠\r\n<!-- timeline -->\r\n  retained whitespace  \r\n';
  const raw = Buffer.from('\r\n  --- \r\ntitle: Résumé 🧠\r\n\t---\t\r\n' + body);
  expect(sourceRawContentProof(raw, 'markdown-frontmatter-body-v48', sha256(raw))).toEqual({ scheme: 'markdown-frontmatter-body-v48', sha256: sha256(body) });
  const streamed = new SourceRawContentHasher('markdown-frontmatter-body-v48');
  for (let index = 0; index < raw.length; index++) streamed.update(raw.subarray(index, index + 1));
  expect(streamed.digest(sha256(raw))).toEqual(sourceRawContentProof(raw, 'markdown-frontmatter-body-v48', sha256(raw)));
});

test('frontmatter freshness and credentials changes change authentic full SHA but not source body proof', () => {
  const body = '\nIdentical original body.\n';
  const old = Buffer.from('---\ntitle: Old title\ncaptured_at: old\n---\n' + body);
  const fresh = Buffer.from('---\ntitle: New title\ncaptured_at: new\ncredential_projection: new\n---\n' + body);
  expect(sha256(fresh)).not.toBe(sha256(old));
  expect(sourceRawContentProof(fresh, 'markdown-frontmatter-body-v48', sha256(fresh))).toEqual(sourceRawContentProof(old, 'markdown-frontmatter-body-v48', sha256(old)));
});

test('unsupported, unclosed and oversized envelopes never supply a permissive body proof', () => {
  for (const raw of [Buffer.from('---yaml\ntitle: unknown envelope\n---\nbody'), Buffer.from('---\ntitle: unclosed\nbody'),
    Buffer.from('---\n' + 'x'.repeat(64 * 1024) + '\n---\nbody'), Buffer.from([45,45,45,10,255,10,45,45,45,10])]) {
    expect(sourceRawContentProof(raw, 'markdown-frontmatter-body-v48', sha256(raw))).toBeNull();
  }
});

test('invalid UTF-8 body or incomplete final code point cannot supply streamed proof', () => {
  for (const raw of [Buffer.concat([Buffer.from('---\ntitle: valid\n---\n'), Buffer.from([255])]),
    Buffer.concat([Buffer.from('plain body '), Buffer.from([0xf0, 0x9f, 0x98])])]) {
    expect(sourceRawContentProof(raw, 'markdown-frontmatter-body-v48', sha256(raw))).toBeNull();
    const streamed = new SourceRawContentHasher('markdown-frontmatter-body-v48');
    for (const byte of raw) streamed.update(Buffer.from([byte]));
    expect(streamed.digest(sha256(raw))).toBeNull();
  }
});

test('no-envelope old body and explicitly opaque source bytes retain exact full-byte identity', () => {
  const raw = Buffer.from('# Raw body\r\nDo not trim.  \r\n');
  expect(sourceRawContentProof(raw, 'markdown-frontmatter-body-v48', sha256(raw))).toEqual({ scheme: 'markdown-frontmatter-body-v48', sha256: sha256(raw) });
  expect(sourceRawContentProof(raw, 'opaque-file-body-v1', sha256(raw))).toEqual({ scheme: 'opaque-file-body-v1', sha256: sha256(raw) });
});
