/**
 * Caller conversion guard for Track 2 repair members.
 *
 * The SQL-byte oracle lives in part7-repair33-master-sql.test.ts. This test
 * keeps the real callers on their typed boundary and pins the caller-owned
 * shaping that is intentionally not part of the SQL leaf. `FIXTURE_*_JSON`
 * values are typed-payload byte pins. Each recorder case also freezes its
 * public result or documented best-effort error as an exact JSON/text output;
 * the two proof types deliberately remain distinct.
 */
import { expect, test } from 'bun:test';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { resolve } from 'node:path';
import { writeImpactLogRow } from '../src/core/onboard/impact-capture.ts';
import { restoreSource } from '../src/core/destructive-guard.ts';
import { attemptStore } from '../src/core/fence-repair/attempts.ts';
import { applyAgentSessionWrite } from '../src/core/repair/agent-session-facts.ts';
import { accessRepair } from '../src/core/repair/access.ts';
import { recordReasonTombstones } from '../src/core/facts/purge-reasons.ts';
import { prepareCapturedFactsExpiry } from '../src/core/repair/captured-facts.ts';
import { ontologyFactsRepair } from '../src/core/repair/ontology-facts.ts';
import { timelineCommentsRepair } from '../src/core/repair/timeline-comments.ts';
import { factsRehomeRepair } from '../src/core/repair/facts-rehome.ts';
import { replayPurges } from '../src/core/belief/purge-mirror.ts';
import { PURGE_SWEEP_STORES } from '../src/core/persistence/page-purge.ts';
import type { BrainEngine } from '../src/core/engine.ts';

// test-reads-source-ok[structural]: the repair-33 master callers' argument vectors are pinned as source text; the pin fails if a caller stops reaching its typed member with the exact vector.
const source = (path: string) => readFileSync(resolve(import.meta.dir, '..', 'src', 'core', path), 'utf8');
const jsonSha256 = (value: unknown) => createHash('sha256').update(Buffer.from(JSON.stringify(value))).digest('hex');
const expectOutputBytes = (actual: unknown, expected: string, sha256: string) => {
  const bytes = JSON.stringify(actual);
  expect(bytes).toBe(expected);
  expect(createHash('sha256').update(Buffer.from(bytes)).digest('hex')).toBe(sha256);
};
// Frozen from the verified master caller's default object shape, independent from the recorder's object literal.
const FIXTURE_IMPACT_DEFAULT_JSON = '[{"remediation_id":"repair","metric_name":"stale_count","metric_before":3,"metric_after":null,"job_id":4,"source_id":null,"brain_id":null,"started_at":"2026-03-04T05:06:07.000Z","idempotency_key":null,"applied_by":null,"details":{}}]';
const FIXTURE_REPLAY_PAYLOAD_JSON = '[{"source_id":"default","content_hashes":["hash-a"],"slug":"notes/replayed","request":"00000000-0000-4000-8000-000000000009"}]';

test('every converted master caller reaches its typed member instead of retaining its converted raw write', () => {
  const expected: Array<[string, string]> = [
    ['belief/purge-mirror.ts', 'replayPagePurges({'],
    ['destructive-guard.ts', 'restoreArchivedSource(sourceId, federate)'],
    ['facts/purge-reasons.ts', 'writeReasonPurgeTombstones('],
    ['repair/captured-facts.ts', 'expireCapturedFacts({ sourceId, ids, context: EXPIRY_CONTEXT })'],
    ['onboard/impact-capture.ts', 'insertImpactLogRow({'],
    ['repair/agent-session-facts.ts', 'reattributeSessionFacts({'],
    ['repair/agent-session-facts.ts', 'retireSessionTakes({ sourceId, take_ids: write.take_ids })'],
    ['repair/facts-rehome.ts', 'rehomeEntityFacts({'],
    ['fence-repair/attempts.ts', 'replaceOpCheckpointAtVersion('],
    ['repair/ontology-facts.ts', 'restoreOntologyFact({'],
    ['repair/access.ts', 'deriveAccessReaders(item.cursor.id)'],
    ['repair/timeline-comments.ts', 'rewriteTimelineRow({'],
  ];
  for (const [path, call] of expected) expect(source(path)).toContain(call);

  expect(source('belief/purge-mirror.ts')).not.toContain('INSERT INTO page_purges(source_id,content_hash,slug,request_id) SELECT');
  expect(source('onboard/impact-capture.ts')).not.toContain('INSERT INTO migration_impact_log (');
  expect(source('repair/timeline-comments.ts')).not.toContain("UPDATE timeline_entries SET source=$2, summary=$3, detail=$4 WHERE id=$1");
});

