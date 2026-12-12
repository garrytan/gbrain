/**
 * Contract: `readStoredConfigValue` (the resumable-backfill cursor read in src/core/backfill-base.ts) returns the
 * stored `config` row's value, `null` without a row, and sees each later write and unset, on every engine arm. A typed
 * refusal fails the case: a Rust brain serves it, so a backfill resumes from its cursor instead of stopping.
 *
 * Text order: one key is read at a time; nothing is sorted, so PGLite, Postgres and Rust agree byte for byte.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

/** A typed refusal fails the case: every arm serves the read. */
async function served<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch (error) {
    if ((error as { code?: string }).code === 'engine_capability_missing') throw new Error(`expected the read to be served: ${(error as Error).message}`);
    throw error;
  }
}

parityTest('readStoredConfigValue returns the stored value, null without a row, and follows each write and unset',
  { methods: ['setConfig', 'unsetConfig', 'readStoredConfigValue'] }, async (engine) => {
    const key = 'backfill.parity_probe.last_id';
    const read = (k: string) => served(() => engine.readStoredConfigValue(k));
    const seen: Array<string | null> = [];
    seen.push(await read(key));
    await engine.setConfig(key, '41');
    seen.push(await read(key));
    await engine.setConfig(key, '42');
    seen.push(await read(key));
    // Neighbours do not leak: a key that only shares a prefix, a LIKE-looking key and another case are separate rows.
    await engine.setConfig('backfill.parity_probe.last_id2', 'other');
    seen.push(await read(key), await read('backfill.parity_probe.last_i_'), await read('BACKFILL.parity_probe.last_id'));
    // An empty value is a value, not a missing row; non-ASCII text is returned as written.
    await engine.setConfig('parity.empty', '');
    await engine.setConfig('parity.unicode', 'Naïve 日本語 ✓');
    seen.push(await read('parity.empty'), await read('parity.unicode'));
    await engine.unsetConfig(key);
    seen.push(await read(key));
    expect(seen).toEqual([null, '41', '42', '42', null, null, '', 'Naïve 日本語 ✓', null]);
    return seen;
  });
