import { afterAll, expect, test } from 'bun:test';
import { createDecipheriv, createHash, hkdfSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lockKey, newVaultKey, openHere, parseSealedVault, sealVault } from '../src/core/creds/vault-seal.ts';
import { vaultVersionFor } from '../src/core/creds/vault.ts';

// Programs outside GBrain open credentials.json themselves, because starting a gbrain command takes too long for them.
// They know these field names, labels and byte orders from a written page and not from this code. A change here locks them
// out of every saved sign-in, so give the file a new version number and tell their owners before it lands.

const dir = mkdtempSync(join(tmpdir(), 'gbrain-vault-format-')), machineKey = join(dir, 'machine.key');
afterAll(() => rmSync(dir, { recursive: true, force: true }));
writeFileSync(machineKey, 'made-up-machine-key-for-the-example\n', { mode: 0o600 });

const FILE = {
  version: 4,
  key_id: 'vk_9dbecc575f93b24b',
  machine_key: { id: 'mk_0000000000000001', path: machineKey },
  locked_key: ['AQEBAQEBAQEBAQEBgMSdG9q+4jZy', 'l3NvpvKbRUad3akhCFrwmOzFTfLR', '38v5OWDpo8P1ochuUOa38imZ'].join(''), // in parts, because a secret scanner takes it for a real key
  body: 'AgICAgICAgICAgICUSy3YPqctaWMKuNUWNi6/uAiOZubr1QpuOzNlhFD+iIw449MtjcUmCcwpXBVUWmZjdTSQj8UkKq8DuffnpEv9AH7Nr09o/hELPJo12V4AySwpmkaUFg0s9Cdds1sHirG3Zat3sbnhMcV2NnOzvlEzHvoY6NDGlkLgotxr9xZcZJ/Fbfrdk8tzqOYwkR/n2/RD2Ne8OSaMZh9RMLKKyXexSEteQNeCKQn4/O49iRaQeYiJW+aHRXuEld/MLgRllB8PNCqjnYVkxX8kszZmbUvDhRXHvYv/s8sHRwqSZrRpjfU57dePeYgkx4FCFegXQSEuSDMfZroip/msxXOqBcwDZy4odwmlpUeoEoGo4EtrS8CWi5TIc7UEoSgY2gY9Iu98h/chgxCteHESIlj8X6SOfxyeLtjmpgylCGrWzmKnaNkuqkKVGEZR185IsdDVBBdUWZSD3jFNcDT6ilTI3z2P23yGmltYwkQcUWrTFz+URnGY2pGWk5R',
};

/** Written from the page alone, with nothing from the code under test. */
function openAsOthersDo(raw: string, keyText: string): string {
  const { key_id, machine_key, locked_key, body } = JSON.parse(raw);
  const unlock = (key: Uint8Array, sealed: string, about: string) => {
    const bytes = Buffer.from(sealed, 'base64'), open = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12), { authTagLength: 16 });
    open.setAAD(Buffer.from(about)).setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([open.update(bytes.subarray(28)), open.final()]);
  };
  const wrap = new Uint8Array(hkdfSync('sha256', Buffer.from(keyText.trim().toUpperCase()), Buffer.alloc(0), 'gbrain-saved-keys/machine', 32));
  const key = unlock(wrap, locked_key, `gbrain-saved-keys/key\n${key_id}\n${machine_key.id}`);
  expect(key_id).toBe(`vk_${createHash('sha256').update('gbrain-saved-keys/id\n').update(key).digest('hex').slice(0, 16)}`);
  return unlock(key, body, `gbrain-saved-keys/body\n${key_id}`).toString('utf8');
}

test('an encrypted credentials.json from before still opens', () => {
  const body = JSON.parse(openHere(parseSealedVault(JSON.stringify(FILE))!)!.text);
  expect(body).toEqual({ version: 1, clients: [], credentials: { 'example:work': { id: 'example:work', provider: 'example', kind: 'api_key', client_ref: 'byo', secret: { token: 'made-up-token' }, meta: { account: 'work', connected_at: '2027-01-01T00:00:00.000Z' } } } });
  expect(vaultVersionFor(body)).toBe(1);
});

test('a program that knows only the written format opens what GBrain writes now', () => {
  const text = '{"version":1,"clients":[],"credentials":{}}\n';
  const written = sealVault(text, lockKey(newVaultKey(), { id: 'mk_0000000000000002', path: machineKey }));
  expect(Object.keys(JSON.parse(written))).toEqual(['version', 'key_id', 'machine_key', 'locked_key', 'body']);
  expect(JSON.parse(written)).toMatchObject({ version: 4, machine_key: { id: 'mk_0000000000000002', path: machineKey } });
  expect(openAsOthersDo(written, 'made-up-machine-key-for-the-example\n')).toBe(text);
});
