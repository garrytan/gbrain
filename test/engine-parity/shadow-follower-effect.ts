/**
 * What the shadow follower (src/shadow/follower.ts) does with a list of published batches, for parity cases that check a
 * typed member keeps the follower's behaviour of the raw SQL it replaced: the lines it sends the child (watermarks
 * without their times), the relations it marks dirty, the writes it records lost and its page/link write count, open
 * and after close, once per seed plan (the relations the store follows).
 */
import { ShadowFollower } from '../../src/shadow/follower.ts';
import { nextSeq, type Invalidation } from '../../src/shadow/invalidations.ts';

export async function followerEffect(batches: Array<{ items: Invalidation[] }>, plans: Record<string, readonly string[]>): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [name, relations] of Object.entries(plans)) {
    const sent: unknown[] = [], dirty: string[] = [], lost: string[] = [];
    const make = () => new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never,
      send: (line: string) => { const { committed_at: _at, ...rest } = JSON.parse(line); sent.push(rest); return true; },
      rpc: async () => ({ relations: relations.map(relation => ({ relation, key: ['id'] })), carried: [], not_copied: [], gap_columns: [] }) as never,
      onDirty: (relation: string) => dirty.push(relation), onLost: (reason: string) => lost.push(reason) });
    const open = make();
    for (const b of batches) open.publish({ seq: nextSeq(), committed_at: 0, items: b.items });
    await open.settle();
    const openEffect = { sent: [...sent], dirty: [...dirty], lost: [...lost], pageLinkWrites: open.pageLinkWrites };
    sent.length = 0; dirty.length = 0; lost.length = 0;
    // Closed after its plan is read (a first batch on a relation no write here names), so a write after close is lost only when the plan follows it.
    const closed = make();
    closed.publish({ seq: nextSeq(), committed_at: 0, items: [{ kind: 'relation', relation: 'pages', reason: 'raw_sql' }] });
    await closed.settle();
    closed.close();
    lost.length = 0;
    for (const b of batches) closed.publish({ seq: nextSeq(), committed_at: 0, items: b.items });
    out[name] = { open: openEffect, lostAfterClose: [...lost] };
  }
  return out;
}
