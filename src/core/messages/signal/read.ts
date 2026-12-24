/**
 * Turns the JSON lines signal-cli writes into messages. Everything a person sent becomes one: a kind this doesn't know is
 * saved as a line that says so, never skipped. Receipts, typing and Signal's own housekeeping give no message.
 */
import type { ChatMessage } from '../types.ts';
import type { MessageQueue } from '../queue.ts';
import { makeDirectory } from '../whatsapp/directory.ts';
import type { Directory as People } from '../whatsapp/read.ts';

/** Who is who; Signal says a person's number and ID together or not at all, so nothing has to be asked for. */
export type Directory = Pick<People, 'same' | 'name' | 'rename'> & { known(id: string): string };
export const signalDirectory = (queue: MessageQueue): Directory => ({ ...makeDirectory(queue), known: id => queue.resolve(id) });

interface Person { number?: string | null; uuid?: string | null }
interface Data {
  timestamp: number; message?: string | null; viewOnce?: boolean;
  isExpirationUpdate?: boolean; isEndSession?: boolean; isProfileKeyUpdate?: boolean; groupCallUpdate?: unknown; pinMessage?: unknown; unpinMessage?: unknown;
  groupInfo?: { groupId: string; groupName?: string | null; type?: string };
  attachments?: Array<{ contentType?: string | null; filename?: string | null; caption?: string | null; isVoiceNote?: boolean }>;
  mentions?: Array<Person & { start: number; length: number }>;
  reaction?: { emoji?: string | null; isRemove?: boolean };
  sticker?: unknown; payment?: { note?: string | null };
  contacts?: Array<{ name?: Record<string, string | null> | null; phone?: Array<{ value?: string | null }>; email?: Array<{ value?: string | null }>; organization?: string | null }>;
  pollCreate?: { question?: string | null; options?: string[] }; pollVote?: unknown; pollTerminate?: unknown;
  remoteDelete?: { targetTimestamp: number }; adminDelete?: { targetTimestamp: number };
}
interface Edit { targetSentTimestamp: number; dataMessage: Data }
interface Envelope {
  sourceNumber?: string | null; sourceUuid?: string | null; sourceName?: string | null; sourceDevice?: number | null; timestamp: number;
  dataMessage?: Data; editMessage?: Edit; callMessage?: { offerMessage?: unknown };
  syncMessage?: { sentMessage?: Data & { destinationNumber?: string | null; destinationUuid?: string | null; editMessage?: Edit } };
}
/** One line of `signal-cli -o json receive`. */
export interface SignalLine { account?: string | null; envelope?: Envelope; exception?: { message?: string | null; type?: string | null } }

const iso = (ms: number): string => new Date(ms).toISOString();
const words = (parts: Array<string | null | undefined>): string | null => parts.filter(Boolean).join('\n') || null;

/** The ID a person goes by here: the phone number when Signal shows it, else the account's ID. Learns that both are one. */
function personOf({ number, uuid }: Person, directory: Directory): string | null {
  if (number && uuid) directory.same(uuid, number);
  return directory.known(number || uuid || '') || null;
}

function attachmentOf({ contentType, filename, isVoiceNote }: NonNullable<Data['attachments']>[number], viewOnce: boolean | undefined): string {
  const kind = contentType?.split('/')[0];
  const word = isVoiceNote ? 'voice note' : kind === 'image' ? 'photo' : kind === 'video' ? 'video' : kind === 'audio' ? 'audio' : `document${filename ? `: ${filename}` : ''}`;
  return viewOnce ? `${word} to view once` : word;
}

function contactOf({ name, phone, email, organization }: NonNullable<Data['contacts']>[number]): string {
  const shown = name?.nickname || [name?.given, name?.middle, name?.family].filter(Boolean).join(' ') || organization || 'without a name';
  const ways = [...phone ?? [], ...email ?? []].map(way => way.value).filter(Boolean);
  return `contact: ${shown}${ways.length ? ` (${ways.join(', ')})` : ''}`;
}

/** The text with names where Signal only has a placeholder for the person mentioned. */
function textOf({ message, mentions }: Data, directory: Directory): string | null {
  let text = message ?? '';
  for (const mention of [...mentions ?? []].sort((a, b) => b.start - a.start)) {
    const id = personOf(mention, directory);
    text = `${text.slice(0, mention.start)}@${(id && directory.name(id)) || mention.number || 'someone'}${text.slice(mention.start + mention.length)}`;
  }
  return text || null;
}

