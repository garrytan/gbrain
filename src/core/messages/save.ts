/**
 * Adds the waiting messages of a queue to the pages of its account's source, through `connectors/saving.ts`.
 *
 * Text is only ever added, once for each request ID, so what the owner wrote on a page stays. A batch that fails stays in
 * the queue and is tried again after RETRY_MS, without an end. Batches of other days go on.
 *
 * The brain and this queue are two files, and either can be put back to an older copy. So the brain keeps how much of the
 * queue it has (`Saved`), which goes back with it:
 * - It has less than the queue thinks: each batch after that is asked about, and what the brain lost waits again.
 * - It has more, or another queue of this account wrote last: messages from before now may be on their page already, so
 *   they are compared with it. In doubt a message is there twice rather than not at all.
 * Both also keep which pages the owner removed (`gone`). What was on one stays off: the brain may have lost that he removed
 * it, and the queue may have lost that the messages were there. In that second case the older messages of such a day can't
 * be told apart, so none of them goes onto a page, and the owner sees from when to when (`possible_gap`).
 */
import { setImmediate as breathe } from 'node:timers/promises';
import { isValidTimeZone } from '../cycle/cycle-date.ts';
import { collectorStopOf, type CollectorRun, type TextAdded } from '../connectors/saving.ts';
import { compareReports, noteLost } from './gap.ts';
import { chatKey, hasMessageOf, messageBlocks, messageDay, messageLines, pageHead, sameMessage, speakerLabelOf } from './page.ts';
import { itemOf, whenFree, type Batch, type MessageQueue, type QueuedMessage } from './queue.ts';

const MINUTE = 60_000;
export const RETRY_MS: readonly number[] = [MINUTE, 5 * MINUTE, 15 * MINUTE, 60 * MINUTE];
/** The most text one addition carries, and the size at which a day goes on in a second page (`<day>-2`). */
export const BATCH_BYTES = 512 * 1024;
export const PAGE_BYTES = 1024 * 1024;
const READ_AT_ONCE = 1000;
/** Looking which pages are still there reads a line for each, so with more than MANY_PAGES it is done only every LOOK_MS. */
const MANY_PAGES = 500;
const LOOK_MS = 60 * MINUTE;

/** What the brain knows of the queues of an account: how many batches of each it has, which one wrote last, and the time of the collector's last good report. */
export interface Saved { last: string; queues: Record<string, number>; report: number | null; gone?: string[] }

export interface SaveOptions {
  timezone: string;
  /** Also save groups the owner has written nothing in. */
  allGroups?: boolean;
  /** What arrived before this time stays off the pages; `later`: everything does. */
  pagesFrom?: string | null;
  now?: () => number;
}

export interface SaveResult { saved: number; failed: number; unsaved: number }

const pathOf = (queue: MessageQueue, { day, part }: Pick<Batch, 'day' | 'part'>): string => `${queue.app}/${day}${part === 1 ? '' : `-${part}`}.md`;

/** A source's settings as its collector left them, so that `gbrain sync` saves like the server does. */
export function saveOptionsOf(settings: CollectorRun['source']['settings']): SaveOptions {
  const { timezone, groups, pages_from: from } = settings;
  return { pagesFrom: typeof from === 'string' ? from : null, timezone: typeof timezone === 'string' && isValidTimeZone(timezone) ? timezone : 'UTC', allGroups: groups === 'all' };
}

/** A run that is over, because its server has given the messages away or stops, changes nothing more in the queue. */
const write = <T>(run: CollectorRun, change: () => T): Promise<T> => whenFree(() => { run.signal.throwIfAborted(); return change(); });

