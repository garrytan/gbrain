/**
 * What the shadow follower (src/shadow/follower.ts) does with a list of published batches, for parity cases that check a
 * typed member keeps the follower's behaviour of the raw SQL it replaced: the lines it sends the child (watermarks
 * without their times), the relations it marks dirty, the writes it records lost and its page/link write count, open
 * and after close, once per seed plan (the relations the store follows).
 */
import { ShadowFollower } from '../../src/shadow/follower.ts';
import { nextSeq, type Invalidation } from '../../src/shadow/invalidations.ts';
import type { BrainEngine } from '../../src/core/engine.ts';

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

/**
 * Runs `fn` on `engine` wrapped by the real shadow wrapper (write sampling off, the follower's producer on), and returns what
 * it answered, the items of every batch it published, and their follower effect on `plans`.
 */
export async function followedCall<T>(engine: BrainEngine, plans: Record<string, readonly string[]>, fn: (e: BrainEngine) => Promise<T>):
  Promise<{ value: T; items: Invalidation[][]; effect: Record<string, unknown> }> {
  // Loaded on call, as the parity files that load the wrapper do, so importing followerEffect alone loads no wrapper.
  const { wrapShadowEngine } = await import('../../src/shadow/wrapper.ts');
  const { newMirrorCounters } = await import('../../src/shadow/mirror.ts');
  const batches: Array<{ items: Invalidation[] }> = [];
  const shadowed = wrapShadowEngine(engine, { counters: newMirrorCounters(), offer: () => {}, active: () => true } as never,
    { sampleRate: 0, follow: { sink: { publish: (b: { items: Invalidation[] }) => { batches.push(b); } } } } as never) as BrainEngine;
  const value = await fn(shadowed);
  await new Promise<void>((resolve) => setImmediate(resolve));
  return { value, items: batches.map((b) => b.items), effect: await followerEffect(batches, plans) };
}

/** The seed plans a renewal is followed under: the journal's requests followed with the pages, and the pages only. */
export const RENEWAL_PLANS: Record<string, readonly string[]> = { journalFollowed: ['persistence_requests', 'pages'], pagesOnly: ['pages'] };

/**
 * The persistence consumer's two claim renewals (consumer.ts: the preparation heartbeat, with its phase, and the publication
 * stamp, with a longer lease and the publishing phase), each sent once as the 02e7acf5c5 consumer sent it (journal.ts
 * `renewWriteClaim` over the engine's `executeRawDirect`) and once through the typed member, both through the shadow
 * wrapper. `claim` is a request held under `claim.token`. Per call site: what each answered, its items and its follower effect.
 */
export async function renewalFollowerComparison(engine: BrainEngine, claim: { id: string; token: string }): Promise<Array<{
  site: string; raw: Awaited<ReturnType<typeof followedCall<boolean>>>; typed: Awaited<ReturnType<typeof followedCall<boolean>>> }>> {
  const { renewWriteClaim: legacyRenew } = await import('../../src/core/persistence/journal.ts');
  const { claimPhaseStamp, enterClaimPhase, startClaimPhase } = await import('../../src/core/persistence/claim-phase.ts');
  const { publicationLeaseMs } = await import('../../src/core/persistence/publication-deadline.ts');
  const preparing = startClaimPhase();
  const publishing = startClaimPhase();
  enterClaimPhase(publishing, 'publishing');
  const sites = [
    { site: 'heartbeat', leaseMs: 30_000, phase: claimPhaseStamp(preparing, claim.token) },
    { site: 'publication stamp', leaseMs: publicationLeaseMs(60_000), phase: claimPhaseStamp(publishing, claim.token) },
  ];
  const out = [];
  for (const { site, leaseMs, phase } of sites) {
    const raw = await followedCall(engine, RENEWAL_PLANS, (e) => legacyRenew({ executeRaw: e.executeRawDirect.bind(e) }, claim.id, claim.token, leaseMs, undefined, phase));
    const typed = await followedCall(engine, RENEWAL_PLANS, (e) => e.renewWriteClaim({ id: claim.id, token: claim.token, leaseMs, phaseJson: phase }));
    out.push({ site, raw, typed });
  }
  return out;
}

/** What `renewalFollowerComparison` must show: equal answers and follower effects, items that differ only in their reason, and the typed items exactly. */
export function expectRenewalFollowerEqual(results: Awaited<ReturnType<typeof renewalFollowerComparison>>, expect: (v: unknown) => { toEqual(x: unknown): void; toBe(x: unknown): void }): void {
  expect(results.map((r) => r.site)).toEqual(['heartbeat', 'publication stamp']);
  for (const { site, raw, typed } of results) {
    expect({ site, raw: raw.value, typed: typed.value }).toEqual({ site, raw: true, typed: true });
    expect({ site, effect: typed.effect }).toEqual({ site, effect: raw.effect });
    expect({ site, items: typed.items }).toEqual({ site, items: [[{ kind: 'relation', relation: 'persistence_requests', reason: 'journal_bookkeeping' }]] });
    expect({ site, items: raw.items }).toEqual({ site, items: [[{ kind: 'relation', relation: 'persistence_requests', reason: 'raw_sql' }]] });
    // The reason names only how the producer described the write: the follower's effect (the lines it sends, its marks, losses and page/link count) never carries it.
    expect(/journal_bookkeeping|raw_sql/.test(JSON.stringify(typed.effect))).toBe(false);
  }
  const followed = results[0]!.typed.effect as Record<string, { open: { sent: unknown[]; dirty: string[]; pageLinkWrites: number }; lostAfterClose: string[] }>;
  expect(followed.journalFollowed!.open).toEqual({ sent: [{ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'persistence_requests' }], dirty: ['persistence_requests'], lost: [], pageLinkWrites: 0 });
  expect(followed.pagesOnly!.open).toEqual({ sent: [], dirty: [], lost: [], pageLinkWrites: 0 });
}
