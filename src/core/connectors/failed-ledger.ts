/**
 * failed-ledger.ts — the per-(provider, source) record of conversations a
 * connector sync could not archive, and the retry plan built from it (#6387).
 *
 * An entry stays until its conversation imports. The watermark may pass it
 * (a quarantined entry no longer holds the watermark back) and the provider
 * may stop listing it, so a sync retries due entries by id: at most
 * RETRY_BUDGET per run, oldest-due first, with slots reserved under `--limit`
 * so new conversations cannot starve them. A quarantined entry waits
 * HOLD_BACKOFF_MS[n] (then HOLD_DAILY_MS) after each further failure — the
 * connector item-holds schedule, so connector retry timing is one policy.
 * A conversation the provider lists with a new updatedAt, and `--full`,
 * retry at once.
 *
 * Providers that route a detail fetch by organization (`routesByOrg`) record
 * the org with the entry. An entry written before orgs were recorded cannot
 * be retried by id safely (the wrong org returns 404 and would look like a
 * content failure); it is held until a `--full` sync lists it again.
 *
 * No engine imports beyond config reads: status and doctor read this without
 * loading the sync pipeline.
 */

import type { BrainEngine } from '../engine.ts';
import { connectorRefArgs, connectorSourceKey, type ConnectorRef } from './config-keys.ts';
import { TOOL_RESULTS_MISSING } from '../libraries/session-mark.ts';
import { ownerDecides, type OwnerDecides, type PageRef } from '../transcripts/known-conversations.ts';
import { HOLD_BACKOFF_MS, HOLD_DAILY_MS } from './item-holds.ts';
import type { ConversationStub } from './types.ts';

/** Failed fetches or ingests at one updatedAt before a conversation is quarantined. */
export const QUARANTINE_ATTEMPTS = 3;
/** Retained failures retried by id per sync run. */
export const RETRY_BUDGET = 10;

export interface FailedEntry {
  attempts: number;
  updatedAt: string;
  lastAttemptAt?: string;
  /** Absent: due now. Set once the entry is quarantined. */
  nextRetryAt?: string;
  orgId?: string;
  /** The typed code of the last ingest failure, or TOOL_RESULTS_MISSING; kept through a later failure that has none. */
  code?: string;
  /** Of a conversation its owner decides about (`OwnerDecides`), with the older page. */
  title?: string;
  page?: PageRef;
  /** Its owner wants it on a page of its own (`--as-new`), whatever an older page holds: fetched in the next run that reaches it. */
  asNew?: boolean;
  /** It was settled by an older page in a source that is gone or archived now: fetched in the next run that reaches it. */
  olderGone?: boolean;
}

/** By source, the conversations whose older page is there, with their org. */
export type OlderIn = Record<string, Record<string, string>>;

/** Those of a source that is gone or archived are to be fetched again: nothing else in the brain has what was left on their older pages. */
export async function releaseGoneSources(engine: BrainEngine, olderIn: OlderIn, failed: FailedLedger, synced: Record<string, string>): Promise<boolean> {
  const sources = Object.keys(olderIn);
  if (!sources.length) return false;
  const live = new Set((await engine.executeRaw<{ id: string }>('SELECT id FROM sources WHERE id = ANY($1::text[]) AND NOT archived', [sources])).map(({ id }) => id));
  const gone = sources.filter((id) => !live.has(id));
  for (const source of gone) {
    for (const [id, orgId] of Object.entries(olderIn[source]!)) {
      failed[id] ??= { attempts: 0, updatedAt: synced[id] ?? '', ...(orgId ? { orgId } : {}), olderGone: true };
      delete synced[id];
    }
    delete olderIn[source];
  }
  return gone.length > 0;
}

const UNDECIDED_RETRY_MS = 7 * 86_400_000;

/** Nothing failed: these wait for their owner to say what to do about an older page. */
export const undecided = (ledger: FailedLedger): string[] => Object.keys(ledger).filter((id) => ownerDecides(ledger[id]!.code));

/** The owner's `--as-new`, also for a conversation that was settled before and is no longer in any ledger. */
export function chooseAsNew(ledger: FailedLedger, id: string, updatedAt = ''): void {
  const entry = ledger[id];
  ledger[id] = { attempts: 0, updatedAt: entry?.updatedAt ?? updatedAt, ...(entry?.orgId ? { orgId: entry.orgId } : {}), ...(entry?.title ? { title: entry.title } : {}), asNew: true };
}

export const chosenAsNew = (ledger: FailedLedger): string[] => Object.keys(ledger).filter((id) => ledger[id]!.asNew);

/** Looked at again after a week, or when it goes on, in case its owner changed the older page. */
export function recordUndecided(ledger: FailedLedger, stub: ConversationStub, nowMs: number, code: OwnerDecides, found: { title?: string; page?: PageRef }): void {
  const orgId = stub.orgId ?? ledger[stub.id]?.orgId, title = found.title ?? stub.title;
  ledger[stub.id] = { attempts: QUARANTINE_ATTEMPTS, updatedAt: stub.updatedAt ?? '', lastAttemptAt: new Date(nowMs).toISOString(),
    nextRetryAt: new Date(nowMs + UNDECIDED_RETRY_MS).toISOString(), code,
    ...(orgId ? { orgId } : {}), ...(title ? { title } : {}), ...(found.page ? { page: found.page } : {}) };
}

/** The conversation came without what its tools returned, so it can't be checked for text from a reference library. */
export { TOOL_RESULTS_MISSING };

export type FailedLedger = Record<string, FailedEntry>;

export function isQuarantined(entry: FailedEntry): boolean {
  return entry.attempts >= QUARANTINE_ATTEMPTS;
}

