/**
 * The proof read of a sync pass (sync-pass.ts `readAttestations`) skips the pages whose class can't depend on it and leaves a
 * request's `intent` packed unless its operation carries an answer there. These tests hold both to the answers of the
 * statement and the classification they replaced.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { classifySyncPath, proofMatters, type SyncPathState } from '../src/core/persistence/sync-classify.ts';
import { readRevisionAttestations } from '../src/core/persistence/sync-pass.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

/** Every mix of the given values. */
function* mixes<T extends Record<string, readonly unknown[]>>(axes: T): Generator<{ [K in keyof T]: T[K][number] }> {
  const keys = Object.keys(axes);
  const at = keys.map(() => 0);
  for (;;) {
    yield Object.fromEntries(keys.map((key, i) => [key, axes[key]![at[i]!]])) as { [K in keyof T]: T[K][number] };
    let i = 0;
    while (i < keys.length && ++at[i]! === axes[keys[i]!]!.length) at[i++] = 0;
    if (i === keys.length) return;
  }
}

const PROOFS: Array<Pick<SyncPathState, 'attested' | 'published'>> = [
  { attested: null, published: false }, { attested: { hash: null, arm1: true }, published: false },
  { attested: { hash: 'sha-B', arm1: false }, published: false }, { attested: { hash: 'sha-B', arm1: false }, published: true },
  { attested: { hash: 'sha-B', arm1: true }, published: true },
];
const HOLD = { atLevel: true, rescreenDue: false, retried: false };

test('a page the pass asks no proof for gets the same class with every proof', () => {
  let skipped = 0, decided = 0;
  for (const mix of mixes({
    strict: [false, true], mode: ['committed', 'working'], level: [null, 'B'], present: [false, true], dirty: [null, 'clean', 'modified'],
    page: [{ live: true, revision: 'R1', originMatches: true }, { live: true, revision: 'R2', originMatches: false }, { live: false, revision: 'R1', originMatches: true }, { live: false, revision: 'R2', originMatches: true, syncDeleted: true }],
    record: [null, { blobOids: ['B'], revision: 'R1', parserSame: true }, { blobOids: ['A'], revision: null, parserSame: false }],
    hold: [null, HOLD, { ...HOLD, atLevel: false }, { ...HOLD, retried: true, deletionSide: true }],
    marker: [null, { kind: 'deleted', blobOids: ['B'] }], spelling: [false, true, 'legacy'], dbOnly: [false, true, 'unknown'],
    originEvidence: [undefined, 'committed', 'never_committed', 'unknown'], keepDb: [false, true], episodeUnsatisfied: [false, true],
  } as const)) {
    const { strict, ...rest } = mix;
    if (rest.mode === 'working' && (strict || rest.present !== (rest.level !== null))) continue;
    if (rest.mode === 'committed' && rest.level !== null && !rest.present) continue;
    const base = { ...rest, tree: rest.level, diskOid: null, levelSha256: rest.level && 'sha-B', baseline: null, openWork: false } as Omit<SyncPathState, 'attested' | 'published'>;
    const asked = proofMatters({ live: rest.page.live, level: rest.level, dbOnly: () => rest.dbOnly, present: () => !strict && rest.present });
    const classes = new Set(PROOFS.map(proof => JSON.stringify(classifySyncPath({ ...base, ...proof }, { strict }))));
    if (classes.size > 1) decided++;
    if (asked) continue;
    skipped++;
    if (classes.size > 1) throw new Error(`the proof decides a page the pass skips: ${JSON.stringify(mix)}`);
  }
  expect(skipped).toBeGreaterThan(10_000);
  expect(decided).toBeGreaterThan(1_000);
});

const SYNC_KINDS = ['managed_sync_import', 'managed_sync_delete'];
/** The statement `readRevisionAttestations` ran before. */
const BEFORE = `SELECT x.page_id,
        (r.intent->>'kind' = ANY($3::text[]) AND r.source_incarnation::text=$2 AND (r.page_id IS NULL OR r.page_id=x.page_id OR (r.intent->'renameFrom'->>'pageId')::int=x.page_id)) AS arm1,
        COALESCE((SELECT e.data->>'expected_hash' FROM persistence_effects e WHERE e.request_id=r.id AND e.kind='git' AND e.revision=x.revision
          AND e.data->>'expected_hash' IS NOT NULL AND (e.data->>'relative_path'=x.source_path OR right(e.data->>'relative_path', length(x.source_path)+1)='/'||x.source_path) LIMIT 1),
          CASE WHEN r.intent->>'kind'='managed_file_import' AND r.intent->>'sourcePath'=x.source_path AND r.intent->>'inputHash'=r.intent->>'targetHash' THEN r.intent->>'targetHash' END) AS attested_hash
      FROM unnest($4::int[], $5::uuid[], $6::uuid[], $7::text[]) AS x(page_id, request_id, revision, source_path)
      JOIN persistence_requests r ON r.id=x.request_id AND r.state='committed' AND r.source_id=$1`;