test('impact caller preserves master default bytes before the typed call', async () => {
  const calls: unknown[] = [];
  const engine = {
    insertImpactLogRow: async (row: unknown) => { calls.push(row); },
  } as unknown as BrainEngine;
  const before = new Date('2026-03-04T05:06:07.000Z').toISOString;
  try {
    Date.prototype.toISOString = function () { return '2026-03-04T05:06:07.000Z'; };
    const output = await writeImpactLogRow(engine, { remediation_id: 'repair', job_id: 4 }, 'stale_count', 3, null);
    expect(output).toBeUndefined();
  } finally {
    Date.prototype.toISOString = before;
  }
  expect(calls).toEqual([{
    remediation_id: 'repair', metric_name: 'stale_count', metric_before: 3, metric_after: null,
    job_id: 4, source_id: null, brain_id: null, started_at: '2026-03-04T05:06:07.000Z',
    idempotency_key: null, applied_by: null, details: {},
  }]);
  expect(JSON.stringify(calls)).toBe(FIXTURE_IMPACT_DEFAULT_JSON);
  expect(jsonSha256(calls)).toBe('78097cdc0c45bb2baeb7e50aba31ff0db5269df9e84c0a2bfc185c0a5f13e55e');
});

test('impact caller retains its best-effort user-visible write error', async () => {
  const writes: string[] = [];
  const original = process.stderr.write;
  try {
    process.stderr.write = ((chunk: string) => { writes.push(String(chunk)); return true; }) as typeof process.stderr.write;
    await expect(writeImpactLogRow({ insertImpactLogRow: async () => { throw new Error('disk unavailable'); } } as unknown as BrainEngine,
      { remediation_id: 'repair' }, 'stale_count', 1, 0)).resolves.toBeUndefined();
  } finally {
    process.stderr.write = original;
  }
  expect(JSON.stringify(writes)).toBe('["[impact-capture] failed to write log row for repair: disk unavailable\\n"]');
});

test('agent-session caller sends reattribution before take retirement and preserves typed ids', async () => {
  const calls: string[] = [];
  const engine = {
    reattributeSessionFacts: async (row: unknown) => { calls.push(`facts:${JSON.stringify(row)}`); return [{ id: 7 }]; },
    retireSessionTakes: async (row: unknown) => { calls.push(`takes:${JSON.stringify(row)}`); return [{ id: 8 }]; },
  } as unknown as BrainEngine;
  const output = await applyAgentSessionWrite(engine, 'source', { facts: [{ id: 7, note: 'speaker' }], take_ids: [8] });
  expectOutputBytes(output, '{"reattributed":[7],"retired":[8]}', '8c0903611f447bbec9e4e1542d3c8e35252de74c04ad0af0c1c7f86f293596aa');
  expect(calls).toEqual([
    'facts:{"sourceId":"source","facts":[{"id":7,"note":"speaker"}],"separator":" — "}',
    'takes:{"sourceId":"source","take_ids":[8]}',
  ]);
});

