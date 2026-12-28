/**
 * archive-pending.ts — coordinator pending-receipt classification, shrink-guard evaluation, and ledger helpers
 * for the conversation archive (#13028).
 *
 * Keeps confirmed ledger state separate from in-flight/pending coordinator snapshots while remaining backwards
 * compatible with legacy pre-fix persisted ledger rows that stored pending without a top-level hash.
 */
import type { BrainEngine } from '../engine.ts';
import { BULK_CONFIG_EXCLUDED_PREFIX } from '../config-snapshot.ts';
import { isTerminalWriteState, isWriteRequestId, type WriteRequestState } from '../persistence/types.ts';

/** What the archive stamps on the pages it writes. */
export const ARCHIVE_INGESTED_VIA = 'cli:transcripts-archive';
const LEDGER_PREFIX = BULK_CONFIG_EXCLUDED_PREFIX;

export interface ArchiveHeld { code: string; message: string }

export interface ArchivePendingLedger {
  requests: string[];
  hash: string;
  complete: boolean;
  slug?: string;
  parts?: number;
  messages?: number;
  ids?: string[];
  times?: string[];
  reread?: boolean;
  source?: string;
  redaction?: string;
  /** True when at least one part of this write committed inline before a later part or stale delete returned accepted. */
  partial_commit?: boolean;
  /** True when flushWrites aborted mid-day before submitting every part and stale delete; a committed subset stays partial_commit. */
  incomplete?: boolean;
  /** Unfinished stale slugs from prior parts or a rename that still need deletion if this pending write settles incomplete or fails. */
  stale_slugs?: string[];
}

export interface ArchiveLedgerEntry {
  source_id: string;
  harness: string;
  conversation_key_hash: string;
  day: string;
  hash?: string;
  complete?: boolean;
  slug?: string;
  parts?: number;
  messages?: number;
  /** Identities (archiveMessageId) of the messages the page holds; a rewrite that would drop one is kept instead. */
  ids?: string[];
  times?: string[]; // each id's time, when the format records none (pinLedgerDays)
  /** The page may hold turns, or know secrets, that the source alone no longer shows: it is read before it is written again unless this is false. */
  reread?: boolean;
  /** Signature of the source's message identities for the day when it was written; backfill skips a finished day whose source still matches. */
  source?: string;
  /** Version of the redaction rules (built-in detectors and the user's patterns) the day was written under; backfill re-checks a day written under other rules. */
  redaction?: string;
  held?: ArchiveHeld;
  /** A write the coordinator accepted and has not published: its request ids and snapshot, kept beside any prior confirmed state. */
  pending?: ArchivePendingLedger;
  updated_at?: string;
  /** The user deleted or purged the day's page, so the archive leaves the day out (archive-deleted.ts). */
  deleted?: 'deleted' | 'purged';
  /** Pages of the day that the archive set out to remove itself, noted before it does, so they never count as deleted by the user. */
  replaced?: string[];
}

export function archiveLedgerKey(row: Pick<ArchiveLedgerEntry, 'source_id' | 'harness' | 'conversation_key_hash' | 'day'>): string {
  return ledgerKey(row.source_id, row.harness, row.conversation_key_hash, row.day);
}

function ledgerKey(sourceId: string, harness: string, hash: string, day: string): string {
  return LEDGER_PREFIX + sourceId + '.' + harness + '.' + hash + '.' + day;
}

export async function readArchiveLedger(engine: BrainEngine, sourceId: string): Promise<ArchiveLedgerEntry[]> {
  const prefix = LEDGER_PREFIX + sourceId + '.';
  const rows = await engine.executeRaw<{ key: string; value: string }>('SELECT key, value FROM config WHERE key LIKE $1 ORDER BY key', [prefix + '%']);
  const out: ArchiveLedgerEntry[] = [];
  for (const row of rows) {
    const [harness, hash, day] = row.key.slice(prefix.length).split('.');
    if (!harness || !hash || !day) continue;
    let value: Record<string, unknown> = {};
    try { value = JSON.parse(row.value) as Record<string, unknown>; } catch { /* an unreadable row reads as empty and is rewritten */ }
    out.push({ ...value, source_id: sourceId, harness, conversation_key_hash: hash, day } as ArchiveLedgerEntry);
  }
  return out;
}

export async function writeArchiveLedger(engine: BrainEngine, entry: ArchiveLedgerEntry): Promise<void> {
  const { source_id, harness, conversation_key_hash, day, ...value } = entry;
  await engine.setConfig(ledgerKey(source_id, harness, conversation_key_hash, day), JSON.stringify({ ...value, updated_at: new Date().toISOString() }));
}

