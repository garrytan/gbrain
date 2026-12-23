/**
 * Adds the waiting messages of a queue to their pages.
 *
 * Text is only ever added: the first messages of a chat's day create the page, everything after goes through
 * `append_page`, which adds text at the end and adds nothing twice for one request ID. No page is read to build
 * another version of it, so an incomplete read can't shorten a page, and what the owner wrote on it stays.
 *
 * A batch that fails stays in the queue and is tried again after RETRY_MS, without an end. Batches of other pages go on.
 * After an error the write's own receipt decides: committed counts as saved, still pending keeps the request ID, ended
 * without a change gets a new one.
 */
import { dirname } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import { OperationError } from '../ops/contract.ts';
import { admitPageAppend } from '../persistence/page-append.ts';
import { initializeLocalPersistence, requestPrincipalForContext, submitPageMutation } from '../persistence/page-mutations.ts';
import { getWriteRequest } from '../persistence/journal.ts';
import { isTerminalWriteState } from '../persistence/types.ts';
import { chatKey, messageDay, messageLines, pageHead, pageSlug, speakerLabelOf } from './page.ts';
import { holdLock, type Batch, type MessageQueue, type QueuedMessage } from './queue.ts';
import type { MessageSource } from './source.ts';

const MINUTE = 60_000;
export const RETRY_MS: readonly number[] = [MINUTE, 5 * MINUTE, 15 * MINUTE, 60 * MINUTE];
/** The most text one page write carries, and the size at which a day goes on in a second page (`<day>-2`). */
export const BATCH_BYTES = 512 * 1024;
export const PAGE_BYTES = 1024 * 1024;
const READ_AT_ONCE = 1000;

export interface PageWriter {
  /** Resolves once the write committed; throws otherwise. */
  write(batch: Batch): Promise<void>;
  /** What became of the batch's request, however long ago: `none` when nothing was admitted under its ID. */
  outcome(batch: Batch): Promise<'none' | 'pending' | 'committed' | 'ended'>;
  page(slug: string): Promise<'live' | 'deleted' | 'none'>;
}

function ambiguousNames(queue: MessageQueue, chat: string): Set<string> {
  const people = new Map<string, Set<string>>();
  for (const { sender, name } of queue.peopleOf(chat)) {
    const label = speakerLabelOf(name);
    people.set(label, (people.get(label) ?? new Set()).add(sender));
  }
  return new Set([...people].filter(([, senders]) => senders.size > 1).map(([label]) => label));
}

/** Turns every waiting message into a batch for its page, oldest first; a page with an unsaved batch waits for it. */
export function planBatches(queue: MessageQueue, timezone: string, now: number = Date.now()): number {
  let planned = 0;
  let after = 0;
  const open = queue.openSlugs();
  for (;;) {
    const rows = queue.waiting(READ_AT_ONCE, after);
    if (!rows.length) return planned;
    after = rows.at(-1)!.id;
    planned += queue.tx(() => planRows(queue, rows, timezone, open, now));
  }
}

function planRows(queue: MessageQueue, rows: readonly QueuedMessage[], timezone: string, open: ReadonlySet<string>, now: number): number {
  const days = new Map<string, QueuedMessage[]>();
  for (const row of rows) {
    const id = `${row.message.chat}\u0000${messageDay(row.message, timezone)}`;
    days.set(id, [...days.get(id) ?? [], row]);
  }
  let planned = 0;
  for (const group of days.values()) {
    const { message: first } = group[0]!;
    const day = messageDay(first, timezone);
    const chat = queue.chat(first.chat, { key: chatKey(queue.app, first.chat), group: first.group, name: group.map(r => r.message.chatName).filter(Boolean).at(-1) ?? null });
    const base = pageSlug(queue.app, chat.key, day);
    const slugs = (part: number) => (part === 1 ? base : `${base}-${part}`);
    let part = 1;
    while (queue.pageBytes(slugs(part + 1)) !== null) part++;
    if ([...Array(part)].some((_, i) => open.has(slugs(i + 1)))) continue;
    const ambiguous = ambiguousNames(queue, first.chat);
    const ordered = [...group].sort((a, b) => (a.message.sentAt < b.message.sentAt ? -1 : a.message.sentAt > b.message.sentAt ? 1 : a.id - b.id));
    let text = '';
    let ids: number[] = [];
    const flush = () => {
      if (!ids.length) return;
      const bytes = queue.pageBytes(slugs(part));
      if (bytes !== null && bytes + Buffer.byteLength(text, 'utf8') > PAGE_BYTES) part++;
      const slug = slugs(part);
      queue.addBatch({ slug, mode: queue.pageBytes(slug) === null ? 'create' : 'append', text, ids,
        head: pageHead({ app: queue.app, key: chat.key, day, timezone, name: chat.name, group: chat.group }) }, now);
      planned++;
      text = ''; ids = [];
    };
    for (const row of ordered) {
      const lines = `${messageLines(row.message, timezone, ambiguous)}\n`;
      if (ids.length && Buffer.byteLength(text, 'utf8') + Buffer.byteLength(lines, 'utf8') > BATCH_BYTES) flush();
      text += lines; ids.push(row.id);
    }
    flush();
  }
  return planned;
}

