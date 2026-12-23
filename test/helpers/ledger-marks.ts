import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';

export const LEDGERS = { fact_withdrawals: 'source_id, visibility, subject, fact_hash', fact_purges: 'source_id, visibility, subject, fact_hash', take_purges: 'source_id, subject, claim_hash' } as const;

/** Puts the withdrawal and purge ledgers and the guards that read them back to how a brain at `version`, before migration v361, has them. Empties the ledgers. */
export async function rewindLedgerMarks(engine: BrainEngine, version: number): Promise<void> {
  await engine.executeRaw('DROP TRIGGER IF EXISTS fact_withdrawals_mark_unmarked ON fact_withdrawals');
  await engine.executeRaw('DROP FUNCTION IF EXISTS gbrain_mark_unmarked_withdrawal()');
  for (const [table, key] of Object.entries(LEDGERS)) {
    await engine.executeRaw(`DELETE FROM ${table}`);
    await engine.executeRaw(`ALTER TABLE ${table} DROP COLUMN IF EXISTS marks CASCADE`);
    await engine.executeRaw(`ALTER TABLE ${table} ADD CONSTRAINT ${table}_pkey PRIMARY KEY (${key})`);
  }
  // The four guards as they were: the same bodies without the signs.
  for (const { name, body } of await engine.executeRaw<{ name: string; body: string }>(`SELECT p.proname AS name, pg_get_functiondef(p.oid) AS body FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND strpos(p.prosrc, 'gbrain_fact_marks(') > 0`)) {
    const older = body.replace(/\((\w+)\.marks = '\*' OR \1\.marks = gbrain_fact_marks\([\w.]+\)\)/g, 'true');
    expect([name, older.includes('marks')]).toEqual([name, false]);
    await engine.executeRaw(older);
  }
  await engine.executeRaw('DROP FUNCTION gbrain_fact_marks(text)');
  await engine.setConfig('version', String(version));
}
