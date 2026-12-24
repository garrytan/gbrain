/**
 * `gbrain messages`: shows the chats of a chat app this machine's gbrain server is linked to, sends one text or creates one
 * group there, and keeps drafts that agents leave for the owner.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { messagesDir, openQueue, type MessageQueue } from '../core/messages/queue.ts';
import { draftRow, listChats, readChat, WrongCursor } from '../core/messages/chats.ts';
import { NEW_GROUP, NO_CONNECTION_NOW, NotSent, Outbox, TAKE_WITHIN_MS, type Outgoing } from '../core/messages/outbox.ts';
import { isOn } from '../core/messages/status.ts';

const HELP = `Usage: gbrain messages send whatsapp --to <phone number or chat ID> --text-file <file> --id <your ID> [--draft <draft ID> [--edited]] [--json]
       gbrain messages group whatsapp --name <name> --member <phone number> [--member …] --id <your ID> [--json]
       gbrain messages show whatsapp --id <your ID> [--json]
       gbrain messages cancel whatsapp --id <your ID> [--json]
       gbrain messages draft whatsapp --to <phone number or chat ID> --text-file <file> --id <draft ID> [--by <name>] [--json]
       gbrain messages decline whatsapp --draft <draft ID> [--json]
       gbrain messages chats whatsapp [--limit <n>] [--json]
       gbrain messages read whatsapp --chat <chat ID> [--before <cursor>] [--limit <n>] [--json]

Sends the text of the file, exactly as it is, through the WhatsApp account linked to the gbrain server on this machine.
gbrain sends nothing by itself: only what this command names. "group" creates one group with these people and writes
nothing in it; "chat" in its result is the group's chat ID. "show" says what became of a message or a group: whether it
was sent, delivered and read, or created. "cancel" makes an ID unusable, so that nothing goes out under it any more.

"draft" leaves a text for the owner to send, and sends nothing; the same ID again changes it. "send --draft" sends it only
if it is still open and still has exactly this recipient and text. "decline" closes it. "chats" and "read" show what the
server has collected in about the last 30 days; older messages are on the pages.

A message goes into a group only once the owner has written there, or when he created the group with this command.

For agents: before "send", show the owner the exact text and who gets it, and run it only once he has approved exactly
that; before "group", the exact name and people. Ask again if anything changes, and use a new --id for each approval.
What he wrote himself, word for word, for a person he named needs no extra question. gbrain can't check this for you.
Where the owner has an app that shows drafts, leave one with "draft" instead.

  --to         a phone number with its country code (+15550001111), or a chat ID (…@g.us for a group)
  --text-file  the message; "-" reads it from standard input
  --name       the group's name, up to 100 characters
  --member     a phone number with its country code; once for each person
  --id         your own ID for this message or group. The same ID never sends or creates twice: it returns what became of
               the first one
  --draft      the draft this message comes from; a draft gives one message at most
  --edited     the owner changed the draft's text himself; the recipient still has to be the same
  --by         who wrote the draft
  --chat       a chat ID from "chats"
  --before     "before" from the last answer, for older messages
  --limit      how many chats or messages, at most 500 (50 unless you say)
  --json       print the result as JSON

Exit code 0: sent, or created. 1: not. 3: it may have been; look in WhatsApp before you try again.
`;
/** Longer than the collector waits for WhatsApp's answer. */
const RESULT_WITHIN_MS = 120_000;
const WHAT = ['send', 'group', 'show', 'cancel', 'draft', 'decline', 'chats', 'read'];
const NOT_CONNECTED = 'WhatsApp is not connected.';

/** WhatsApp's ID of a phone number, or the chat ID as it is; null when it is neither. */
export function chatOf(to: string): string | null {
  if (/^[\d-]+@g\.us$|^\d+@(s\.whatsapp\.net|lid)$/.test(to)) return to;
  const digits = to.replace(/[\s().-]/g, '').replace(/^(\+|00)/, '');
  return /^[1-9]\d{7,14}$/.test(digits) ? `${digits}@s.whatsapp.net` : null;
}

/** Goes up when a program that reads these answers has to change. */
const API = 1;
const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());
const result = (row: Pick<Outgoing, 'id' | 'chat' | 'state' | 'message' | 'code' | 'draft' | 'deliveredAt' | 'readAt'> & Partial<Pick<Outgoing, 'to' | 'text' | 'members'>> & { at: number | null }) =>
  ({ api: API, id: row.id, ...(row.members ? { group: row.text, members: row.members.map(person => `+${person.split('@')[0]}`), chat: row.to && row.to !== NEW_GROUP ? row.to : null } : { chat: row.chat }), state: row.state, message: row.message, code: row.code, draft: row.draft, at: iso(row.at), delivered_at: iso(row.deliveredAt), read_at: iso(row.readAt) });
