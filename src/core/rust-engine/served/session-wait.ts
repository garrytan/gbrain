/**
 * A whole read resent while its original is still running (served/requests.ts `wait`). It is not handed the original's
 * outcome: it waits for the original to end and is admitted again, under the authorization of that moment (review G6).
 *
 * While it waits it is a pending call of its connection, as a call being prepared is (review G8):
 *  - its id stays reserved in `preparing`, so a later frame with that id is refused as a duplicate (session-calls.ts);
 *  - a cancel frame or the connection's close aborts it: it comes off the running call and is never admitted, nor answered;
 *  - its own deadline, and the longest wait across every readmission of the frame (MAX_RUNNING_READ_WAIT_MS), end it
 *    `timeout` / `not_started` (it ran nothing, and a retry waits again), so a running call that never ends cannot keep it.
 */
import { ownerCallTimeout } from '../owner-ipc/routes.ts';

export const MAX_RUNNING_READ_WAIT_MS = 30_000;

/** When each waiting frame first began to wait; the same frame object is admitted again, so the bound spans readmissions. */
const FIRST_WAIT = new WeakMap<object, number>();

export function waitForRunningRead(w: {
  sent: Record<string, unknown>; id: number; member: string;
  entry: { settled: Promise<void>; detach: () => void };
  preparing: Map<number, AbortController>; closed: () => boolean;
  readmit: () => void; replyDirect: (id: number, member: string, error: unknown) => void;
}): void {
  const { sent, id, member, entry, preparing } = w;
  if (w.closed()) { entry.detach(); return; }
  const first = FIRST_WAIT.get(sent) ?? Date.now();
  FIRST_WAIT.set(sent, first);
  const deadlineAt = typeof sent.deadline_at === 'number' ? sent.deadline_at : Infinity;
  const until = Math.min(first + MAX_RUNNING_READ_WAIT_MS, deadlineAt);
  const abort = new AbortController();
  preparing.set(id, abort);
  const release = () => { clearTimeout(timer); entry.detach(); if (preparing.get(id) === abort) preparing.delete(id); };
  const timeOut = () => { release(); w.replyDirect(id, member, ownerCallTimeout(member, Date.now() - first, 'queued')); };
  const timer = setTimeout(() => { if (!abort.signal.aborted) timeOut(); }, Math.max(0, until - Date.now()));
  abort.signal.addEventListener('abort', release, { once: true }); // a cancel or the close: silent, as for a call being prepared
  void entry.settled.then(() => {
    if (abort.signal.aborted) return;
    if (Date.now() >= until) { timeOut(); return; }
    release(); // the id is reserved again by the readmitted frame's own queue entry, in the same turn
    w.readmit();
  });
}
