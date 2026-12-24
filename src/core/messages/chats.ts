/**
 * The chats and messages in an app's queue, for a program that shows them to the owner on his own machine
 * (`gbrain messages chats` and `read`). The queue keeps a message until 30 days after it is on its page, and one that
 * waits or is held back without an end; anything older is on the pages.
 */
import { KEEP_SAVED_DAYS, type MessageQueue } from './queue.ts';
import { Outbox, type Draft, type Outgoing } from './outbox.ts';
import { messageConnection, type MessageConnection } from './status.ts';
import type { ChatMessage } from './types.ts';
import { makeDirectory } from './whatsapp/directory.ts';

export interface ChatRow { chat: string; name: string | null; group: boolean; number: string | null; writable: boolean; last: Omit<MessageRow, 'key' | 'change' | 'send'> | null }
export interface MessageRow { key: string; at: string; direction: 'in' | 'out'; sender_name: string | null; text: string | null; attachments: string[]; change: ChatMessage['change'] | null; send: string | null }
export type Connection = Pick<MessageConnection, 'state' | 'problem' | 'report_good_until'>;
export interface ChatList { connection: Connection; chats: ChatRow[]; drafts: DraftRow[] }
export interface ChatPage { connection: Connection; chat: ChatRow; messages: MessageRow[]; sends: Outgoing[]; drafts: DraftRow[]; before: string | null }
export type DraftRow = Omit<Draft, 'at'> & { at: string } & Pick<ChatRow, 'name' | 'group' | 'number'>;

interface Stored { id: number; key: string; sent_at: string; body: string }

export class WrongCursor extends Error {}

const isGroup = (chat: string): boolean => chat.endsWith('@g.us');
const numberOf = (chat: string): string | null => (chat.endsWith('@s.whatsapp.net') ? `+${chat.split('@')[0]}` : null);
const connectionOf = (queue: MessageQueue): Connection => { const { state, problem, report_good_until } = messageConnection(queue); return { state, problem, report_good_until }; };

/** Every ID a chat goes by: messages that were saved before two of them were known to be one keep the old one. */
const idsOf = (queue: MessageQueue, chat: string): string[] => [chat, ...queue.db.query<{ alias: string }, [string]>('SELECT alias FROM aliases WHERE chat=?').all(chat).map(row => row.alias)];

function named(queue: MessageQueue, chat: string, fallback: string | null = null): Pick<ChatRow, 'name' | 'group' | 'number'> {
  return { name: makeDirectory(queue).name(chat) ?? fallback, group: isGroup(chat), number: numberOf(chat) };
}

function chatRow(queue: MessageQueue, outbox: Outbox, chat: string, last: ChatMessage | null): ChatRow {
  return { chat, ...named(queue, chat, last?.chatName ?? null), writable: outbox.writable(chat),
    last: last && { at: last.sentAt, direction: last.direction, sender_name: last.senderName, text: last.text, attachments: last.attachments } };
}

export function draftRow(queue: MessageQueue, { at, ...draft }: Draft): DraftRow {
  const chat = queue.resolve(draft.chat);
  return { ...draft, chat, at: new Date(at).toISOString(), ...named(queue, chat) };
}

/** The chats with the newest message first, and every open draft. */
export const listChats = (queue: MessageQueue, limit: number): ChatList => queue.tx(() => chatsNow(queue, limit));

function chatsNow(queue: MessageQueue, limit: number): ChatList {
  const outbox = new Outbox(queue);
  const newest = queue.db.query<{ chat: string; at: string }, [number]>(
    "SELECT coalesce(a.chat,m.chat) AS chat, max(m.at) AS at FROM (SELECT chat, max(sent_at) AS at FROM messages WHERE body<>'' GROUP BY chat) m LEFT JOIN aliases a ON a.alias=m.chat GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ?").all(limit);
  return {
    connection: connectionOf(queue),
    chats: newest.map(({ chat }) => chatRow(queue, outbox, chat, JSON.parse(stored(queue, idsOf(queue, chat), null, 1)[0]!.body) as ChatMessage)),
    drafts: outbox.openDrafts().map(draft => draftRow(queue, draft)),
  };
}

function stored(queue: MessageQueue, ids: readonly string[], before: { at: string; id: number } | null, limit: number): Stored[] {
  return queue.db.query<Stored, [string, string, number, number]>(
    "SELECT id,key,sent_at,body FROM messages WHERE body<>'' AND chat IN (SELECT value FROM json_each(?1)) AND (sent_at,id)<(?2,?3) ORDER BY sent_at DESC, id DESC LIMIT ?4")
    .all(JSON.stringify(ids), before?.at ?? '~', before?.id ?? 0, limit);
}

/** WhatsApp's own ID of a message, the last part of its key here. The line for a message that never could be decrypted has a "?" after its key. */
const wireIdOf = (key: string): string | undefined => (JSON.parse(key.replace(/\?$/, '')) as string[]).at(-1);

/** One page of a chat, newest message first, with what was sent there and the drafts for it. Each of them names the chat by `id`, as the caller does, whatever other ID it has by now. `before`: where the page before this one ends. */
export const readChat = (queue: MessageQueue, id: string, before: string | null, limit: number, now: number = Date.now()): ChatPage => queue.tx(() => pageNow(queue, id, before, limit, now));

function pageNow(queue: MessageQueue, id: string, before: string | null, limit: number, now: number): ChatPage {
  const outbox = new Outbox(queue);
  const chat = queue.resolve(id);
  const ids = idsOf(queue, chat);
  const place = before === null ? null : /^(\d{4}-[\d-]+T[\d:.]+Z)_(\d+)$/.exec(before);
  if (before !== null && !place) throw new WrongCursor('--before takes what "before" said in the last answer.');
  const rows = stored(queue, ids, place && { at: place[1]!, id: Number(place[2]) }, limit + 1);
  const page = rows.slice(0, limit);
  const sends = outbox.to(ids, now - KEEP_SAVED_DAYS * 86_400_000, now);
  const sentAs = new Map(sends.map(row => [row.wireId, row.id]));
  const newest = stored(queue, ids, null, 1)[0];
  const end = page.at(-1);
  return {
    connection: connectionOf(queue),
    chat: { ...chatRow(queue, outbox, chat, newest ? JSON.parse(newest.body) as ChatMessage : null), chat: id },
    messages: page.map(({ key, body }) => {
      const { sentAt, direction, senderName, text, attachments, change } = JSON.parse(body) as ChatMessage;
      return { key, at: sentAt, direction, sender_name: senderName, text, attachments, change: change ?? null, send: direction === 'out' ? sentAs.get(wireIdOf(key) ?? '') ?? null : null };
    }),
    sends: sends.map(row => ({ ...row, chat: id })),
    drafts: outbox.openDrafts(now).filter(draft => queue.resolve(draft.chat) === chat).map(draft => ({ ...draftRow(queue, draft), chat: id })),
    before: rows.length > limit && end ? `${end.sent_at}_${end.id}` : null,
  };
}
