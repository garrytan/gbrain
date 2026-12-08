/** A default en-US primary must remain eligible for swap after an ASCII purge, without changing locale. */
import postgres from '#postgres';
import { expect, test } from 'bun:test';
import { FACT_FINGERPRINT_FUNCTION_STATEMENTS } from '../../src/core/facts/withdrawal-schema.ts';
import { probeOnPrimary, probeRecord } from '../../src/shadow/fingerprints.ts';
import { probeSeedFingerprintContext } from '../../src/shadow/seed-fingerprint-context.ts';

const socket = process.env.GBRAIN_TEST_ENUS_SOCKET;
test.skipIf(!socket)('ordinary en-US with one ASCII purge tombstone passes swap fingerprint readiness', async () => {
  const sql = postgres('postgres://postgres@localhost:55439/enus', { host: socket, max: 1, prepare: false });
  try {
    await sql.unsafe('BEGIN');
    for (const statement of FACT_FINGERPRINT_FUNCTION_STATEMENTS) await sql.unsafe(statement);
    await sql.unsafe('CREATE TEMP TABLE facts (fact text); CREATE TEMP TABLE fact_purges (fact_hash text)');
    await sql.unsafe("INSERT INTO facts VALUES ('Plain ASCII claim')");
    const query = (q: string, p: unknown[] = []) => sql.unsafe(q, p as never) as never;
    const context = await probeSeedFingerprintContext(query, { table: true });
    expect(context).toBe('en-us-v1');
    await sql.unsafe("INSERT INTO fact_purges VALUES (gbrain_fact_fingerprint('Plain ASCII purged claim'))");
    const { sql: pairs, ...meta } = await probeOnPrimary({ executeRaw: query } as never);
    const result = probeRecord(pairs, pairs.map(([fingerprint, fingerprint_v1]) => ({ fingerprint, fingerprint_v1 })), meta, new Date());
    expect(result.mismatches).toBe(0);
    expect(result.facts_with_differing_code_points).toBe(0);
    expect(result.state).toBe('pass');
  } finally {
    await sql.unsafe('ROLLBACK').catch(() => undefined);
    await sql.end();
  }
});