export type PendingReceiptState = 'committed' | 'in_flight' | 'partial_commit' | 'failed';

export type ArchivePendingSnapshot = Omit<ArchivePendingLedger, 'requests' | 'partial_commit' | 'incomplete'>;

export interface ResolvedPendingDay {
  pendingState: PendingReceiptState | null;
  pendingSnap: ArchivePendingSnapshot | null;
  confirmedBefore: ArchiveLedgerEntry | undefined;
  effectiveBefore: ArchiveLedgerEntry | undefined;
}

export function pendingRequestIds(pending: ArchivePendingLedger): string[] {
  if (!Array.isArray(pending.requests)) return [];
  return [...new Set(pending.requests.filter((r): r is string => typeof r === 'string' && r.length > 0))];
}

export function pendingSnapshot(entry: ArchiveLedgerEntry): ArchivePendingSnapshot | null {
  const p = entry.pending;
  if (!p) return null;
  const legacy = !entry.hash;
  return {
    hash: p.hash,
    complete: p.complete === true,
    slug: p.slug ?? (legacy ? entry.slug : undefined),
    parts: p.parts ?? (legacy ? entry.parts : undefined),
    messages: p.messages ?? (legacy ? entry.messages : undefined),
    ids: p.ids ?? (legacy ? entry.ids : undefined),
    times: p.times ?? (legacy ? entry.times : undefined),
    reread: p.reread ?? (legacy ? entry.reread : undefined),
    source: p.source ?? (legacy ? entry.source : undefined),
    redaction: p.redaction ?? (legacy ? entry.redaction : undefined),
    ...(Array.isArray(p.stale_slugs) && p.stale_slugs.length > 0
      ? { stale_slugs: p.stale_slugs.filter((s): s is string => typeof s === 'string' && s.length > 0) }
      : {}),
  };
}

export function promotePendingLedger(entry: ArchiveLedgerEntry): ArchiveLedgerEntry {
  const snap = pendingSnapshot(entry)!;
  const { pending: _pending, held: _held, reread: _reread, times: _times, replaced: _replaced, ...rest } = entry;
  return {
    ...rest,
    hash: snap.hash,
    complete: snap.complete,
    ...(snap.slug !== undefined ? { slug: snap.slug } : {}),
    ...(snap.parts !== undefined ? { parts: snap.parts } : {}),
    ...(snap.messages !== undefined ? { messages: snap.messages } : {}),
    ...(snap.ids !== undefined ? { ids: snap.ids } : {}),
    ...(snap.times !== undefined ? { times: snap.times } : {}),
    ...(snap.reread !== undefined ? { reread: snap.reread } : {}),
    ...(snap.source !== undefined ? { source: snap.source } : {}),
    ...(snap.redaction !== undefined ? { redaction: snap.redaction } : {}),
  };
}

export function ledgerSlugs(entry: Pick<ArchiveLedgerEntry, 'slug' | 'parts'> | undefined, fallback: string[]): string[] {
  if (!entry?.slug) return fallback;
  const count = Math.max(1, entry.parts ?? 1);
  return [entry.slug, ...Array.from({ length: count - 1 }, (_, i) => entry.slug + '-p' + (i + 2))];
}

export function hasLostMessages(
  ref: { ids?: string[]; messages?: number } | undefined,
  ids: readonly string[],
  renderedMessages: number,
  filteredIds: ReadonlySet<string> | null,
  allowMutableRewrite: boolean,
): boolean {
  if (allowMutableRewrite || !ref) return false;
  return ref.ids
    ? ref.ids.some(id => !ids.includes(id) && !filteredIds?.has(id))
    : (ref.messages ?? 0) > renderedMessages;
}

export const classifyPendingReceipt = async (engine: BrainEngine, sourceId: string, pending: ArchivePendingLedger): Promise<PendingReceiptState> =>
  (await readPendingReceipt(engine, sourceId, pending)).state;