test('restore-source caller computes federation before invoking its typed write', async () => {
  const calls: unknown[] = [];
  const engine = {
    readManagedModeRows: async () => [{ enabled: false }],
    getSourceStrictness: async () => ({ managed: false }),
    executeRaw: async () => [{ enabled: false }],
    readScopeSourceConfigs: async () => [],
    restoreArchivedSource: async (...args: unknown[]) => { calls.push(args); return true; },
  } as unknown as BrainEngine;
  const output = await restoreSource(engine, 'archive-source', true);
  expectOutputBytes(output, 'true', 'b5bea41b6c623f7c09f1bf24dcae58ebab3c0cdd90ad966bc43a45b44867e12b');
  expect(calls).toEqual([['archive-source', true]]);
});

test('fence-attempt caller inserts first state raw then delegates versioned replacement', async () => {
  const calls: Array<{ member: string; args: unknown[] }> = [];
  const engine = {
    executeRaw: async (sql: string, params: unknown[]) => {
      calls.push({ member: 'executeRaw', args: [sql, params] });
      return sql.startsWith('SELECT') ? [] : [{ '?column?': 1 }];
    },
    replaceOpCheckpointAtVersion: async (...args: unknown[]) => { calls.push({ member: 'replaceOpCheckpointAtVersion', args }); return true; },
  } as unknown as BrainEngine;
  let now = new Date('2026-03-04T05:06:07.000Z');
  const store = attemptStore(engine, { now: () => now });
  const candidate = { sourceId: 'default', incarnation: '00000000-0000-4000-8000-000000000001', key: 'candidate' };
  let record: unknown = null;
  engine.executeRaw = async <T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
    _opts?: { signal?: AbortSignal; timeoutMs?: number; deadlineAt?: number; jitOff?: boolean; prepare?: boolean },
  ): Promise<T[]> => {
    calls.push({ member: 'executeRaw', args: [sql, params] });
    if (sql.startsWith('SELECT')) return (record ? [{ completed_keys: [record] }] : []) as T[];
    record = JSON.parse(String(params?.[2]))[0];
    return [{ '?column?': 1 }] as T[];
  };
  const claimed = await store.claim(candidate, 'first');
  expect(claimed.ok).toBe(true);
  now = new Date('2026-03-04T05:17:00.000Z');
  const again = await store.claim(candidate, 'first');
  expect(again.ok).toBe(true);
  const transition = await store.transient({ fingerprint: 'fixed-fingerprint', record: {
    v: 1, source_id: 'default', incarnation: '00000000-0000-4000-8000-000000000001', candidate: 'candidate', memo: 'first',
    state: 'claimed', owner: 'fixed-owner', dispatches: 0, reservations: [], crashes: 0,
    at: '2026-03-04T05:06:07.000Z', lease_until: '2026-03-04T05:16:07.000Z',
  } }, 'retry');
  expectOutputBytes(transition, '{"ok":true,"claim":{"fingerprint":"fixed-fingerprint","record":{"v":2,"source_id":"default","incarnation":"00000000-0000-4000-8000-000000000001","candidate":"candidate","memo":"first","state":"transient","owner":"fixed-owner","dispatches":0,"reservations":[],"crashes":0,"at":"2026-03-04T05:17:00.000Z","lease_until":"2026-03-04T05:27:00.000Z","reason":"retry"}}}', '08e2584b7a61ce2506067f7668c08576229dd2b571d9f27fc94d1616cf89944f');
  const replacements = calls.filter(call => call.member === 'replaceOpCheckpointAtVersion');
  expect(replacements).toHaveLength(2);
  expect(JSON.stringify(replacements[1]!.args)).toBe('["fence-repair-attempt","fixed-fingerprint",[{"v":2,"source_id":"default","incarnation":"00000000-0000-4000-8000-000000000001","candidate":"candidate","memo":"first","state":"transient","owner":"fixed-owner","dispatches":0,"reservations":[],"crashes":0,"at":"2026-03-04T05:17:00.000Z","lease_until":"2026-03-04T05:27:00.000Z","reason":"retry"}],1]');
});

