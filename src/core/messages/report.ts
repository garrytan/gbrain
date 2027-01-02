/** What an owner should know about the chat apps linked on this machine, read from their own files: for `gbrain doctor`, and for the Rust engine, which doesn't collect them yet. */
import { gbrainPath } from '../config.ts';
import { connectionsHere, openQueue } from './queue.ts';
import { connectionName, messagePagesFromKey } from './source.ts';
import { isOn, messageConnection } from './status.ts';
import { MESSAGE_APPS, type Connection } from './types.ts';

/** How long past its last promise a collector is given to report, as its server gives it (collectors.ts). */
const LATE_MS = 5 * 60_000;
const count = (n: number): string => (n === 1 ? '1 message' : `${n} messages`);

/** `unread`: why the folder with their files could not be looked into, so that whoever asks goes on. */
function all(root: string): { connections: Connection[]; unread: string | null } {
  try { return { connections: MESSAGE_APPS.flatMap(app => connectionsHere(app, root)), unread: null }; } catch (error) {
    return { connections: [], unread: `GBrain can't look into ${root}, where the files of linked chat apps are (${error instanceof Error ? error.message : String(error)}).` };
  }
}

/** `linked`: the chat apps that are on. `problems`: what keeps a message from arriving or from its page, one line each. */
export function messagesReport(root: string = gbrainPath('messages'), now: number = Date.now()): { linked: string[]; problems: string[] } {
  const linked: string[] = [];
  const { connections, unread } = all(root);
  const problems: string[] = unread ? [`${unread} New messages may not be saved until it can.`] : [];
  for (const connection of connections) {
    const name = connectionName(connection);
    try {
      const queue = openQueue(connection, root);
      try {
        const row = messageConnection(queue);
        const on = isOn(queue);
        const kept = row.kept_back;
        const moved = queue.movedAt;
        if (on) linked.push(!kept ? name : moved ? `${name} (pages from ${moved} on, when this brain began to save it; ${count(kept.messages)} from before kept in the queue only. To put them on pages too, where everyone who may read that source finds them: gbrain config set ${messagePagesFromKey(row.app)} 2000-01-01T00:00:00Z)`
          : `${name} (${kept.until === 'later' ? 'no pages yet' : `pages from ${kept.until} on`}, because of ${messagePagesFromKey(row.app)}; ${count(kept.messages)} kept in the queue only)`);
        const waiting = row.unsaved_messages ? ` ${count(row.unsaved_messages)} received and not on a page yet.` : '';
        if (row.problem) problems.push(`${name}: ${row.problem.message} Since ${row.problem.since}.${waiting}`);
        else if (on && Date.parse(row.report_good_until!) + LATE_MS < now) problems.push(`${name}: nothing was collected since ${row.last_ok_at ?? row.report_good_until}. New messages arrive only while \`gbrain serve --http\` runs.${waiting}`);
        if (row.possible_gap) problems.push(`${name}: messages from ${row.possible_gap.from} to ${row.possible_gap.to} may be missing, because an older copy of this machine's files was put back.`);
      } finally { queue.close(); }
    } catch (error) { problems.push(`${name}: its file can't be read: ${error instanceof Error ? error.message : String(error)}`); }
  }
  return { linked, problems };
}

/** The line for a brain on the Rust engine with a chat app that is on; null without one. */
export function notCollectedOnRust(root: string = gbrainPath('messages')): string | null {
  const { connections, unread } = all(root);
  if (unread) return `${unread} If one is linked, its new messages are NOT saved while this brain is on the Rust engine.`;
  const on = connections.filter(connection => {
    try {
      const queue = openQueue(connection, root);
      try { return isOn(queue); } finally { queue.close(); }
    } catch { return true; } // silent-read-ok: a file that can't be read still belongs to a linked app
  }).map(connectionName);
  if (!on.length) return null;
  return `New messages from ${on.join(' and ')} are NOT saved while this brain is on the Rust engine: it doesn't collect chat apps yet. To collect again, go back with: gbrain engine back. What the app still has for this device then arrives.`;
}
