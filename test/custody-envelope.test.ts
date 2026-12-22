import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  authKeyOf, countRecipients, EnvelopeError, isIdentity, isRecipient, machineKeyIdOf, newIdentity, openEnvelope, openRaw, recipientOf,
  recoveryCheck, recoveryIdOf, sameHex, sealEnvelope, sealRaw,
} from '../src/core/custody/envelope.ts';

let machine: string, recovery: string, stranger: string, machinePub: string, recoveryPub: string, authKey: Buffer;
beforeAll(async () => {
  [machine, recovery, stranger] = await Promise.all([newIdentity(), newIdentity(), newIdentity()]);
  [machinePub, recoveryPub] = await Promise.all([recipientOf(machine), recipientOf(recovery)]);
  authKey = authKeyOf(recovery);
});

const failure = async (run: Promise<unknown>): Promise<string> => {
  try { await run; } catch (error) { return error instanceof EnvelopeError ? error.reason : `unexpected: ${String(error)}`; }
  return 'opened';
};

describe('custody envelope', () => {
  test('a credential file opens with either key and gives the exact bytes', async () => {
    for (const body of [Buffer.alloc(0), Buffer.from('\n'), Buffer.from([0, 255, 10, 13, 0]), randomBytes(200_000)]) {
      const sealed = await sealEnvelope('credential', body, authKey, [machinePub, recoveryPub]);
      expect(countRecipients(sealed)).toBe(2);
      for (const identity of [machine, recovery]) expect((await openEnvelope('credential', sealed, authKey, identity)).equals(body)).toBe(true);
      expect(await failure(openEnvelope('credential', sealed, authKey, stranger))).toBe('wrong_key');
      if (body.length > 1000) expect(sealed.includes(body.subarray(0, 32))).toBe(false);
    }
  });

  test('a file with the wrong number of recipients is refused before it is opened', async () => {
    const plain = Buffer.from('x');
    for (const recipients of [[machinePub], [machinePub, recoveryPub, await recipientOf(stranger)]]) {
      expect(await failure(openEnvelope('credential', await sealRaw(plain, recipients), authKey, machine))).toBe('damaged');
    }
    expect(await failure(sealEnvelope('credential', plain, authKey, [machinePub]))).toBe('damaged');
    expect(await failure(sealEnvelope('credential', plain, authKey, [machinePub, machinePub]))).toBe('damaged');
    expect(await failure(sealEnvelope('bundle', plain, authKey, [machinePub, recoveryPub]))).toBe('damaged');
    expect(await failure(sealRaw(plain, []))).toBe('damaged');
  });

  test('a changed, cut, extended or empty file is refused', async () => {
    const sealed = await sealEnvelope('bundle', randomBytes(70_000), authKey, [recoveryPub]);
    for (const at of [0, 30, 400, Math.floor(sealed.length / 2), sealed.length - 1]) {
      const bad = Buffer.from(sealed); bad[at]! ^= 1;
      expect(['damaged', 'wrong_key']).toContain(await failure(openEnvelope('bundle', bad, authKey, recovery)));
    }
    for (const bad of [sealed.subarray(0, -1), sealed.subarray(0, 100), Buffer.concat([sealed, Buffer.from('x')]), Buffer.alloc(0), Buffer.from('not age')]) {
      expect(['damaged', 'wrong_key']).toContain(await failure(openEnvelope('bundle', bad, authKey, recovery)));
    }
  });

  test('a well-formed file without the right tag is refused, and the same bytes with it open', async () => {
    const body = Buffer.from('{"version":1}');
    const good = await sealEnvelope('bundle', body, authKey, [recoveryPub]);
    const plain = await openRaw(good, recovery, 1);
    expect(await failure(openEnvelope('bundle', await sealRaw(plain, [recoveryPub]), authKey, recovery))).toBe('opened');
    const line = plain.toString('latin1');
    const forged = [
      line.replace(/ [0-9a-f]{64}\n/, ` ${'0'.repeat(64)}\n`),
      line.replace(/ [0-9a-f]{64}\n/, '\n'),
      line.replace('"version":1', '"version":2'),
      line.replace('bundle', 'credential'),
      line.replace('custody/2', 'custody/1'),
      body.toString(),
    ];
    for (const text of forged) expect(await failure(openEnvelope('bundle', await sealRaw(Buffer.from(text, 'latin1'), [recoveryPub]), authKey, recovery))).toBe('damaged');
    expect(await failure(openEnvelope('bundle', good, authKeyOf(stranger), recovery))).toBe('damaged');
  });

  test('one kind never passes for another', async () => {
    const draft = await sealEnvelope('draft', Buffer.from('a'), authKey, [recoveryPub]);
    expect(await failure(openEnvelope('bundle', draft, authKey, recovery))).toBe('damaged');
  });

  test('ids, checks and key shapes', async () => {
    expect(isIdentity(machine)).toBe(true);
    expect(isRecipient(machinePub)).toBe(true);
    expect(isIdentity(machinePub) || isRecipient(machine)).toBe(false);
    expect(recoveryIdOf(recoveryPub)).toMatch(/^rk_[0-9a-f]{16}$/);
    expect(machineKeyIdOf(machinePub)).toMatch(/^mk_[0-9a-f]{16}$/);
    expect(sameHex(recoveryCheck(authKey, recoveryPub), recoveryCheck(authKey, recoveryPub))).toBe(true);
    expect(sameHex(recoveryCheck(authKey, recoveryPub), recoveryCheck(authKey, machinePub))).toBe(false);
    expect(sameHex('', '')).toBe(false);
  });
});

const stockAge = process.env.GBRAIN_TEST_AGE_BIN;
describe.skipIf(!stockAge)('stock age 1.3 or later', () => {
  const dir = mkdtempSync(join(tmpdir(), 'custody-age-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, bytes: string | Uint8Array) => { const path = join(dir, name); writeFileSync(path, bytes, { mode: 0o600 }); return path; };

  test('opens our files with only the recovery key', async () => {
    const body = randomBytes(150_000);
    const sealed = file('ours.age', await sealEnvelope('credential', body, authKey, [machinePub, recoveryPub]));
    const out = Bun.spawnSync([stockAge!, '-d', '-i', file('key', `${recovery}\n`), sealed]);
    expect(out.exitCode).toBe(0);
    expect(Buffer.from(out.stdout).subarray(0, 28).toString()).toBe('gbrain-custody/2 credential ');
    expect(Buffer.from(out.stdout).subarray(-body.length).equals(body)).toBe(true);
  });

  test('makes files that we open', async () => {
    const body = randomBytes(150_000);
    const out = join(dir, 'theirs.age');
    expect(Bun.spawnSync([stockAge!, '-r', recoveryPub, '-o', out, file('plain', body)]).exitCode).toBe(0);
    expect((await openRaw(readFileSync(out), recovery, 1)).equals(body)).toBe(true);
  });
});
