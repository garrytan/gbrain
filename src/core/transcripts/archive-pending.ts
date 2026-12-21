/**
 * archive-pending.ts — coordinator pending-receipt classification, shrink-guard evaluation, and ledger helpers
 * for the conversation archive (#13028).
 *
 * Keeps confirmed ledger state separate from in-flight/pending coordinator snapshots while remaining backwards
 * compatible with legacy pre-fix persisted ledger rows that stored pending without a top-level hash.
 */
import type { BrainEngine } from '../engine.ts';
import { BULK_CONFIG_EXCLUDED_PREFIX } from '../config-snapshot.ts';
import { isTerminalWriteState, type WriteRequestState } from '../persistence/types.ts';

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
  source?: string;
  redaction?: string;
  /** True when at least one part of this write committed inline before a later part or stale delete returned accepted. */
  partial_commit?: boolean;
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
  /** Signature of the source's message identities for the day when it was written; backfill skips a finished day whose source still matches. */
  source?: string;
  /** Version of the redaction rules (built-in detectors and the user's patterns) the day was written under; backfill re-checks a day written under other rules. */
  redaction?: string;
  held?: ArchiveHeld;
  /** A write the coordinator accepted and has not published: its request ids and snapshot, kept beside any prior confirmed state. */
  pending?: ArchivePendingLedger;
  updated_at?: string;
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

export type ArchivePendingSnapshot = Omit<ArchivePendingLedger, 'requests' | 'partial_commit'>;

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
    source: p.source ?? (legacy ? entry.source : undefined),
    redaction: p.redaction ?? (legacy ? entry.redaction : undefined),
  };
}

export function promotePendingLedger(entry: ArchiveLedgerEntry): ArchiveLedgerEntry {
  const snap = pendingSnapshot(entry)!;
  const { pending: _pending, held: _held, ...rest } = entry;
  return {
    ...rest,
    hash: snap.hash,
    complete: snap.complete,
    ...(snap.slug !== undefined ? { slug: snap.slug } : {}),
    ...(snap.parts !== undefined ? { parts: snap.parts } : {}),
    ...(snap.messages !== undefined ? { messages: snap.messages } : {}),
    ...(snap.ids !== undefined ? { ids: snap.ids } : {}),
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

export async function classifyPendingReceipt(engine: BrainEngine, pending: ArchivePendingLedger): Promise<PendingReceiptState> {
  const reqIds = pendingRequestIds(pending);
  if (reqIds.length === 0) return pending.partial_commit ? 'partial_commit' : 'failed';
  const states = (await engine.executeRaw<{ state: string }>(
    'SELECT state FROM persistence_requests WHERE request_id::text = ANY($1::text[])',
    [reqIds],
  )).map(r => r.state);
  if (states.length === reqIds.length && states.every(s => s === 'committed')) return 'committed';
  if (states.some(s => !isTerminalWriteState(s as WriteRequestState))) return 'in_flight';
  if (pending.partial_commit || states.some(s => s === 'committed')) return 'partial_commit';
  return 'failed';
}

export async function resolvePendingDay(
  engine: BrainEngine,
  sourceId: string,
  before: ArchiveLedgerEntry | undefined,
  pageExistsFn: (engine: BrainEngine, sourceId: string, slug: string) => Promise<boolean>,
): Promise<ResolvedPendingDay> {
  let pendingState: PendingReceiptState | null = null;
  if (before?.pending) {
    pendingState = await classifyPendingReceipt(engine, before.pending);
    const reqCount = pendingRequestIds(before.pending).length;
    if (
      pendingState === 'failed'
      && !before.hash
      && !before.pending.partial_commit
      && reqCount > 0
      && (before.parts ?? 1) > reqCount
      && before.slug
      && await pageExistsFn(engine, sourceId, before.slug)
    ) {
      pendingState = 'partial_commit';
    }
  }
  const pendingSnap = before?.pending ? pendingSnapshot(before) : null;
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
  ]);
  return [...priorSlugs].filter(s => !renderedSlugs.has(s));
}

export function buildAcceptedLedgerEntry(
  ledger: ArchiveLedgerEntry,
  pendingIds: string[] | undefined,
  priorLedger: ArchiveLedgerEntry | undefined,
  partialCommit: boolean | undefined,
): ArchiveLedgerEntry {
  const pendingEntry: ArchivePendingLedger = {
    requests: pendingIds ?? [],
    hash: ledger.hash ?? '',
    complete: ledger.complete === true,
    ...(ledger.slug !== undefined ? { slug: ledger.slug } : {}),
    ...(ledger.parts !== undefined ? { parts: ledger.parts } : {}),
    ...(ledger.messages !== undefined ? { messages: ledger.messages } : {}),
    ...(ledger.ids !== undefined ? { ids: ledger.ids } : {}),
    ...(ledger.source !== undefined ? { source: ledger.source } : {}),
    ...(ledger.redaction !== undefined ? { redaction: ledger.redaction } : {}),
    ...(partialCommit ? { partial_commit: true } : {}),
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
