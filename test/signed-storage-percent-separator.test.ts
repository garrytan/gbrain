import { describe, expect, test } from 'bun:test';
import { replaceSignedStorageLinks, replaceSignedStorageLinksStream } from '../src/core/signed-storage-links.ts';

async function* chunks(...parts: string[]) {
  for (const part of parts) yield part;
}

describe('signed-storage-links encoded separator preservation (#11158)', () => {
  test('redacts encoded credential value without consuming following %26 or %3F separator', () => {
    expect(replaceSignedStorageLinks('object%3FX-Amz-Signature%3Ddemo%26versionId%3Dolder'))
      .toBe('object%3FX-Amz-Signature%3DREDACTED%26versionId%3Dolder');
    expect(replaceSignedStorageLinks('object%3FX-Amz-Signature%3Ddemo%2Fpart%26versionId%3Dolder'))
      .toBe('object%3FX-Amz-Signature%3DREDACTED%26versionId%3Dolder');
    expect(replaceSignedStorageLinks('object%3FX-Amz-Signature%3Ddemo%3fnext%3Dkeep'))
      .toBe('object%3FX-Amz-Signature%3DREDACTED%3fnext%3Dkeep');
    expect(replaceSignedStorageLinks('object%3FX-Amz-Signature%3Dfirst%26X-Amz-Security-Token%3Dsecond%26versionId%3Dolder'))
      .toBe('object%3FX-Amz-Signature%3DREDACTED%26X-Amz-Security-Token%3DREDACTED%26versionId%3Dolder');
    // Unencoded '=' still consumes percent-encoded sequences inside its raw value up to raw '&'.
    expect(replaceSignedStorageLinks('o?X-Amz-Signature=ab%26cd%3Fef&versionId=older'))
      .toBe('o?X-Amz-Signature=REDACTED&versionId=older');
  });

  test('streaming preserves %26 and %3F separators split across chunk boundaries', async () => {
    const pad = 'a'.repeat(300_000);
    for (const sep of ['%26', '%3F', '%3f']) {
      const full = `o%3FX-Amz-Signature%3D${pad}${sep}versionId%3Dolder`;
      const sepAt = full.lastIndexOf(sep);
      for (const cut of [1, 2, 3]) {
        const i = sepAt + cut;
        const two: string[] = [];
        for await (const s of replaceSignedStorageLinksStream(chunks(full.slice(0, i), full.slice(i)))) two.push(s);
        expect(two.join('')).toBe(`o%3FX-Amz-Signature%3DREDACTED${sep}versionId%3Dolder`);

        const j = sepAt - 5;
        const three: string[] = [];
        for await (const s of replaceSignedStorageLinksStream(chunks(full.slice(0, j), full.slice(j, i), full.slice(i)))) three.push(s);
        expect(three.join('')).toBe(`o%3FX-Amz-Signature%3DREDACTED${sep}versionId%3Dolder`);
      }
      // 1-byte chunks across the separator boundary.
      const single: string[] = [];
      for await (const s of replaceSignedStorageLinksStream(chunks(
        full.slice(0, sepAt + 1),
        full.slice(sepAt + 1, sepAt + 2),
        full.slice(sepAt + 2, sepAt + 3),
        full.slice(sepAt + 3),
      ))) single.push(s);
      expect(single.join('')).toBe(`o%3FX-Amz-Signature%3DREDACTED${sep}versionId%3Dolder`);
    }
  });

  test('streaming keeps encoded %2F inside credential value and still redacts a following encoded credential', async () => {
    const pad = 'a'.repeat(300_000);
    const full = `o%3FX-Amz-Signature%3D${pad}%2Ftail%26X-Amz-Security-Token%3Dsecret%26versionId%3Dolder`;
    const slashAt = full.indexOf('%2F');
    const out: string[] = [];
    for await (const s of replaceSignedStorageLinksStream(chunks(full.slice(0, slashAt + 2), full.slice(slashAt + 2)))) out.push(s);
    expect(out.join('')).toBe('o%3FX-Amz-Signature%3DREDACTED%26X-Amz-Security-Token%3DREDACTED%26versionId%3Dolder');
  });

  test('redacts HTML-escaped then percent-encoded credentials (%26amp%3B) in whole-string and streaming modes', async () => {
    for (const sep of ['%26amp%3B', '%26amp%3b', '%26%2338%3B', '%26%23038%3B', '%26%230038%3B', '%26%23x26%3B', '%26%23x026%3B', '%26#038%3B']) {
      const text = `o%3FX-Amz-Signature%3Dfirst${sep}X-Amz-Security-Token%3DsecretToken${sep}versionId%3Dolder`;
      const want = `o%3FX-Amz-Signature%3DREDACTED${sep}X-Amz-Security-Token%3DREDACTED${sep}versionId%3Dolder`;
      expect(replaceSignedStorageLinks(text)).toBe(want);

      const pad = 'a'.repeat(300_000);
      const streamed = `o%3FX-Amz-Signature%3D${pad}${sep}X-Amz-Security-Token%3DsecretToken${sep}versionId%3Dolder`;
      const sepAt = streamed.indexOf(sep);
      const out: string[] = [];
      for await (const s of replaceSignedStorageLinksStream(chunks(streamed.slice(0, sepAt + 2), streamed.slice(sepAt + 2)))) out.push(s);
      expect(out.join('')).toBe(want);
    }
  });
});