const inWords = (state: Outgoing['state'], message: string | null, row: Outgoing | null) => (state !== 'sent' ? message ?? 'Not sent yet.' : row?.members ? `Created: ${row.to}. ${message ?? ''}`.trim() : row?.readAt ? 'Sent and read.' : row?.deliveredAt ? 'Sent and delivered.' : message ?? 'Sent.');
const exitCode = (state: Outgoing['state']) => (state === 'sent' ? 0 : state === 'failed' ? 1 : 3);

interface Values { id?: string; to?: string; 'text-file'?: string; draft?: string; edited?: boolean; by?: string; chat?: string; before?: string; limit?: string; name?: string; member?: string[]; json?: boolean }
interface Io { root?: string; print?: (line: string) => void; stdin?: () => Promise<string>; times?: { take: number; result: number; look: number } }
class Usage extends Error {}

const need = (value: string | undefined, option: string): string => { if (!value?.trim()) throw new Usage(`${option} is needed.`); return value; };
const recipient = (to: string | undefined): string => { const chat = chatOf(to?.trim() ?? ''); if (!chat) throw new Usage('--to needs a phone number with its country code, or a chat ID.'); return chat; };
async function textOf(file: string, io: Io): Promise<string> {
  const text = file === '-' ? await (io.stdin ?? (() => Bun.stdin.text()))() : readFileSync(file, 'utf8');
  if (!text.trim()) throw new Usage('The message is empty.');
  return text;
}
function limitOf(value: string | undefined): number {
  const limit = Number(value ?? 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Usage('--limit is a number from 1 to 500.');
  return limit;
}

/** Everything that only reads or writes the queue's file; null when `what` is a send or a new group. The number is the exit code. */
async function local(what: string, values: Values, queue: MessageQueue | null, io: Io): Promise<{ exit: number; answer: object; words: string } | null> {
  const outcome = (row: Outgoing) => ({ exit: exitCode(row.state), answer: result(row), words: inWords(row.state, row.message, row) });
  const outbox = queue && new Outbox(queue);
  if (what === 'show') {
    const id = need(values.id, '--id');
    const row = outbox?.get(id);
    return row ? outcome(row) : { exit: 1, answer: { api: API, id, state: 'none' }, words: `No message has the ID "${id}", so nothing was sent under it.` };
  }
  if (what === 'chats') {
    const limit = limitOf(values.limit);
    const list = queue ? listChats(queue, limit) : { connection: { state: 'off', problem: null, report_good_until: null }, chats: [], drafts: [] };
    return { exit: 0, answer: { api: API, ...list }, words: list.chats.map(chat => `${chat.last?.at ?? ''}  ${chat.chat}  ${chat.name ?? chat.number ?? ''}`).join('\n') || 'No messages have been collected yet.' };
  }
  if (what === 'read') {
    const chat = need(values.chat, '--chat').trim();
    const limit = limitOf(values.limit);
    if (!queue) return { exit: 1, answer: { api: API, state: 'failed', code: 'not_connected', message: NOT_CONNECTED }, words: NOT_CONNECTED };
    const { sends, ...page } = readChat(queue, chatOf(chat) ?? chat, values.before ?? null, limit);
    return { exit: 0, answer: { api: API, ...page, sends: sends.map(row => ({ ...result(row), text: row.text })) },
      words: page.messages.map(m => `${m.at}  ${m.direction === 'out' ? 'you' : m.sender_name ?? '?'}: ${[m.text, ...m.attachments.map(name => `[${name}]`)].filter(Boolean).join(' ')}`).reverse().join('\n') || 'No messages here.' };
  }
  if (what === 'draft') {
    const draft = { id: need(values.id, '--id'), chat: recipient(values.to), text: await textOf(need(values['text-file'], '--text-file'), io), by: values.by?.trim() || null };
    if (!queue || !isOn(queue)) throw new NotSent('not_connected', NOT_CONNECTED);
    return { exit: 0, answer: { api: API, draft: draftRow(queue, outbox!.leaveDraft(draft)) }, words: 'The draft waits for the owner. Nothing was sent.' };
  }
  if (what === 'decline') {
    const id = need(values.draft, '--draft');
    if (!queue) throw new NotSent('draft_closed', 'There is no draft with this ID.');
    return { exit: 0, answer: { api: API, draft: draftRow(queue, outbox!.decline(id)) }, words: 'The draft is closed. Nothing was sent.' };
  }
  if (what === 'cancel') {
    const id = need(values.id, '--id');
    if (!outbox) return { exit: 1, answer: { api: API, id, state: 'failed', code: 'not_connected', message: NOT_CONNECTED }, words: NOT_CONNECTED };
    return outcome(outbox.cancel(id));
  }
  return null;
}

export async function runMessages(args: string[], io: Io = {}): Promise<number> {
  const print = io.print ?? (line => console.log(line));
  const times = io.times ?? { take: TAKE_WITHIN_MS, result: RESULT_WITHIN_MS, look: 250 };
  if (!args.length || args[0] === 'help' || args.includes('--help') || args.includes('-h')) { print(HELP); return args.length ? 0 : 2; }
  const wrong = (why: string) => { console.error(`${why}\n\n${HELP}`); return 2; };
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: { to: { type: 'string' }, 'text-file': { type: 'string' }, id: { type: 'string' }, name: { type: 'string' }, member: { type: 'string', multiple: true }, json: { type: 'boolean' }, draft: { type: 'string' }, edited: { type: 'boolean' }, by: { type: 'string' }, chat: { type: 'string' }, before: { type: 'string' }, limit: { type: 'string' } } });
  } catch (error) { return wrong(error instanceof Error ? error.message : String(error)); }
  const { values, positionals } = parsed;
  const [what, app] = positionals;
  if (positionals.length !== 2 || app !== 'whatsapp' || !WHAT.includes(what!)) return wrong(`Only ${WHAT.join(', ')} are possible, each with "whatsapp".`);
  const exists = existsSync(join(messagesDir('whatsapp', io.root), 'queue.sqlite'));
  const queue = exists ? openQueue('whatsapp', io.root) : null;
  const failed = (error: unknown) => {
    if (error instanceof Usage || error instanceof WrongCursor) return wrong(error.message);
    if (!(error instanceof NotSent)) throw error;
    print(values.json ? JSON.stringify({ api: API, id: values.id ?? values.draft ?? null, state: 'failed', code: error.code, message: error.message }) : error.message);
    return 1;
  };
  try {
    const answer = await local(what!, values, queue, io);
    if (!answer) return await send(what === 'group', values, queue, { ...io, print, times });
    print(values.json ? JSON.stringify(answer.answer) : answer.words);
    return answer.exit;
  } catch (error) { return failed(error); } finally { queue?.close(); }
}

