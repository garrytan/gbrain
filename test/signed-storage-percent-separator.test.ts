import { expect, test } from 'bun:test';
import { replaceSignedStorageLinks, replaceSignedStorageLinksStream } from '../src/core/signed-storage-links.ts';

test('redacts a credential value without consuming a following encoded parameter', () => {
  expect(replaceSignedStorageLinks('object%3FX-Amz-Signature%3Ddemo%26versionId%3Dolder'))
    .toBe('object%3FX-Amz-Signature%3DREDACTED%26versionId%3Dolder');
  expect(replaceSignedStorageLinks('object%3FX-Amz-Signature%3Ddemo%2Fpart%26versionId%3Dolder'))
    .toBe('object%3FX-Amz-Signature%3DREDACTED%26versionId%3Dolder');
  expect(replaceSignedStorageLinks('o?X-Amz-Signature=ab%26cd%3Fef&versionId=older'))
    .toBe('o?X-Amz-Signature=REDACTED&versionId=older');
});

async function* chunks(...parts: string[]) { for (const p of parts) yield p; }

test('a streamed encoded separator split across chunks is preserved', async () => {
  const pad = 'a'.repeat(300000);
  for (const cut of [1, 2, 3]) {
    const full = `o%3FX-Amz-Signature%3D${pad}%26versionId%3Dolder`;
    const i = full.indexOf('%26') + cut;
    const out: string[] = [];
    for await (const s of replaceSignedStorageLinksStream(chunks(full.slice(0, i), full.slice(i)))) out.push(s);
    expect(out.join('')).toBe('o%3FX-Amz-Signature%3DREDACTED%26versionId%3Dolder');
    const j = full.indexOf('%26') - 5;
    const mid: string[] = [];
    for await (const s of replaceSignedStorageLinksStream(chunks(full.slice(0, j), full.slice(j, i), full.slice(i)))) mid.push(s);
    expect(mid.join('')).toBe('o%3FX-Amz-Signature%3DREDACTED%26versionId%3Dolder');
  }
});