export async function saveWaiting(queue: MessageQueue, run: CollectorRun, opts: SaveOptions): Promise<SaveResult> {
  const now = opts.now ?? Date.now;
  const result: SaveResult = { saved: 0, failed: 0, unsaved: 0 };
  const before = run.position<Saved>();
  const gone = await removedPages(queue, run, before, now());
  await reconcile(queue, run, before, gone, opts.timezone, now());
  const report = await write(run, () => compareReports(queue, before, now()));
  try {
    await write(run, () => queue.keepBack(queue.pagesFromHere(opts.pagesFrom ?? null)));
    if (opts.allGroups) await write(run, () => queue.releaseHeld());
    const planner = new Planner(queue, run, opts.timezone, gone);
    await saveDue(queue, run, now, result);
    for (let after: QueuedMessage | undefined; ;) {
      const rows = queue.waiting(READ_AT_ONCE, after);
      if (!rows.length) break;
      after = rows.at(-1);
      if (await planner.plan(rows, now())) await saveDue(queue, run, now, result);
    }
  } finally {
    await run.keep({ last: queue.queueId, queues: { ...before?.queues, [queue.queueId]: queue.seq }, report, gone: [...gone] } satisfies Saved);
  }
  if (queue.get('first_save')) await write(run, () => queue.set('first_save', null));
  result.unsaved = queue.unsavedCount();
  return result;
}

/** The pages the owner removed. Only while neither side is an older copy does a page that isn't there mean that he removed it. */
async function removedPages(queue: MessageQueue, run: CollectorRun, saved: Saved | null, now: number): Promise<ReadonlySet<string>> {
  const before = queue.removed();
  const gone = new Set([...before, ...saved?.gone ?? []]);
  const looked = JSON.parse(queue.get('looked') ?? 'null') as { at: number; pages: number } | null;
  const due = !looked || looked.pages <= MANY_PAGES || Math.abs(now - looked.at) >= LOOK_MS;
  if (due && saved?.last === queue.queueId && saved.queues[queue.queueId] === queue.seq) {
    const live = new Set<string>();
    for await (const { item } of run.items()) live.add(item);
    for (const page of queue.savedPages()) gone.add(itemOf(page));
    for (const item of gone) if (live.has(item)) gone.delete(item);
    if (looked || live.size > MANY_PAGES) await write(run, () => queue.set('looked', JSON.stringify({ at: now, pages: live.size })));
  }
  if (gone.size !== before.size || [...gone].some(item => !before.has(item))) await write(run, () => queue.setRemoved(gone));
  return gone;
}

/** Brings the queue in line with what the brain really has. */
async function reconcile(queue: MessageQueue, run: CollectorRun, saved: Saved | null, gone: ReadonlySet<string>, timezone: string, now: number): Promise<void> {
  const known = saved?.queues[queue.queueId] ?? 0;
  if (known > queue.seq || (!saved && !queue.get('first_save'))) {
    // This file is an older copy of itself, or the brain lost what it knew of it. What it saves from here on gets numbers of its own.
    await write(run, () => queue.tx(() => { queue.unsure(now); queue.renew(); }));
  } else if (saved && saved.last !== queue.queueId) await write(run, () => queue.tx(() => queue.unsure(now)));
  const from = Number(queue.get('asked_from') ?? 0);
  for (let seq = Math.max(from, known > queue.seq ? 0 : known); ;) {
    const batches = queue.savedAfter(seq, 200);
    if (!batches.length) return;
    for (const batch of batches) {
      seq = batch.seq;
      if (await run.outcome(batch.id) === 'committed') continue;
      if (batch.kept && gone.has(itemOf(batch))) continue;
      // A brain that was copied elsewhere may have the messages on the page and not know the request.
      if (batch.kept) { await write(run, () => queue.tx(() => { queue.compare(now); queue.reopen(batch.id); })); continue; }
      const page = await run.page(itemOf(batch));
      if (page === null || ![batch.first, batch.last].every(at => hasMessageOf(page, at, timezone))) await write(run, () => noteLost(queue, batch, now));
    }
  }
}

function ambiguousNames(queue: MessageQueue, chat: string): Set<string> {
  const people = new Map<string, Set<string>>();
  for (const { sender, name } of queue.peopleOf(chat)) {
    const label = speakerLabelOf(name);
    people.set(label, (people.get(label) ?? new Set()).add(sender));
  }
  return new Set([...people].filter(([, senders]) => senders.size > 1).map(([label]) => label));
}

/** Turns waiting messages into batches for their pages; a day with an unsaved batch waits for it. */
class Planner {
  private readonly open: ReadonlySet<string>;
  private readonly compareBefore: string;
  private readonly unsureBefore: string;
  /** What a day's pages have that this queue didn't put there: how often each message is left to be recognised. */
  private readonly strangers = new Map<string, Map<string, number>>();
  /** For each day with a page the owner removed, the part of the day it was. */
  private readonly gonePart = new Map<string, number>();
  /** The last page of a day that is there; what is on a page already counts as saved to it. */
  private readonly liveParts = new Map<string, number>();
  /** The last page of each day, for each chat asked about. */
  private readonly lastParts = new Map<string, Map<string, number>>();