export interface SaveOptions {
  timezone: string;
  /** Also save groups the owner has written nothing in. */
  allGroups?: boolean;
  now?: () => number;
  signal?: AbortSignal;
}

export interface SaveResult { saved: number; failed: number; unsaved: number }

const failureOf = (error: unknown): { code: string; message: string } => ({
  code: error instanceof OperationError ? error.code : 'error',
  message: error instanceof Error ? error.message : String(error),
});

export async function saveWaiting(queue: MessageQueue, writer: PageWriter, opts: SaveOptions): Promise<SaveResult> {
  const now = opts.now ?? Date.now;
  const result: SaveResult = { saved: 0, failed: 0, unsaved: 0 };
  // Two processes that retry one batch could both add it, each under another request ID.
  const lock = queue.path === ':memory:' ? null : holdLock(dirname(queue.path), 'save');
  if (queue.path !== ':memory:' && !lock) return { ...result, unsaved: queue.unsavedCount() };
  try {
    if (opts.allGroups) queue.releaseHeld();
    await saveDue(queue, writer, opts, now, result);
  } finally { lock?.close(); }
  result.unsaved = queue.unsavedCount();
  return result;
}

async function saveDue(queue: MessageQueue, writer: PageWriter, opts: SaveOptions, now: () => number, result: SaveResult): Promise<void> {
  planBatches(queue, opts.timezone, now());
  const stuck = new Set<string>();
  for (const batch of queue.dueBatches(now())) {
    if (opts.signal?.aborted) break;
    if (stuck.has(batch.slug)) continue;
    if (await saveBatch(queue, writer, batch, now)) result.saved++;
    else { result.failed++; stuck.add(batch.slug); }
  }
}

async function saveBatch(queue: MessageQueue, writer: PageWriter, batch: Batch, now: () => number): Promise<boolean> {
  try {
    queue.startAttempt(batch.id);
    await writer.write(batch);
    queue.batchSaved(batch.id, now());
    return true;
  } catch (error) {
    const failure = failureOf(error);
    const wait = RETRY_MS[Math.min(batch.attempts, RETRY_MS.length - 1)]!;
    queue.batchFailed(batch.id, failure, now() + wait, now());
    try {
      const outcome = await writer.outcome(batch);
      if (outcome === 'committed') { queue.batchSaved(batch.id, now()); return true; }
      if (outcome === 'pending') return false;
      const page = await writer.page(batch.slug);
      const mode = page === 'live' ? 'append' : 'create';
      if (outcome === 'ended' || mode !== batch.mode) queue.resubmit(batch.id, mode);
    } catch {
      // The brain can't be asked right now; the batch keeps its request ID and is tried again.
    }
    return false;
  }
}

/** Writes batches into `source` as the trusted local writer; a source that took its ID later gets nothing. */
export function brainPageWriter(context: OperationContext, source: MessageSource): PageWriter {
  const ctx: OperationContext = { ...context, expectedSourceIncarnation: source.incarnation };
  const sourceId = source.id;
  const engine: BrainEngine = ctx.engine;
  const committed = (receipt: Record<string, unknown>) => {
    if (receipt.state === 'committed') return;
    throw new OperationError(String(receipt.error_code ?? 'write_pending'), `The page write is ${String(receipt.state ?? 'pending')}.`, 'It is tried again by itself.');
  };
  return {
    async write(batch) {
      if (batch.mode === 'append') {
        committed(await admitPageAppend(ctx, { slug: batch.slug, source_id: sourceId, text: batch.text, request_id: batch.id, region: 'truth' }));
        return;
      }
      // A page the owner deleted keeps its row for a while; the new page takes its place without the deleted text.
      const old = await engine.readPageSnapshot(batch.slug, { sourceId, includeDeleted: true });
      committed(await submitPageMutation(ctx, { operation: 'put_page', params: { slug: batch.slug, source_id: sourceId, content: batch.head + batch.text, request_id: batch.id,
        ...(old?.page.deleted_at ? { expected_revision: old.revision } : {}) } }));
    },
    async outcome(batch) {
      await initializeLocalPersistence(ctx);
      const row = await getWriteRequest(engine, await requestPrincipalForContext(ctx), batch.id);
      if (!row) return 'none';
      if (row.state === 'committed') return 'committed';
      return isTerminalWriteState(row.state) ? 'ended' : 'pending';
    },
    async page(slug) {
      const snapshot = await engine.readPageSnapshot(slug, { sourceId, includeDeleted: true });
      return !snapshot ? 'none' : snapshot.page.deleted_at ? 'deleted' : 'live';
    },
  };
}