/** `missing`: the coordinator has no record of one of the requests, so nobody knows whether it was published. */
async function readPendingReceipt(engine: BrainEngine, sourceId: string, pending: ArchivePendingLedger): Promise<{ state: PendingReceiptState; missing: boolean }> {
  const reqIds = pendingRequestIds(pending);
  if (reqIds.length === 0) return { state: pending.partial_commit ? 'partial_commit' : 'failed', missing: false };
  const validIds = reqIds.filter(isWriteRequestId);
  const byId = new Map<string, string[]>();
  if (validIds.length > 0) {
    const rows = await engine.executeRaw<{ request_id: string; state: string }>(
      'SELECT request_id::text AS request_id, state FROM persistence_requests WHERE source_id = $1 AND request_id = ANY($2::uuid[]) ORDER BY sequence DESC',
      [sourceId, validIds],
    );
    for (const r of rows) {
      const id = r.request_id.toLowerCase();
      const list = byId.get(id);
      if (list) list.push(r.state);
      else byId.set(id, [r.state]);
    }
  }
  let anyInFlight = false;
  let anyCommitted = false;
  let allCommitted = true;
  for (const rawId of reqIds) {
    const states = byId.get(rawId.toLowerCase()) ?? [];
    if (states.some(s => !isTerminalWriteState(s as WriteRequestState))) anyInFlight = true;
    if (states.some(s => s === 'committed')) anyCommitted = true;
    else allCommitted = false;
  }
  const missing = reqIds.some(id => !byId.has(id.toLowerCase()));
  if (allCommitted && !anyInFlight && !pending.incomplete) return { state: 'committed', missing };
  if (anyInFlight) return { state: 'in_flight', missing };
  if (pending.partial_commit || anyCommitted) return { state: 'partial_commit', missing };
  return { state: 'failed', missing };
}

export async function resolvePendingDay(
  engine: BrainEngine,
  sourceId: string,
  before: ArchiveLedgerEntry | undefined,
  pageExistsFn: (engine: BrainEngine, sourceId: string, slug: string) => Promise<boolean>,
): Promise<ResolvedPendingDay> {
  let pendingState: PendingReceiptState | null = null;
  const pendingSnap = before?.pending ? pendingSnapshot(before) : null;
  if (before?.pending) {
    const receipt = await readPendingReceipt(engine, sourceId, before.pending);
    pendingState = receipt.state;
    // Its pages may be published all the same when no record is left, and a legacy row does not say what they held before.
    if (pendingState === 'failed' && (receipt.missing || (!before.hash && before.slug))) {
      for (const slug of ledgerSlugs(pendingSnap ?? undefined, [])) {
        if (await pageExistsFn(engine, sourceId, slug)) {
          pendingState = 'partial_commit';
          break;
        }
      }
    }
  }
  const confirmedBefore: ArchiveLedgerEntry | undefined = before?.hash
    ? (before.pending ? (({ pending: _p, ...rest }) => rest)(before) : before)
    : undefined;
  const effectiveBefore: ArchiveLedgerEntry | undefined =
    pendingState === 'committed' && before ? promotePendingLedger(before) : confirmedBefore;
  return { pendingState, pendingSnap, confirmedBefore, effectiveBefore };
}

export function isShrunkAgainstLedger(
  resolved: ResolvedPendingDay,
  ids: readonly string[],
  renderedMessages: number,
  filteredIds: ReadonlySet<string> | null,
  allowMutableRewrite: boolean,
): boolean {
  const lostConfirmed = Boolean(resolved.effectiveBefore?.hash)
    && hasLostMessages(resolved.effectiveBefore, ids, renderedMessages, filteredIds, allowMutableRewrite);
  const lostPending = (resolved.pendingState === 'in_flight' || resolved.pendingState === 'partial_commit')
    && hasLostMessages(resolved.pendingSnap ?? undefined, ids, renderedMessages, filteredIds, allowMutableRewrite);
  return lostConfirmed || lostPending;
}

export function computeStaleArchiveSlugs(
  renderedParts: readonly { slug: string }[],
  effectiveBefore: ArchiveLedgerEntry | undefined,
  pendingState: PendingReceiptState | null,
  pendingSnap: ArchivePendingSnapshot | null,
): string[] {
  const renderedSlugs = new Set(renderedParts.map(p => p.slug));
  const priorSlugs = new Set<string>([
    ...ledgerSlugs(effectiveBefore, []),
    ...(pendingState === 'partial_commit' ? ledgerSlugs(pendingSnap ?? undefined, []) : []),
    ...(pendingState === 'partial_commit' || pendingState === 'failed' ? (pendingSnap?.stale_slugs ?? []) : []),
  ]);
  return [...priorSlugs].filter(s => !renderedSlugs.has(s));
}