/** Sends one text or creates one group, and waits for what becomes of it. */
async function send(group: boolean, values: Values, queue: MessageQueue | null, io: Io & Required<Pick<Io, 'print' | 'times'>>): Promise<number> {
  let chat = NEW_GROUP;
  let text = values.name?.trim() ?? '';
  let members: string[] | null = null;
  if (group) {
    const people = (values.member ?? []).map(person => chatOf(person.trim()));
    if (!text || text.length > 100) throw new Usage('--name needs the group\'s name, up to 100 characters.');
    if (!people.length || people.some(person => !person?.endsWith('@s.whatsapp.net'))) throw new Usage('--member needs a phone number with its country code, once for each person.');
    members = [...new Set(people as string[])];
  } else chat = recipient(values.to);
  const id = need(values.id, '--id');
  if (values.edited && !values.draft) throw new Usage('--edited only goes with --draft.');
  if (!members) text = await textOf(need(values['text-file'], '--text-file'), io);

  const tell = (state: Outgoing['state'], message: string | null, code: Outgoing['code'], row: Outgoing | null = null) => {
    io.print(values.json ? JSON.stringify(result({ ...(row ?? { at: null, deliveredAt: null, readAt: null, draft: values.draft ?? null, text, members }), id, chat, state, message, code })) : inWords(state, message, row));
    return exitCode(state);
  };
  if (!queue) return tell('failed', NOT_CONNECTED, 'not_connected');
  const outbox = new Outbox(queue);
  if (!outbox.get(id) && !isOn(queue)) return tell('failed', NOT_CONNECTED, 'not_connected');
  let row: Outgoing;
  try { row = members ? outbox.addGroup(id, text, members) : outbox.send(id, chat, text, values.draft ? { draft: values.draft, edited: !!values.edited } : null); } catch (error) {
    if (error instanceof NotSent) return tell('failed', error.message, error.code);
    throw error;
  }
  // Not the wall clock, which can be set back while this waits.
  const started = performance.now();
  while (row.state === 'waiting' || row.state === 'sending') {
    const waited = performance.now() - started;
    if (row.state === 'waiting' && waited >= io.times.take) outbox.withdraw(row.id, NO_CONNECTION_NOW);
    else if (waited >= io.times.result) return tell('unknown', 'WhatsApp has not answered. Look at the chat before you send it again.', null, row);
    else await Bun.sleep(io.times.look);
    row = outbox.get(row.id)!;
  }
  return tell(row.state, row.message, row.code, row);
}