for (const backend of testBackends()) describe(`the proof statement (${backend})`, () => {
  let engine: BrainEngine, close: () => Promise<void>;
  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
  }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);

  test('answers as before for every request a write can leave', async () => {
    const [source] = await engine.executeRaw<{ id: string; incarnation: string }>("SELECT id, incarnation::text AS incarnation FROM sources WHERE id='default'");
    const other = randomUUID(), path = 'notes/a.md';
    const requests: unknown[] = [], effects: unknown[] = [], asked: Array<{ pageId: number; requestId: string | null; revision: string; sourcePath: string | null }> = [];
    const intents: Array<[string, unknown]> = [
      ['submit_job', { kind: 'managed_sync_import', sourcePath: path }], ['submit_job', { kind: 'managed_sync_delete', sourcePath: path }],
      ['submit_job', { kind: 'managed_sync_import', renameFrom: { pageId: 0 } }], ['submit_job', { kind: 'managed_sync_checkpoint' }], ['submit_job', { kind: 'connector_v2_import' }], ['submit_job', null],
      ['put_page', { kind: 'managed_file_import', sourcePath: path, inputHash: 'h1', targetHash: 'h1' }], ['put_page', { kind: 'managed_file_import', sourcePath: path, inputHash: 'h1', targetHash: 'h2' }],
      ['put_page', { kind: 'managed_file_import', sourcePath: 'notes/b.md', inputHash: 'h1', targetHash: 'h1' }], ['put_page', { slug: 'a', content: 'text' }], ['put_page', null],
      ['delete_page', { slug: 'a' }], ['delete_page', null], ['restore_page', { slug: 'a' }], ['capture', { content: 'text' }],
    ];
    let page = 1;
    for (const [operation, intent] of intents) {
      for (const mix of mixes({ state: ['committed', 'failed'], own: [true, false], incarnation: [source!.incarnation, other], sourceId: ['default', 'elsewhere'],
        effect: ['none', 'same', 'nested', 'other_path', 'other_revision', 'no_hash', 'other_kind'], sourcePath: [path, null] } as const)) {
        const pageId = page++, id = randomUUID(), revision = randomUUID();
        const renamed = intent && typeof intent === 'object' && 'renameFrom' in intent;
        requests.push({ id, operation, state: mix.state, source_id: mix.sourceId, source_incarnation: mix.incarnation,
          page_id: mix.own ? (pageId % 2 ? pageId : null) : 900_000 + pageId, intent: renamed ? { ...intent, renameFrom: { pageId } } : intent });
        if (mix.effect !== 'none') effects.push({ request_id: id, kind: mix.effect === 'other_kind' ? 'webhook' : 'git', revision: mix.effect === 'other_revision' ? other : revision,
          data: { relative_path: mix.effect === 'nested' ? `brain/${path}` : mix.effect === 'other_path' ? 'notes/c.md' : path, ...(mix.effect === 'no_hash' ? {} : { expected_hash: `e${pageId}` }) } });
        asked.push({ pageId, requestId: id, revision, sourcePath: mix.sourcePath });
      }
    }
    asked.push({ pageId: page++, requestId: null, revision: other, sourcePath: path }, { pageId: page++, requestId: randomUUID(), revision: other, sourcePath: path });
    await engine.executeRaw(`INSERT INTO persistence_requests (id,principal_kind,principal_id,request_id,operation,source_id,source_incarnation,page_id,slug,digest,intent,authority,state,intent_bytes,terminal_reservation,compacted)
      SELECT (e->>'id')::uuid,'application','test',(e->>'id')::uuid,e->>'operation',e->>'source_id',(e->>'source_incarnation')::uuid,(e->>'page_id')::int,'a','d',NULLIF(e->'intent','null'::jsonb),'{}'::jsonb,e->>'state',0,0,e->'intent'='null'::jsonb
      FROM jsonb_array_elements($1::text::jsonb) e`, [JSON.stringify(requests)]);
    await engine.executeRaw(`INSERT INTO persistence_effects (request_id,kind,revision,data) SELECT (e->>'request_id')::uuid,e->>'kind',(e->>'revision')::uuid,e->'data' FROM jsonb_array_elements($1::text::jsonb) e`, [JSON.stringify(effects)]);

    const answer = (rows: Array<{ page_id: number; arm1: boolean | null; attested_hash: string | null }>) =>
      new Map(rows.map(row => [Number(row.page_id), `${row.arm1 === true} ${row.attested_hash}`]));
    const before = answer(await engine.executeRaw(BEFORE, [source!.id, source!.incarnation, SYNC_KINDS, asked.map(row => row.pageId), asked.map(row => row.requestId), asked.map(row => row.revision), asked.map(row => row.sourcePath)]));
    const after = answer(await readRevisionAttestations(engine, source!.id, source!.incarnation, asked));
    expect(after.size).toBe(before.size);
    const differing = asked.filter(row => before.get(row.pageId) !== after.get(row.pageId)).map(row => ({ ...row, before: before.get(row.pageId), after: after.get(row.pageId), request: requests[row.pageId - 1] }));
    expect(differing).toEqual([]);
    const kinds = [...before.values()].reduce<Record<string, number>>((n, value) => { const key = value.replace(/e\d+$/, 'effect'); n[key] = (n[key] ?? 0) + 1; return n; }, {});
    expect(Object.keys(kinds).sort()).toEqual(['false effect', 'false h1', 'false null', 'true effect', 'true null']);
  });
});
