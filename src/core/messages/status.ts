/**
 * What each collector did, written by the collector itself: a row per run with its result and reason, and a promise of
 * when it will report next. A collector that dies keeps no promise, so its last "working" runs out by itself.
 * `messageConnection` turns the record into the row GHome shows (`GET /admin/api/v1/message-connections`).
 */
import { noteReport, possibleGap } from './gap.ts';
import type { MessageQueue } from './queue.ts';
import type { Connection, MessageApp } from './types.ts';

export type MessageState = 'off' | 'working' | 'failing' | 'needs_you';

export interface MessageConnection {
  /** The app, or `<app>:<name>` for another number. */
  id: Connection;
  app: MessageApp;
  state: MessageState;
  account_label: string | null;
  last_message_at: string | null;
  last_ok_at: string | null;
  report_good_until: string | null;
  off_since: string | null;
  unsaved_messages: number;
  /** Groups the owner has written nothing in; their messages stay in the queue until he does (`messages.<app>.groups`). */
  held_groups: number;
  /** Messages that arrived before the time the owner chose for the pages to begin (`messages.<app>.pages_from`); they stay in the queue. */
  kept_back: { until: string; messages: number } | null;
  /** Messages of those groups may be missing from this time, because the machine was put back to an older copy. */
  possible_gap: { from: string; to: string } | null;
  problem: { code: string; message: string; since: string } | null;
}

/** Problems that only the owner can end; anything else GBrain retries by itself. */
const OWNER_PROBLEMS: ReadonlySet<string> = new Set(['logged_out', 'login_outdated', 'full_disk_access', 'mac_locked_out', 'other_brain', 'not_linked_here', 'turned_away']);

const iso = (ms: number | string | null | undefined): string | null => (ms === null || ms === undefined ? null : new Date(Number(ms)).toISOString());

export type RunResult = { ok: true; received: number } | { ok: false; code: string; message: string; received?: number };

export function turnOn(queue: MessageQueue, account: string | null, now: number = Date.now()): void {
  queue.tx(() => {
    queue.set('on', '1');
    queue.set('linking', null);
    queue.set('off_since', null);
    queue.set('on_since', String(now));
    if (account !== null) queue.set('account_label', account);
    queue.set('good_until', null);
    queue.set('problem', null);
  });
}

export function turnOff(queue: MessageQueue, now: number = Date.now()): void {
  queue.tx(() => {
    queue.set('on', null);
    queue.set('linking', null);
    queue.set('off_since', String(now));
    queue.set('good_until', null);
    queue.set('problem', null);
  });
}

export const isOn = (queue: MessageQueue): boolean => queue.get('on') === '1';

/**
 * A new link is being made, also while the app is on because its old link was ended: a login on disk is unfinished until
 * `turnOn` or `turnOff`, maybe another account's, and nothing is collected with it.
 */
export const startLinking = (queue: MessageQueue): void => queue.set('linking', '1');
export const isLinked = (queue: MessageQueue): boolean => isOn(queue) && queue.get('linking') === null;

export function startRun(queue: MessageQueue, now: number = Date.now()): number {
  return Number(queue.db.query('INSERT INTO runs(started_at) VALUES(?)').run(now).lastInsertRowid);
}

/** Ends a run with what happened. `goodForMs`: how long until the next report is due at the latest. */
export function finishRun(queue: MessageQueue, run: number, result: RunResult, goodForMs: number, now: number = Date.now()): void {
  queue.tx(() => {
    queue.db.query('UPDATE runs SET finished_at=?, ok=?, code=?, message=?, received=? WHERE id=?')
      .run(now, result.ok ? 1 : 0, result.ok ? null : result.code, result.ok ? null : result.message, result.received ?? 0, run);
    queue.set('good_until', String(now + goodForMs));
    if (result.ok) {
      noteReport(queue, now);
      queue.set('last_ok_at', String(now));
      queue.set('problem', null);
      return;
    }
    const before = queue.get('problem');
    const prior = before ? JSON.parse(before) as { code: string; since: number } : null;
    queue.set('problem', JSON.stringify({ code: result.code, message: result.message, since: prior?.code === result.code ? prior.since : now }));
  });
}

export function messageConnection(queue: MessageQueue): MessageConnection {
  const on = isOn(queue);
  const own = queue.get('problem');
  const collecting = own ? JSON.parse(own) as { code: string; message: string; since: number } : null;
  const saving = queue.saveProblem();
  // Also once it is off: what has arrived still has to reach its pages.
  const until = queue.pagesFrom;
  const problem = collecting ?? (saving && { code: 'save_failed', message: saving.message, since: saving.since });
  return {
    id: queue.connection,
    app: queue.app,
    state: !on ? 'off' : !problem ? 'working' : OWNER_PROBLEMS.has(problem.code) ? 'needs_you' : 'failing',
    account_label: queue.get('account_label'),
    last_message_at: queue.newestSentAt(),
    last_ok_at: iso(queue.get('last_ok_at')),
    report_good_until: on ? iso(queue.get('good_until') ?? queue.get('on_since')) : null,
    off_since: iso(queue.get('off_since')),
    unsaved_messages: queue.unsavedCount(),
    held_groups: queue.heldGroups(),
    kept_back: until === null ? null : { until, messages: queue.keptBack() },
    possible_gap: possibleGap(queue),
    problem: problem && { code: problem.code, message: problem.message, since: iso(problem.since)! },
  };
}
