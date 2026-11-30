/**
 * The serve's and the persistence consumer's own bookkeeping members are in the shadow write map (src/shadow/write-map.ts),
 * so the follower publishes the tables they write instead of `invalid`.
 *
 * Each was a raw statement the follower judged by its table. As a typed member outside the map it published `invalid`:
 * a serve's consumer shutdown after the follower closed counted as a lost write (no seal, the coverage watermark went
 * invalid: test/e2e/shadow-serve-short-sessions.test.ts), and a receipt true-up during a link read-back marked the
 * sample moved (test/e2e/shadow-write-compare.test.ts). This pins each entry's tables to the statements its engine-sql
 * function sends, and checks the seed copies none of them but the true-up's config row, so an entry cannot hide a write the store follows.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deleteConsumerRow, expireStaleWriteClaims, renewConsumerRow, stampWorktreeHeartbeats } from '../src/core/engine-sql/persistence-claims.ts';
import { trueUpReservations } from '../src/core/engine-sql/persistence-housekeeping.ts';
import { claimNotifierLease, releaseNotifierLease } from '../src/core/engine-sql/notifier.ts';
import { ageOutSessionState, capSessionStatePerClient } from '../src/core/engine-sql/session-state.ts';
import { sqlWrites } from '../src/shadow/sql-writes.ts';
import { memberKind, UNMAPPED_WRITE_MEMBERS, WRITE_MAP } from '../src/shadow/write-map.ts';

/** Runs `call` on an executor that records every statement and answers no rows. */
async function statementsOf(call: (exec: any) => Promise<unknown>): Promise<string[]> {
  const sent: string[] = [];
  const exec = { executeRaw: async (sql: string) => { sent.push(sql); return []; } };
  await call(exec);
  return sent;
}

const HOST = '00000000-0000-0000-0000-000000000001';
const MEMBERS: Record<string, (exec: any) => Promise<unknown>> = {
  renewConsumerRow: (e) => renewConsumerRow(e, { hostId: HOST, pid: 1, nonce: 'n', pidNs: null, kind: 'serve', mode: 'full', restartRequired: false,
    rootBarrierAgeMs: null, pool: null, hostJsonPath: null, persistenceHome: null, mintedUnder: null, version: 'v', purgeMs: 1, bootId: null, processStart: null } as any),
  deleteConsumerRow: (e) => deleteConsumerRow(e, { hostId: HOST, pid: 1, nonce: 'n' }),
  stampWorktreeHeartbeats: (e) => stampWorktreeHeartbeats(e, HOST),
  claimNotifierLease: (e) => claimNotifierLease(e, { hostId: HOST, ownerId: 'o', kind: 'serve', pid: 1, leaseMs: 1000 }),
  releaseNotifierLease: (e) => releaseNotifierLease(e, HOST, 'o'),
  ageOutSessionState: (e) => ageOutSessionState(e, 30),
  capSessionStatePerClient: (e) => capSessionStatePerClient(e, 10),
  expireStaleWriteClaims: (e) => expireStaleWriteClaims(e, { hostId: HOST, charge: false, deadOwners: [] } as any),
  trueUpReservations: (e) => trueUpReservations(e, [{ id: HOST, old: 1, kept: 0, effects: 0 } as any]),
};

/** The one copied table an entry may name: the true-up's clamp counter in config, which the follower re-reads as it did for the raw statement. */
const COPIED: Record<string, string[]> = { trueUpReservations: ['config'] };
// test-reads-source-ok[structural]: the seed's not-copied table list lives only in Rust; the entries must name tables it leaves out.
const NOT_COPIED = readFileSync(join(import.meta.dir, '..', 'rust', 'crates', 'gbrain-store', 'src', 'seed', 'not_copied.rs'), 'utf8');

describe('process bookkeeping members in the shadow write map', () => {
  for (const [name, call] of Object.entries(MEMBERS)) {
    test(`${name} is mapped to exactly the tables its statements write, none copied by the seed but the named ones`, async () => {
      expect(memberKind(name)).toBe('mapped');
      expect(UNMAPPED_WRITE_MEMBERS.has(name)).toBe(false);
      const sent = await statementsOf(call);
      expect(sent.length).toBeGreaterThan(0);
      const written = new Set<string>();
      for (const sql of sent) {
        for (const w of sqlWrites(sql)) {
          expect(w.kind).toBe('relation');
          if (w.kind === 'relation') written.add(w.relation);
        }
      }
      const tables = [...WRITE_MAP[name]!.tables].sort();
      expect(tables).toEqual([...written].sort());
      expect(WRITE_MAP[name]!.plan).toBeUndefined(); // relation level: the follower names the table, nothing to pre-read
      for (const table of tables) {
        expect(['pages', 'links']).not.toContain(table);
        if ((COPIED[name] ?? []).includes(table)) expect(NOT_COPIED).not.toContain(`"${table}"`);
        else expect(NOT_COPIED).toContain(`"${table}"`);
      }
    });
  }
});