  constructor(private readonly queue: MessageQueue, private readonly run: CollectorRun, private readonly timezone: string, private readonly gone: ReadonlySet<string>) {
    this.open = queue.openDays();
    this.compareBefore = queue.get('compare_before') ?? '';
    this.unsureBefore = queue.get('unsure_before') ?? '';
    for (const item of gone) { const [chat, date, part = '1'] = item.split('/'); this.gonePart.set(`${chat}/${date}`, Number(part)); }
  }

  async plan(rows: readonly QueuedMessage[], now: number): Promise<number> {
    const days = new Map<string, QueuedMessage[]>();
    for (const row of rows) {
      const id = `${row.message.chat}\u0000${messageDay(row.message, this.timezone)}`;
      const group = days.get(id);
      if (group) group.push(row); else days.set(id, [row]);
    }
    let planned = 0;
    for (const group of days.values()) {
      planned += await this.planDay(group, now);
      await breathe();
    }
    return planned;
  }

  private async planDay(group: readonly QueuedMessage[], now: number): Promise<number> {
    const { queue, timezone } = this;
    const { message: first } = group[0]!;
    const date = messageDay(first, timezone);
    const chat = await write(this.run, () => queue.chat(first.chat, { key: chatKey(queue.app, first.chat), group: first.group, name: group.map(r => r.message.chatName).filter(Boolean).at(-1) ?? null }));
    const day = `${chat.key}/${date}`;
    if (this.open.has(day)) return 0;
    const strangers = group.some(row => row.message.sentAt < this.compareBefore) ? await this.strangersOn(day, chat.group) : null;
    const ambiguous = ambiguousNames(queue, first.chat);
    const ordered = [...group].sort((a, b) => (a.message.sentAt < b.message.sentAt ? -1 : a.message.sentAt > b.message.sentAt ? 1 : a.id - b.id));
    const head = pageHead({ app: queue.app, key: chat.key, day: date, timezone, name: chat.name, group: chat.group });
    const gone = this.gonePart.get(day);
    return write(this.run, () => queue.tx(() => {
      let planned = 0;
      let text = '';
      let known = '';
      let taken: QueuedMessage[] = [];
      let off = '';
      const removed: QueuedMessage[] = [];
      const flush = () => {
        if (!taken.length) return;
        let { part, bytes } = queue.dayPart(day);
        if (!text) part = this.liveParts.get(day) ?? part;
        else {
          if (bytes && bytes + Buffer.byteLength(text, 'utf8') > PAGE_BYTES) part++;
          while (this.gone.has(itemOf({ day, part }))) part++;
        }
        queue.addBatch({ day, part, head, text, known, ids: taken.map(row => row.id), sent: { first: taken[0]!.message.sentAt, last: taken.at(-1)!.message.sentAt } }, now);
        planned++;
        text = ''; known = ''; taken = [];
      };
      for (const row of ordered) {
        const lines = `${messageLines(row.message, timezone, ambiguous, key => queue.sentAt(key))}\n`;
        const unsure = row.message.sentAt < this.unsureBefore;
        // The page may turn out to be removed: then the messages it may have had stay off, and the later ones go on beside it.
        if (taken.length && (Buffer.byteLength(text, 'utf8') + Buffer.byteLength(lines, 'utf8') > BATCH_BYTES || unsure !== taken.at(-1)!.message.sentAt < this.unsureBefore)) flush();
        const same = sameMessage(lines, chat.group);
        const there = row.message.sentAt < this.compareBefore ? strangers?.get(same) ?? 0 : 0;
        if (there > 0) { strangers!.set(same, there - 1); known += lines; }
        else if (unsure && gone !== undefined) { off += lines; removed.push(row); continue; }
        else text += lines;
        taken.push(row);
      }
      flush();
      if (removed.length) {
        const sent = { first: removed[0]!.message.sentAt, last: removed.at(-1)!.message.sentAt };
        queue.addBatch({ day, part: gone!, head, text: '', known: off, ids: removed.map(row => row.id), sent }, now);
        noteLost(queue, { first: Date.parse(sent.first), last: Date.parse(sent.last) }, now);
        planned++;
      }
      return planned;
    }));
  }