export function releaseSlugsForPending(
  effectiveBefore: ArchiveLedgerEntry | undefined,
  pendingState: PendingReceiptState | null,
  pendingSnap: ArchivePendingSnapshot | null,
  fallbackSlugs: string[],
): string[] {
  return [...new Set([
    ...ledgerSlugs(effectiveBefore, fallbackSlugs),
    ...(pendingState === 'partial_commit' ? ledgerSlugs(pendingSnap ?? undefined, []) : []),
  ])];
}

export interface FlushedBatchItem {
  outcome: { status: string; day: string };
  parts: readonly { slug: string }[];
  ledger?: ArchiveLedgerEntry;
  persistedLedger?: ArchiveLedgerEntry;
}

export function applyFlushedBatchOutcomes(
  batch: readonly FlushedBatchItem[],
  ledger: Map<string, ArchiveLedgerEntry>,
  touched: Set<string>,
  embedSlugs: Set<string>,
  embedLive: boolean,
): void {
  for (const w of batch) {
    if (w.ledger && w.persistedLedger) {
      ledger.set(w.ledger.harness + '.' + w.ledger.conversation_key_hash + '.' + w.ledger.day, w.persistedLedger);
    }
    if (w.outcome.status === 'deleted') touched.add(w.outcome.day);
    if ((w.outcome.status !== 'written' && w.outcome.status !== 'accepted') || !w.ledger) continue;
    ledger.set(w.ledger.harness + '.' + w.ledger.conversation_key_hash + '.' + w.ledger.day, w.persistedLedger ?? w.ledger);
    touched.add(w.outcome.day);
    if (embedLive && w.outcome.status === 'written') {
      for (const part of w.parts) embedSlugs.add(part.slug);
    }
  }
}

export async function allPagesExist(
  engine: BrainEngine,
  sourceId: string,
  parts: readonly { slug: string }[],
  pageExistsFn: (engine: BrainEngine, sourceId: string, slug: string) => Promise<boolean>,
): Promise<boolean> {
  for (const part of parts) {
    if (!(await pageExistsFn(engine, sourceId, part.slug))) return false;
  }
  return true;
}

export function buildAcceptedLedgerEntry(
  ledger: ArchiveLedgerEntry,
  pendingIds: string[] | undefined,
  priorLedger: ArchiveLedgerEntry | undefined,
  partialCommit: boolean | undefined,
  incomplete?: boolean,
  staleSlugs?: readonly string[],
): ArchiveLedgerEntry {
  const pendingEntry: ArchivePendingLedger = {
    requests: pendingIds ?? [],
    hash: ledger.hash ?? '',
    complete: ledger.complete === true,
    ...(ledger.slug !== undefined ? { slug: ledger.slug } : {}),
    ...(ledger.parts !== undefined ? { parts: ledger.parts } : {}),
    ...(ledger.messages !== undefined ? { messages: ledger.messages } : {}),
    ...(ledger.ids !== undefined ? { ids: ledger.ids } : {}),
    ...(ledger.times !== undefined ? { times: ledger.times } : {}),
    ...(ledger.reread !== undefined ? { reread: ledger.reread } : {}),
    ...(ledger.source !== undefined ? { source: ledger.source } : {}),
    ...(ledger.redaction !== undefined ? { redaction: ledger.redaction } : {}),
    ...(partialCommit ? { partial_commit: true } : {}),
    ...(incomplete ? { incomplete: true } : {}),
    ...(staleSlugs?.length ? { stale_slugs: [...new Set(staleSlugs)] } : {}),
  };
  const base: ArchiveLedgerEntry = priorLedger?.hash
    ? (({ pending: _p, held: _h, updated_at: _u, ...confirmed }) => confirmed)(priorLedger)
    : {
        source_id: ledger.source_id,
        harness: ledger.harness,
        conversation_key_hash: ledger.conversation_key_hash,
        day: ledger.day,
      };
  return { ...base, pending: pendingEntry };
}

export async function persistSettledLedger(
  engine: BrainEngine,
  ledger: Map<string, ArchiveLedgerEntry>,
  dayKey: string,
  entry: ArchiveLedgerEntry,
  resolved: ResolvedPendingDay,
  index: { touched: Set<string>; save: () => Promise<void> },
): Promise<void> {
  // The day's list page names its pages and counts their messages as the last confirmed write had them.
  const listed = resolved.confirmedBefore;
  if (listed && (listed.slug !== entry.slug || listed.messages !== entry.messages)) {
    index.touched.add(entry.day);
    await index.save();
  }
  await writeArchiveLedger(engine, entry);
  ledger.set(dayKey, entry);
}
