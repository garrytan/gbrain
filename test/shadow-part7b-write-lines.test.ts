/**
 * The shadow swap report counts a write the same way after it moved from a raw statement to a typed engine member.
 *
 * Protects: for each member the part-7b move took off a raw statement (the statement text is the one master sent through
 * `executeRaw`), the write sampler sends the same lines and the follow producer publishes the same relation items as the raw
 * statement did, so no write moves between report lines and a member that writes nothing stays unsampled.
 * Regression it catches: a moved member left in UNMAPPED_WRITE_MEMBERS (its writes land on `unmapped:<member>` and publish an
 * `invalid` item, where the raw statement was counted under its table), or a member that only takes a row lock counted as a write.
 * Existing coverage: test/shadow-write-family.test.ts drives the sampler for raw statements and for the members a real run
 * sampled; test/shadow-follow-producer.test.ts pins the exact unmapped set. Neither compared a moved member to its raw statement.
 * No production seam: both sides run through the real wrapShadowEngine on a fake engine that records what it was sent.
 * The follow reason (`raw_sql` for a raw statement, `relation_level` for a mapped member) only names why the relation was
 * invalidated; the compared item is its kind and relation.
 */
import { describe, expect, test } from 'bun:test';
import { pendingSink } from './helpers/follow-producer.ts';
import { newMirrorCounters } from '../src/shadow/mirror.ts';
import type { InvalidationBatch } from '../src/shadow/invalidations.ts';
import { wrapShadowEngine } from '../src/shadow/wrapper.ts';
import { createWriteSampler } from '../src/shadow/write-capture.ts';
import { UNMAPPED_WRITE_MEMBERS, memberKind } from '../src/shadow/write-map.ts';

type Line = { t: string; op: string; outcome: string; family: string };

const UPSERT_ATTEMPT = `INSERT INTO fact_relink_attempts (source_id, fact_id, outcome, reason, tier, model, target_slug, run_id, attempted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
     ON CONFLICT (source_id, fact_id) DO UPDATE SET outcome = EXCLUDED.outcome, reason = EXCLUDED.reason, tier = EXCLUDED.tier,
       model = EXCLUDED.model, target_slug = EXCLUDED.target_slug, run_id = EXCLUDED.run_id, attempted_at = EXCLUDED.attempted_at`;

interface Moved { member: string; /** The statement master sent through executeRaw, and where. */ raw: string; at: string; /** The family the report names for it, and the follow relations. */ family: string | null; relations: string[] }

const MOVED: Moved[] = [
  { member: 'writeRepairCursor', at: 'src/core/repair/core.ts:315', family: 'op_checkpoints', relations: ['op_checkpoints'],
    raw: `INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES('repair',$1,$2::text::jsonb)
    ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys,updated_at=now()` },
  { member: 'deleteRepairCursor', at: 'src/core/repair/core.ts:312', family: 'op_checkpoints', relations: ['op_checkpoints'],
    raw: "DELETE FROM op_checkpoints WHERE op='repair' AND fingerprint=$1" },
  // Master's lock took a share lock on three config rows and wrote nothing: the writer check never sampled it.
  { member: 'lockFactEmbeddingConfig', at: 'src/core/embed-facts.ts:193', family: null, relations: [],
    raw: "SELECT key FROM config WHERE key IN ('embedding_model','embedding_dimensions','embedding_disabled') ORDER BY key FOR SHARE" },
  { member: 'upsertFactRelinkAttempt', at: 'src/core/facts/relink.ts:350 (and relink-publish.ts:280, conversation-memo.ts:75, conversation-relink.ts:179, :225)', family: 'fact_relink_attempts', relations: ['fact_relink_attempts'], raw: UPSERT_ATTEMPT },
  { member: 'deleteFactRelinkMemos', at: 'src/core/facts/conversation-memo.ts:72', family: 'fact_relink_attempts', relations: ['fact_relink_attempts'],
    raw: 'DELETE FROM fact_relink_attempts WHERE source_id = $1 AND tier = $2 AND target_slug = $3' },
  // Master called src/core/engine-sql/fence-holds.ts deleteOrphanedFenceHoldRow (line 86) with the transaction's executeRaw.
  { member: 'deleteOrphanedFenceHoldRow', at: 'src/core/engine-sql/fence-holds.ts:86 via src/core/generations/repair.ts:369', family: 'derived_generations', relations: ['derived_generations'],
    raw: `DELETE FROM derived_generations g
      WHERE g.id = $1 AND g.source_id = $2 AND g.kind = $3
        AND g.owner_key = $4 AND g.hold_id = $5
        AND g.state = 'held' RETURNING g.id` },
];

/** Runs `call` on a wrapped fake engine with the write sampler and the follow producer on; returns every sampler line and every follow item. */
async function observe(call: (engine: Record<string, (...a: unknown[]) => Promise<unknown>>) => Promise<unknown>): Promise<{ lines: Line[]; items: Array<{ kind: string; relation?: string; reason?: string }> }> {
  const lines: Line[] = []; const batches: InvalidationBatch[] = [];
  const noop = async (): Promise<unknown[]> => [];
  const engine: Record<string, unknown> = { kind: 'postgres', connectedDatabaseUrl: 'postgresql://shadow@127.0.0.1:1/brain_a', registerBeforeDisconnect: () => () => {}, executeRaw: noop };
  for (const { member } of MOVED) engine[member] = noop;
  const writes = createWriteSampler({ rate: 1, active: () => true, send: (line: string) => { lines.push(JSON.parse(line)); return true; } });
  const follow = pendingSink((batch) => { batches.push(batch); });
  const wrapped = wrapShadowEngine(engine as never, { counters: newMirrorCounters(), offer: () => {}, active: () => true } as never, { sampleRate: 0, writes, follow: { sink: follow } }) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  await call(wrapped);
  await follow.settled();
  return { lines, items: batches.flatMap((b) => b.items as Array<{ kind: string; relation?: string; reason?: string }>) };
}

const shape = (items: Array<{ kind: string; relation?: string; reason?: string }>): Array<{ kind: string; relation?: string }> => items.map((i) => ({ kind: i.kind, relation: i.relation }));

describe('a write that moved from a raw statement to a typed member is counted on the line master counted it on', () => {
  test.each(MOVED.map((m) => [m.member, m] as const))('%s: the sampler lines and the follow items equal the raw statement\'s', async (_name, m) => {
    const raw = await observe((e) => e.executeRaw!(m.raw, []));
    const typed = await observe((e) => e[m.member]!());
    const sent = (lines: Line[]): Array<Omit<Line, 'op'>> => lines.map(({ op: _op, ...rest }) => rest); // the op names the call, executeRaw or the member; the report counts the family
    expect(sent(typed.lines)).toEqual(sent(raw.lines));
    expect(shape(typed.items)).toEqual(shape(raw.items));
  });

  test.each(MOVED.map((m) => [m.member, m] as const))('%s is reported under its table and publishes its relation, not an unmapped write', async (_name, m) => {
    const typed = await observe((e) => e[m.member]!());
    expect(typed.lines).toEqual(m.family === null ? [] : [{ t: 'write', op: m.member, outcome: 'capability_missing', family: m.family }]);
    expect(shape(typed.items)).toEqual(m.relations.map((relation) => ({ kind: 'relation', relation })));
    expect(UNMAPPED_WRITE_MEMBERS.has(m.member)).toBe(false);
    expect(memberKind(m.member)).toBe(m.family === null ? 'read_name' : 'mapped');
  });
});
