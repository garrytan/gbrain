/**
 * loops-enqueue — how a Gmail sweep hands threads to the open-loop engine:
 * the per-thread deterministic detection hook and the post-sweep
 * `loops_extract` enqueue (peeled from google-source.ts).
 */
import type { GmailThreadData } from './types.ts';
import type { ThreadLoopVerdict } from './loop-detect.ts';
import { pendingLoopsExtractDepth, threadsToQueue, unreadThreads, type LoopsEnqueueReport } from './loop-catchup.ts';
import type { GoogleSyncDeps } from './sweep-shared.ts';
import type { GmailClient } from './google-clients.ts';
import { excludedLabelTokens, NO_EXCLUSION, resolveExcludedLabels, storeLoopsExclusion, type LoopsExclusionPolicy } from './loops-exclusion.ts';
import { loopsSpendGate } from './loops-spend.ts';

/**
 * #5445: resolves the source's loop exclusion labels once per sweep (one
 * `getLabels` call when anything is configured), stores the resolution for
 * the job handler and the hold publication, and names every unresolved
 * label on stderr. A failed label list resolves id tokens only, so names
 * stay unresolved and the sweep fails closed for new paid extraction.
 */
export async function resolveSweepExclusion(deps: Pick<GoogleSyncDeps, 'engine' | 'sourceId' | 'cfg' | 'opts' | 'log'>, gmail: Pick<GmailClient, 'getLabels'>): Promise<LoopsExclusionPolicy> {
  const tokens = await excludedLabelTokens(deps.engine, deps.cfg);
  if (tokens.length === 0) return NO_EXCLUSION;
  let catalog: Array<{ id: string; name: string }> | null = null;
  try {
    catalog = await gmail.getLabels(deps.opts.signal ? { signal: deps.opts.signal } : {});
  } catch (e) {
    deps.log(`[google] loop exclusion: could not read the account's labels (${e instanceof Error ? e.message : String(e)}); label names stay unresolved this sweep`);
  }
  const policy = resolveExcludedLabels(tokens, catalog);
  if (policy.unresolved.length > 0) {
    const names = policy.unresolved.map((t) => JSON.stringify(t)).join(', ');
    deps.log(`[google] loop exclusion: ${catalog === null ? `${names} could not be checked against the labels of ${deps.cfg.account} (the label list failed, see above)`
      : `${names} ${policy.unresolved.length === 1 ? 'is not a label' : 'are not labels'} of ${deps.cfg.account}`}; ` +
      'no new loop extraction runs for this source until the names resolve (excluded_label_unresolved)');
  }
  try {
    await storeLoopsExclusion(deps.engine, deps.sourceId, policy);
  } catch (e) {
    deps.log(`[google] loop exclusion: could not store the resolution (${e instanceof Error ? e.message : String(e)})`);
  }
  return policy;
}

/** #13281: threads of earlier sweeps that no model has read are candidates again. */
export async function addUnreadThreads(deps: GoogleSyncDeps): Promise<void> {
  try {
    const seen = new Set(deps.extractCandidates.map((c) => c.slug));
    const due = (await unreadThreads(deps.engine, deps.sourceId)).filter((t) => t.state === 'idle' && !seen.has(t.slug) && (deps.opts.full || t.dueMs === 0));
    if (due.length === 0) return;
    deps.log(`[google] loops_extract: ${due.length} thread(s) of earlier syncs were not read for promises yet and are candidates again`);
    deps.extractCandidates.push(...due.map(({ slug, threadId, newestMs }) => ({ slug, threadId, newestMs })));
  } catch (e) {
    deps.log(`[google] loops_extract: could not look for unread threads (${e instanceof Error ? e.message : String(e)}); the next sync looks again`);
  }
}

/**
 * Enqueue loops_extract jobs for every eligible candidate in this sweep, in
 * both persistence modes (#5867: `--no-extract` gates only the inline
 * link/timeline extract). Every skip logs its reason.
 */