  private async strangersOn(day: string, group: boolean): Promise<Map<string, number>> {
    const before = this.strangers.get(day);
    if (before) return before;
    const counts = new Map<string, number>();
    const count = (text: string, by: number) => { for (const block of messageBlocks(text)) { const same = sameMessage(block, group); counts.set(same, (counts.get(same) ?? 0) + by); } };
    const last = await this.lastPart(day);
    for (let part = 1; ; part++) {
      const page = await this.run.page(itemOf({ day, part }));
      // A page the owner deleted leaves a gap, and the day goes on behind it.
      if (page === null) { if (part < last) { this.gonePart.set(day, part); continue; } break; }
      count(page, 1);
      this.liveParts.set(day, part);
      // Another copy of this queue may have gone on in a part this one doesn't know.
      if (part >= this.queue.dayPart(day).part) await write(this.run, () => this.queue.setDayPart(day, { part, bytes: Buffer.byteLength(page, 'utf8') }));
    }
    for (const text of this.queue.savedText(day)) count(text, -1);
    this.strangers.set(day, counts);
    return counts;
  }

  private async lastPart(day: string): Promise<number> {
    const chat = day.split('/')[0]!;
    let parts = this.lastParts.get(chat);
    if (!parts) {
      parts = new Map();
      for await (const { item } of this.run.items(chat)) {
        const [, date, part = '1'] = item.split('/');
        const of = `${chat}/${date}`;
        parts.set(of, Math.max(parts.get(of) ?? 0, Number(part)));
      }
      this.lastParts.set(chat, parts);
    }
    return parts.get(day) ?? 0;
  }
}

async function saveDue(queue: MessageQueue, run: CollectorRun, now: () => number, result: SaveResult): Promise<void> {
  const stuck = new Set<string>();
  for (const batch of queue.dueBatches(now())) {
    if (stuck.has(batch.day)) continue;
    if (await saveBatch(queue, run, batch, now)) result.saved++;
    else { result.failed++; stuck.add(batch.day); }
  }
}

/** Once the text of a batch is in, or is found to be in, the batch counts as saved. */
async function saveBatch(queue: MessageQueue, run: CollectorRun, batch: Batch, now: () => number): Promise<boolean> {
  const failed = (code: string, message: string) => write(run, () => queue.batchFailed(batch.id, { code, message }, now() + RETRY_MS[Math.min(batch.attempts, RETRY_MS.length - 1)]!, now()));
  const done = async () => { await write(run, () => queue.batchSaved(batch.id, now())); return true; };
  if (!batch.text) return done();
  await write(run, () => queue.startAttempt(batch.id));
  for (; ;) {
    let added: TextAdded;
    try {
      added = await run.addText({ item: itemOf(batch), path: pathOf(queue, batch), part: batch.day.split('/')[0], private: false, head: batch.head, text: batch.text, requestId: batch.id });
    } catch (error) {
      // A run that was only stopped says nothing about this batch. After anything else the next run begins with another one.
      if (!collectorStopOf(error, run.signal)) await failed(codeOf(error), error instanceof Error ? error.message : String(error));
      throw error;
    }
    switch (added.status) {
      case 'saved':
      case 'unchanged': return done();
      case 'deleted':
      case 'removed_by_owner':
        if (batch.lastSent >= (queue.get('unsure_before') ?? '')) break;
        await write(run, () => noteLost(queue, { first: Date.parse(batch.firstSent), last: Date.parse(batch.lastSent) }, now()));
        return done();
      case 'pending': await failed('pending', 'The brain has taken the messages and not put them on their page yet.'); return false;
      case 'refused':
        if (added.code !== 'path_taken') {
          await failed(added.code, added.message);
          if (await run.outcome(batch.id) === 'ended') await write(run, () => queue.resubmit(batch.id));
          return false;
        }
    }
    // The owner deleted that page, or something else is in its place: it stays as it is, and the day goes on in a page of its own.
    await write(run, () => queue.nextPart(batch));
    batch.part++;
  }
}

const codeOf = (error: unknown): string => { const { code } = error as { code?: unknown }; return typeof code === 'string' ? code : 'error'; };