/** Record one failure; a quarantined entry gets its next retry time. */
export function recordFailedAttempt(ledger: FailedLedger, stub: ConversationStub, nowMs: number, code: string | null = null): FailedEntry {
  const updatedAt = stub.updatedAt ?? '';
  const prior = ledger[stub.id];
  const attempts = (prior?.updatedAt === updatedAt ? prior.attempts : 0) + 1;
  const backoff = attempts >= QUARANTINE_ATTEMPTS ? HOLD_BACKOFF_MS[attempts - QUARANTINE_ATTEMPTS] ?? HOLD_DAILY_MS : 0;
  const orgId = stub.orgId ?? prior?.orgId;
  const lastCode = code ?? (ownerDecides(prior?.code) ? undefined : prior?.code);
  const entry: FailedEntry = {
    attempts,
    updatedAt,
    lastAttemptAt: new Date(nowMs).toISOString(),
    ...(backoff ? { nextRetryAt: new Date(nowMs + backoff).toISOString() } : {}),
    ...(orgId ? { orgId } : {}),
    ...(lastCode ? { code: lastCode } : {}),
    ...(prior?.asNew ? { asNew: true } : {}),
  };
  ledger[stub.id] = entry;
  return entry;
}

/** How many conversations wait for their tool results and why, for the sync's hint, status and doctor; '' when none do. */
export function toolResultsNote(entries: readonly FailedEntry[]): string {
  const n = entries.filter((e) => e.code === TOOL_RESULTS_MISSING).length;
  return n ? `${n} came without the results of their tool steps, so gbrain could not check them for text from a reference library and saved none of them` : '';
}

const isDue = (entry: FailedEntry, nowIso: string) => !entry.nextRetryAt || entry.nextRetryAt <= nowIso;

export interface FetchPlan {
  /** Listed conversations to fetch (new, edited, or failed but not quarantined). */
  listed: ConversationStub[];
  /** Due retained failures, fetched by id: what the owner chose, then failures, then what waits for the owner (oldest-due first). */
  retries: ConversationStub[];
  /** Listed new work the `--limit` cap left for a later run. */
  capped: boolean;
  skippedUnchanged: number;
  /** Quarantined, not due yet. */
  waiting: string[];
  /** Legacy entries without an org on an org-routed provider; need `--full`. */
  held: string[];
}

/**
 * Decide what one run fetches. `--full` fetches every listed conversation;
 * retained failures it does not list are left to the caller (a complete
 * listing that omits them means the provider no longer has them).
 */
export function planConnectorFetch(input: {
  stubs: ConversationStub[];
  synced: Record<string, string>;
  failed: FailedLedger;
  full: boolean;
  limit?: number;
  nowMs: number;
  routesByOrg: boolean;
}): FetchPlan {
  const nowIso = new Date(input.nowMs).toISOString();
  const listedIds = new Set(input.stubs.map((s) => s.id));
  const listed: ConversationStub[] = [];
  const due: Array<{ stub: ConversationStub; at: string }> = [];
  const waiting: string[] = [];
  const held: string[] = [];
  let skippedUnchanged = 0;

  for (const stub of input.stubs) {
    if (input.full) { listed.push(stub); continue; }
    const entry = input.failed[stub.id];
    // A failure stands beside a saved copy when a later --full fetch of it failed: it still has to be tried again.
    if (!entry && stub.updatedAt && input.synced[stub.id] === stub.updatedAt) { skippedUnchanged++; continue; }
    if (entry && entry.updatedAt === (stub.updatedAt ?? '') && isQuarantined(entry)) {
      if (isDue(entry, nowIso)) due.push({ stub, at: entry.nextRetryAt ?? '' });
      else waiting.push(stub.id);
      continue;
    }
    listed.push(stub);
  }
  if (!input.full) {
    for (const [id, entry] of Object.entries(input.failed)) {
      if (listedIds.has(id)) continue;
      if (input.routesByOrg && !entry.orgId) { held.push(id); continue; }
      if (!isDue(entry, nowIso)) { waiting.push(id); continue; }
      due.push({ stub: { id, updatedAt: entry.updatedAt, ...(entry.orgId ? { orgId: entry.orgId } : {}) }, at: entry.nextRetryAt ?? '' });
    }
  }

  const later = (id: string) => Number(ownerDecides(input.failed[id]?.code));
  due.sort((a, b) => later(a.stub.id) - later(b.stub.id) || (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const chosen = due.filter((d) => input.failed[d.stub.id]?.asNew || input.failed[d.stub.id]?.olderGone);
  let retries = [...chosen, ...due.filter((d) => !chosen.includes(d)).slice(0, RETRY_BUDGET)].map((d) => d.stub);
  let take = listed.length;
  if (input.limit !== undefined) {
    const reserved = Math.min(retries.length, Math.ceil(input.limit / 2));
    take = Math.min(listed.length, input.limit - reserved);
    retries = retries.slice(0, input.limit - take);
  }
  return { listed: listed.slice(0, take), retries, capped: take < listed.length, skippedUnchanged, waiting, held };
}

export async function readFailedLedger(engine: BrainEngine, provider: ConnectorRef, sourceId: string): Promise<FailedLedger> {
  const raw = await engine.getConfig(connectorSourceKey(provider, sourceId, 'failed'));
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as FailedLedger : {};
  } catch {
    return {};
  }
}

/** The full-repair command a held or pruned failure needs (it re-downloads the whole history; ask first). */
export const fullSyncArgv = (ref: ConnectorRef, sourceId: string): string[] =>
  ['gbrain', 'connectors', 'sync', ...connectorRefArgs(ref), '--full', '--source', sourceId];