export async function enqueueLoopsExtraction(deps: GoogleSyncDeps): Promise<LoopsEnqueueReport> {
  const report: LoopsEnqueueReport = { enqueued: 0, deferred: 0, skipped_reason: null };
  // #5445: an unresolved exclusion never reaches the queue; the report names
  // the real reason rather than the empty candidate list it produced.
  if (deps.exclusion.unresolved.length > 0) {
    deps.log('[google] loops_extract: exclusion labels unresolved — nothing enqueued this sweep (excluded_label_unresolved)');
    return { ...report, skipped_reason: 'excluded_label_unresolved' };
  }
  if (deps.extractCandidates.length === 0) {
    deps.log('[google] loops_extract: no eligible thread in this sweep; nothing to enqueue');
    return { ...report, skipped_reason: 'no_candidates' };
  }
  try {
    const { isLoopsExtractionEnabled, LOOPS_EXTRACT_JOB, LOOPS_EXTRACT_ENQUEUE_CEILING } = await import('./loops-extract.ts');
    if (!(await isLoopsExtractionEnabled(deps.engine))) {
      deps.log(`[google] loops_extract: extraction disabled (loops.extraction_enabled) — skipped enqueue of ${deps.extractCandidates.length} eligible thread(s)`);
      return { ...report, skipped_reason: 'extraction_disabled' };
    }
    // No chat provider (keyless install, outage) → enqueue NOTHING. A job the
    // handler cannot run would fail-and-die and burn its revision-keyed
    // idempotency slot for nothing; the eligible threads stay recorded as
    // unread, and the next sweep with a provider queues them (#13281). One line per sweep names the reason — never silent.
    const { isAvailable } = await import('../ai/gateway.ts');
    if (!isAvailable('chat')) {
      deps.log(
        `[google] loops_extract: chat provider unavailable (no configured chat model / API key) — ` +
          `skipped enqueue of ${deps.extractCandidates.length} eligible thread(s); the next sync ` +
          `queues them once a provider is configured`,
      );
      return { ...report, skipped_reason: 'chat_unavailable' };
    }
    // P4.6b: the day's spend authorization; a day already at its cap queues nothing.
    const spend = await loopsSpendGate(deps.engine);
    if (!spend.ok) {
      deps.log(`[google] loops_extract: ${spend.message} — skipped enqueue of ${deps.extractCandidates.length} eligible thread(s) (${spend.reason})`);
      return { ...report, skipped_reason: spend.reason };
    }
    const { MinionQueue } = await import('../minions/queue.ts');
    const queue = new MinionQueue(deps.engine);
    // EVERY eligible candidate is enqueued (up to a generous safety ceiling).
    // The queue is the backlog; the worker's concurrency is the rate limit.
    //
    // This used to keep only the newest LOOPS_EXTRACT_MAX_PER_SWEEP and log
    // the rest as "deferring … (they re-candidate on next touch)". That was
    // silent data loss, not deferral: a thread only re-candidates when the
    // thread CHANGES, so a dropped thread that nobody writes to again was
    // never extracted at all. `maxWaiting` was a second, subtler leak — the
    // queue evaluates it AFTER the idempotency-key lookup, so a brand-new key
    // could be coalesced onto some unrelated thread's waiting job and return
    // a row its own payload was never registered against.
    //
    // Newest first only orders the enqueue, so the freshest threads reach the
    // worker first. The ceiling (10x the old cap) is a spend backstop for
    // pathological sweeps — and it is a WAITING-DEPTH budget, not just a
    // per-sweep count: with a stalled worker, repeated pathological sweeps
    // would otherwise stack another ceiling's worth of waiting jobs each.
    // Jobs already waiting shrink this sweep's budget; overflow is a
    // DEFERRAL (a deferred thread stays recorded as unread, and a later sweep
    // queues it), logged loudly either way.
    //
    // The depth is PER SOURCE (payload `sourceId`, the key this enqueue
    // writes): a brain-wide count let one Google account's stalled backlog
    // pin every other source's budget at 0 forever.
    // One candidate per page revision: a thread re-landed in one sweep is queued once.
    const candidates = [...new Map(deps.extractCandidates.map((c) => [`${c.slug}:${c.newestMs}`, c])).values()];
    const ordered = (await threadsToQueue(deps.engine, deps.sourceId, candidates, deps.opts.full === true)).sort((a, b) => b.newestMs - a.newestMs);
    if (ordered.length < candidates.length) deps.log(`[google] loops_extract: ${candidates.length - ordered.length} thread(s) were read before, are queued already or wait for their next try`);
    // Depth = every PENDING row, not just 'waiting': during a provider outage
    // each claimed job fails and parks as 'delayed' (retry backoff), and rows
    // in flight are 'active'. Counting 'waiting' alone read ~0 mid-outage and
    // let every sweep stack another ceiling's worth of jobs on the backlog.
    // Fail-open: a missing table / transient error must never block enqueue.
    const waitingDepth = await pendingLoopsExtractDepth(deps.engine, deps.sourceId);
    const budget = Math.max(0, LOOPS_EXTRACT_ENQUEUE_CEILING - waitingDepth);
    const picked = ordered.slice(0, budget);
    const dropped = ordered.length - picked.length;
    if (dropped > 0) {
      deps.log(
        `[google] loops_extract enqueue budget (ceiling ${LOOPS_EXTRACT_ENQUEUE_CEILING}, ` +
          `${waitingDepth} already pending): enqueuing ${picked.length}, ` +
          `deferring ${dropped} oldest eligible thread(s) to a later sync; ` +
          `a persistent backlog needs worker attention`,
      );
    }
    for (const c of picked) {
      await queue.add(
        LOOPS_EXTRACT_JOB,
        { slug: c.slug, sourceId: deps.sourceId, threadId: c.threadId, newestMs: c.newestMs },
        {
          priority: 5,
          // Page-revision keyed: two sweeps that decide at once queue one job (no
          // maxWaiting — its cap-hit coalesce loses brand-new keys, see above).
          idempotency_key: c.key,
        },
        { spendAuthorization: spend.record },
      );
    }
    deps.log(`[google] loops_extract: enqueued ${picked.length} eligible thread(s)`);
    return { enqueued: picked.length, deferred: dropped, skipped_reason: null };
  } catch (e) {
    deps.log(`[google] loops_extract enqueue failed: ${e instanceof Error ? e.message : String(e)}`);
    return { ...report, skipped_reason: 'enqueue_failed' };
  }
}

/** Loop detection hook — wired to loop-detect.ts (Phase 4); tolerant when absent. */
export async function applyLoopDetection(
  deps: GoogleSyncDeps,
  thread: GmailThreadData,
  pageSlug: string,
  opts?: { allowReplyReopen?: boolean; allowLlmReopen?: boolean },
): Promise<ThreadLoopVerdict | null> {
  try {
    const { applyThreadLoopVerdict } = await import('./loop-detect.ts');
    return await applyThreadLoopVerdict(deps.engine, deps.sourceId, thread, deps.myAddresses, pageSlug, new Date(), deps.exclusion, opts);
  } catch (e) {
    // Detection must never fail a sync; it re-runs on the next touch.
    deps.log(`[google] loop detection failed for ${thread.threadId}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}