/** What a message says, in words and one word per attachment; null when it is Signal's own housekeeping. */
export function contentOf(data: Data, directory: Directory): { text: string | null; attachments: string[] } | null {
  // Signal sends a text of more than 2 KB as a file too; signal-cli puts it in the text's place when it could fetch it.
  const files = (data.attachments ?? []).filter(file => file.contentType !== 'text/x-signal-plain');
  const cut = files.length < (data.attachments?.length ?? 0) && Buffer.byteLength(data.message ?? '') <= 2048;
  const attachments = [
    ...files.map(file => attachmentOf(file, data.viewOnce)),
    ...(cut ? ['the rest of a long text, which GBrain could not fetch'] : []),
    ...(data.viewOnce && !files.length ? ['photo or video to view once'] : []),
    ...(data.sticker ? ['sticker'] : []),
    ...(data.contacts ?? []).map(contactOf),
    ...(data.payment ? ['payment'] : []),
  ];
  const { reaction, pollCreate } = data;
  const text = words([
    textOf(data, directory),
    ...files.map(file => file.caption),
    data.payment?.note,
    reaction && (reaction.isRemove ? 'took a reaction back' : `reacted with ${reaction.emoji ?? 'a sticker'}`),
    ...(pollCreate ? [`Poll: ${pollCreate.question ?? ''}`, ...(pollCreate.options ?? []).map(option => `- ${option}`)] : []),
    data.pollVote ? 'voted in a poll' : null,
    data.pollTerminate ? 'ended a poll' : null,
  ]);
  if (text || attachments.length) return { text, attachments };
  const housekeeping = data.isExpirationUpdate || data.isEndSession || data.isProfileKeyUpdate || data.groupCallUpdate || data.pinMessage || data.unpinMessage || data.groupInfo?.type === 'UPDATE';
  return housekeeping ? null : { text: null, attachments: ['something GBrain can’t show yet'] };
}

/** Which message a line is about, the same however often and in whatever way it comes; null when it is about none. */
export function lineKey({ envelope }: SignalLine): string | null {
  const person = envelope?.sourceUuid || envelope?.sourceNumber;
  return envelope && person ? JSON.stringify([person, envelope.sourceDevice ?? null, envelope.timestamp]) : null;
}

/** A line that says a message came that could not be decrypted. One with a key that was used before is here already. */
export const isUnreadable = ({ exception }: SignalLine): boolean => !!exception && !/DuplicateMessage/.test(exception.type ?? '');

/** Reads one line. `gaveUp`: it could not be decrypted and won't come again, so its chat says that one is missing. */
export function readLine(line: SignalLine, directory: Directory, gaveUp = false): ChatMessage[] {
  const { envelope, account } = line;
  if (!envelope) return [];
  const source = { number: envelope.sourceNumber, uuid: envelope.sourceUuid };
  const sender = personOf(source, directory);
  if (sender && envelope.sourceName) directory.rename(sender, envelope.sourceName, true);
  const sent = envelope.syncMessage?.sentMessage;
  const edit = sent ? sent.editMessage : envelope.editMessage;
  const data = edit?.dataMessage ?? (sent ?? envelope.dataMessage);
  const own = !!sent || (!!sender && sender === account);
  const group = data?.groupInfo ?? sent?.groupInfo;
  const to = sent && !group ? { number: sent.destinationNumber, uuid: sent.destinationUuid } : null;
  const chat = group ? `group:${group.groupId}` : to ? personOf(to, directory) : sender;
  if (!chat) {
    if (!gaveUp && data && contentOf(data, directory)) throw new Error('a Signal message that does not say whose it is');
    return [];
  }
  if (group?.groupName) directory.rename(chat, group.groupName, true);
  const at = data?.timestamp || envelope.timestamp;
  const message: ChatMessage = {
    // Signal tells messages apart by who wrote them and when; one can go to several chats at once.
    key: JSON.stringify([own ? null : envelope.sourceUuid || envelope.sourceNumber, envelope.sourceDevice ?? null, group?.groupId ?? to?.uuid ?? to?.number ?? null, at]),
    chat, group: !!group, sentAt: iso(at), direction: own ? 'out' : 'in', sender: own ? null : sender,
    chatName: chat === account ? 'Note to Self' : directory.name(chat), senderName: own ? null : directory.name(sender!), text: null, attachments: [],
  };
  if (gaveUp) return [{ ...message, key: `${message.key}?`, attachments: ['a message Signal could not decrypt'] }];
  if (envelope.callMessage?.offerMessage) return [{ ...message, attachments: ['call'] }];
  if (!data) return [];
  const deleted = data.remoteDelete ?? data.adminDelete;
  if (deleted) return [{ ...message, change: { kind: 'deleted', sentAt: iso(deleted.targetTimestamp) } }];
  const content = contentOf(data, directory);
  if (edit) return [{ ...message, text: content?.text ?? null, attachments: content?.attachments ?? ['a change GBrain could not read'], change: { kind: 'edited', sentAt: iso(edit.targetSentTimestamp) } }];
  return content ? [{ ...message, ...content }] : [];
}