test('access repair apply invokes the typed derivation member with its planned page id', async () => {
  const calls: number[] = [];
  const engine = { deriveAccessReaders: async (id: number) => { calls.push(id); return [{ id }]; } } as unknown as BrainEngine;
  const output = await accessRepair.apply({ engine } as never, { cursor: { phase: 0, id: 42 } } as never);
  expectOutputBytes(output, 'true', 'b5bea41b6c623f7c09f1bf24dcae58ebab3c0cdd90ad966bc43a45b44867e12b');
  expect(calls).toEqual([42]);
});

test('reason-purge caller scans its prepared Git range then sends the typed tombstone rows', async () => {
  const root = mkdtempSync('/var/tmp/repair33-reasons-');
  try {
    const run = (...args: string[]) => Bun.spawnSync({ cmd: ['git', '-C', root, ...args], env: {
      ...process.env, GIT_AUTHOR_DATE: '2026-03-04T05:06:07+00:00', GIT_COMMITTER_DATE: '2026-03-04T05:06:07+00:00',
    } });
    for (const args of [['init'], ['config', 'user.email', 'test@example.invalid'], ['config', 'user.name', 'Test'], ['add', '.'], ['commit', '-m', 'initial']]) {
      if (run(...args).exitCode !== 0) throw new Error(`git ${args.join(' ')} failed`);
      if (args[0] === 'config') continue;
      if (args[0] === 'init') writeFileSync(join(root, 'note.md'), 'body\n');
    }
    const head = new TextDecoder().decode(run('rev-parse', 'HEAD').stdout).trim();
    writeFileSync(join(root, 'note.md'), 'body\nnext\n');
    run('add', '.');
    run('commit', '-m', 'reason\n\nGbrain-Reason: repair claim');
    const calls: unknown[] = [];
    const engine = { writeReasonPurgeTombstones: async (...args: unknown[]) => { calls.push(args); return 1; } } as unknown as BrainEngine;
    const output = await recordReasonTombstones(engine, { sourceId: 'default', claim: 'repair claim', rawId: 'raw', plan: { sourceRoot: root, head, hits: [], commits: 1, limited: false } });
    expectOutputBytes(output, '1', '6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b');
    expect(calls).toEqual([['default', [{ commit_sha: expect.any(String), path: 'repair claim' }]]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('captured-facts prepared caller applies exactly its typed expiry payload', async () => {
  const calls: unknown[] = [];
  const engine = {
    readPageSnapshot: async () => null,
    executeRaw: async (sql: string) => sql.includes('source_writer_authorities') ? [] : [],
    readLocalWriterRow: async () => ({ lane: 'cli', revoked_at: null, grant_ceiling: { scopes: ['write'], sourceIds: ['default'], operations: null, slugPrefixes: null } }),
  } as unknown as BrainEngine;
  const prepared = await prepareCapturedFactsExpiry(engine, {
    intent: { fact_ids: [4, 9] }, source_id: 'default', slug: 'notes/captured', authority: {
      version: 1, principal: { kind: 'local_cli', id: 'test' }, remote: false, sourceId: 'default', sourceIncarnation: 'incarnation',
      scopes: ['write'], operations: null, slugPrefixes: null, heldFor: null,
    },
  } as never);
  const tx = {
    executeRaw: async () => [],
    expireCapturedFacts: async (row: unknown) => { calls.push(row); return [{ id: 4 }, { id: 9 }]; },
  } as unknown as BrainEngine;
  const output = await prepared.apply(tx);
  expectOutputBytes(output, '{"status":"completed","expired":[4,9]}', 'c2bafd0134ce0490e1a7a96dd6760460006c7b9a34661df35351db3f81d5bcd0');
  expect(calls).toEqual([{ sourceId: 'default', ids: [4, 9], context: 'expired: captured-facts repair' }]);
});

test('ontology repair apply carries its fenced snapshot into the typed restore member', async () => {
  const calls: unknown[] = [];
  const engine = {
    executeRaw: async () => [{ enabled: false }],
    readLocalWriterRow: async () => null,
    readTransactionSettings: async (names: string[]) => names.map(() => ''),
    applyTransactionSettings: async () => {},
    transaction: async (fn: (tx: BrainEngine) => Promise<unknown>) => fn(engine as unknown as BrainEngine),
    restoreOntologyFact: async (row: unknown) => { calls.push(row); return [{ id: 7, expired: false }]; },
  } as unknown as BrainEngine;
  const result = await ontologyFactsRepair.apply({ engine } as never, {
    fact: { id: 7, source_id: 'default', entity_slug: 'people/one', row_num: 3, page: 'notes/fence', expired_at: '2026-01-02T03:04:05.000000Z' },
    hash: 'preview', last: false,
  } as never);
  expectOutputBytes(result, '{"applied":true,"outcome":"restored"}', '3c194dc5d305e036af11c1b45cc26094ccbe21e64d02d2b0aa35b2c5e03de187');
  expect(calls).toEqual([{ id: 7, sourceId: 'default', rowNum: 3, page: 'notes/fence', expiredAt: '2026-01-02T03:04:05.000000Z' }]);
});

test('timeline repair apply locks its scoped page then rewrites the exact typed row', async () => {
  const calls: unknown[] = [];
  const engine = {
    readPageSnapshot: async () => ({ revision: 1, page: { id: 5, compiled_truth: 'body', timeline: '' }, tags: [] }),
    executeRaw: async (sql: string) => sql.includes('persistence_brain') ? [{ enabled: false }] : [],
    listTimelineMarkupRows: async () => [{ id: 9, page_id: 5, source_id: 'default', slug: 'notes/timeline', date: '2026-01-01', source: 'source<!-- comment -->', summary: 'summary', detail: '' }],
    listStoredTimelineRowsOrdered: async () => [],
    readLocalWriterRow: async () => null,
    readTransactionSettings: async (names: string[]) => names.map(() => ''),
    applyTransactionSettings: async () => {},
    transaction: async (fn: (tx: BrainEngine) => Promise<unknown>) => fn(engine as unknown as BrainEngine),
    lockPageKeys: async (keys: unknown) => { calls.push({ lock: keys }); },
    rewriteTimelineRow: async (row: unknown) => { calls.push(row); },
  } as unknown as BrainEngine;
  const output = await timelineCommentsRepair.apply({ engine } as never, { source_id: 'default', slug: 'notes/timeline' } as never);
  expectOutputBytes(output, 'true', 'b5bea41b6c623f7c09f1bf24dcae58ebab3c0cdd90ad966bc43a45b44867e12b');
  expect(calls).toEqual([{ lock: [{ sourceId: 'default', slug: 'notes/timeline' }] }, { id: 9, source: 'source', summary: 'summary', detail: '' }]);
});

test('facts-rehome repair rechecks the candidate then invokes its typed move', async () => {
  const calls: unknown[] = [];
  const reads: unknown[] = [];
  const engine = {
    executeRaw: async (sql: string) => {
      if (sql.includes('persistence_brain')) return [{ enabled: false }];
      return [];
    },
    readLocalWriterRow: async () => null,
    readTransactionSettings: async (names: string[]) => names.map(() => ''),
    applyTransactionSettings: async () => {},
    transaction: async (fn: (tx: BrainEngine) => Promise<unknown>) => fn(engine as unknown as BrainEngine),
    readEntityRehomeState: async () => ({ from_live: false, to_live: true, ids: [4, 9] }),
    // The duplicate drop's loser read, now its typed member; no loser means none of the three rekey writes runs.
    listRekeyLosers: async (sourceId: string, move: unknown) => { reads.push({ listRekeyLosers: [sourceId, move] }); return []; },
    rehomeEntityFacts: async (row: unknown) => { calls.push(row); return 2; },
  } as unknown as BrainEngine;
  const result = await factsRehomeRepair.apply({ engine } as never, {
    entity: { source_id: 'default', slug: 'old/entity', target: 'new/entity', ids: [4, 9] }, hash: 'preview', last: false,
  } as never);
  expectOutputBytes(result, '{"applied":true,"outcome":"rehomed","detail":{"from":"old/entity","to":"new/entity","facts":2}}', '7e1483e746562398711d300c657bf9e2776766b8c9ea072d63f052dd5fbb004d');
  expect(calls).toEqual([{ sourceId: 'default', from: 'old/entity', to: 'new/entity' }]);
  expect(reads).toEqual([{ listRekeyLosers: ['default', { where: 'f.entity_slug = $2 AND f.row_num IS NULL', entity: '$3::text', sms: 'f.source_markdown_slug', params: ['old/entity', 'new/entity'] }] }]);
});

test('purge replay caller preserves the recorded request and hash in its typed replay write', async () => {
  const calls: unknown[] = [];
  const reads: unknown[] = [];
  const read = <T>(name: string, value: T) => async (...args: unknown[]) => { reads.push({ [name]: args }); return value; };
  // Each answer the master statements gave, now from its typed member: an archive with none of the sweep stores, no
  // change-reason column and no persistence, derivation or belief-ledger table; one source; no tombstone; no restored page.
  const engine = {
    transaction: async (fn: (tx: BrainEngine) => Promise<unknown>) => fn(engine as unknown as BrainEngine),
    executeRaw: async () => [],
    readPurgeReplaySchema: read('readPurgeReplaySchema', { stores: [], changeReason: false, persistenceBrain: false, derivationInputs: false, beliefEvents: false }),
    listAllSources: read('listAllSources', [{ id: 'default' }]),
    readSourceIncarnation: read('readSourceIncarnation', { config: {}, incarnation: '00000000-0000-4000-8000-000000000001' }),
    hasPurgeTombstoneForRequest: read('hasPurgeTombstoneForRequest', false),
    setWriteSources: read('setWriteSources', undefined),
    readReplayedPage: read('readReplayedPage', null),
    replayPagePurges: async (row: unknown) => { calls.push(row); },
  } as unknown as BrainEngine;
  const request = '00000000-0000-4000-8000-000000000009';
  const result = await replayPurges(engine, { archivedAt: '2026-01-01T00:00:00.000Z', apply: true, lines: [
    { kind: 'intent', request, request_id: request, source_id: 'default', source_incarnation: '00000000-0000-4000-8000-000000000001', scope: 'page', recorded_at: '2026-01-02T00:00:00.000Z', purge_epoch: 1, slug: 'notes/replayed', content_hashes: ['hash-a'], facts: [], takes: [], lifetimes: [] },
    { kind: 'committed', request, recorded_at: '2026-01-02T00:00:00.000Z' },
  ] });
  expectOutputBytes(result, `{"state":"partial","replays":[{"request":"${request}","request_id":"${request}","scope":"page","outcome":"partial"}],"ledger":"absent"}`, 'f5b685a30bf33cf4dca9c63785fe3f6384173ab88561c66920803305b92bcc71');
  expect(calls).toEqual([{ source_id: 'default', content_hashes: ['hash-a'], slug: 'notes/replayed', request }]);
  expect(JSON.stringify(calls)).toBe(FIXTURE_REPLAY_PAYLOAD_JSON);
  expect(jsonSha256(calls)).toBe('9d6dfaf93a51337a113befccb05299f61b2c51fe4583dfe661184bb1e4b39c8d');
  expect(reads.map(r => Object.keys(r as object)[0])).toEqual(['readPurgeReplaySchema', 'listAllSources', 'readSourceIncarnation',
    'hasPurgeTombstoneForRequest', 'setWriteSources', 'readReplayedPage']);
  expect(reads[0]).toEqual({ readPurgeReplaySchema: [PURGE_SWEEP_STORES] });
  expect(reads[2]).toEqual({ readSourceIncarnation: ['default'] });
  expect(reads[3]).toEqual({ hasPurgeTombstoneForRequest: [request] });
  expect(reads[4]).toEqual({ setWriteSources: [['default']] });
  expect((reads[5] as { readReplayedPage: unknown[] }).readReplayedPage[1]).toBe(false);
});
