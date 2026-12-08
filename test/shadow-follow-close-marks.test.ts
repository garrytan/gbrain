/**
 * When a batch invalidates the whole owner-only marks table, the follower closes the marks in the copy (`closeMarks`): it sends
 * one closure mark, and the store hides every row a mark could protect until a pass reads every mark.
 *
 * Authoring gate (docs/TESTING.md): (1) protects "a copy that cannot tell which rows the primary's marks protect hides them all,
 * including rows stored later" and "the close never pulls the lag percentile down". (2) Fails when the close sends one hidden
 * mark per stored row (rows stored after it stay open, and the cost grows with the store), sends them without the held flag
 * after a separate hold call, skips the close because the held comment is lost while an owner-only source exists, samples lag
 * for its synthetic row, or reads the marks table before it checks that the primary protects anything (a primary with no
 * marks table then fails the whole batch). (3) The e2e marks-lock test proves the store hides the rows; this file pins what
 * the follower sends. (4) No production seam: a PGLite primary, a recording rpc and send. PGLite only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { ShadowFollower } from '../src/shadow/follower.ts';
import { openReadSource } from '../src/shadow/read-pool.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

const PLAN = {
  relations: [
    { relation: 'owner_only_marks', key: ['row_table', 'row_id'] },
    { relation: 'pages', key: ['id'] },
    { relation: 'facts', key: ['id'] },
  ],
  carried: [], not_copied: [], gap_columns: [],
};
const sortOf = (id: number): string => (BigInt(id) ^ (1n << 63n)).toString(16).padStart(16, '0');

let primary: PGLiteEngine;
beforeAll(async () => { primary = new PGLiteEngine(); await primary.connect({}); await primary.initSchema(); });
afterAll(async () => { await primary.disconnect(); });
beforeEach(async () => {
  await resetPgliteState(primary);
  await primary.executeRaw(`DELETE FROM sources WHERE id = 'vault'`);
  await primary.executeRaw(`COMMENT ON TABLE owner_only_marks IS NULL`);
});

/** A follower over the PGLite primary whose child stores three pages and two facts; every rpc and line is recorded. */
function rig() {
  const calls: string[] = [];
  const sent: Array<Record<string, unknown>> = [];
  const reads = openReadSource(primary, { pauseMs: 0 });
  const rpc = async (method: string, args: Record<string, unknown>) => {
    calls.push(method);
    if (method === 'seedPlan') return PLAN;
    if (method === 'relationEntries') return args.relation === 'pages' ? [1, 2, 3].map((id) => ({ sort: sortOf(id), digest: '00' })) : args.relation === 'facts' ? [4, 5].map((id) => ({ sort: sortOf(id), digest: '00' })) : [];
    if (method === 'holdOwnerOnly') return true;
    return {};
  };
  const f = new ShadowFollower({ reads, rpc: rpc as never, send: (line) => { sent.push(JSON.parse(line)); return true; } });
  const close = async () => { f.publish({ seq: 1, committed_at: 1_000, items: [{ kind: 'relation', relation: 'owner_only_marks', reason: 'relation_level' }] }); await f.settle(); };
  const applies = () => sent.filter((l) => l.t === 'apply');
  return { calls, sent, close, applies, end: () => reads.close() };
}

describe('closing the owner-only marks table', () => {
  test('a held primary gets one closure mark carrying the held flag and no lag sample, whatever the store holds', async () => {
    await primary.executeRaw(`SELECT gbrain_owner_only_hold()`);
    const r = rig();
    try {
      await r.close();
      const applies = r.applies();
      expect(applies.map((a) => ({ relation: a.relation, keys: (a.keys as Array<{ key: unknown }>).map((k) => k.key), held: a.held, sample: a.sample })))
        .toEqual([{ relation: 'owner_only_marks', keys: [{ row_table: '*', row_id: 'shadow_closure' }], held: true, sample: false }]);
      // No separate hold call and no walk of the stored rows: the child holds before it stores the mark.
      expect(r.calls.filter((m) => m === 'holdOwnerOnly' || m === 'relationEntries')).toEqual([]);
    } finally { await r.end(); }
  });

  test('a primary whose held comment is lost but which holds an owner-only source still closes the marks', async () => {
    await primary.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('vault', 'vault', '{"owner_only": true}'::jsonb)`);
    await primary.executeRaw(`COMMENT ON TABLE owner_only_marks IS NULL`);
    const r = rig();
    try {
      await r.close();
      expect(r.applies().map((a) => (a.keys as Array<{ key: unknown }>).map((k) => k.key))).toEqual([[{ row_table: '*', row_id: 'shadow_closure' }]]);
      expect(r.applies()[0]!.held).toBeUndefined();
    } finally { await r.end(); }
  });

  test('a primary that never held owner-only data and has no owner-only source closes nothing', async () => {
    const r = rig();
    try {
      await r.close();
      expect(r.applies()).toEqual([]);
      expect(r.sent.filter((l) => String(l.reason ?? '').startsWith('read_failed'))).toEqual([]);
    } finally { await r.end(); }
  });

  test('a primary without a marks table protects nothing by marks, so the close reads nothing and the batch does not fail', async () => {
    await primary.executeRaw(`ALTER TABLE owner_only_marks RENAME TO owner_only_marks_gone`);
    const r = rig();
    try {
      await r.close();
      expect({ applies: r.applies(), failed: r.sent.filter((l) => String(l.reason ?? '').startsWith('read_failed')) }).toEqual({ applies: [], failed: [] });
    } finally {
      await r.end();
      await primary.executeRaw(`ALTER TABLE owner_only_marks_gone RENAME TO owner_only_marks`);
    }
  });
});
