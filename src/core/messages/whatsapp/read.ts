/**
 * Turns what WhatsApp sent into messages. Everything a person sent becomes one: a kind this doesn't know is saved as a
 * line that says so, never skipped. Only WhatsApp's own housekeeping (keys, settings, receipts) gives no message.
 */
import { nameWithTail } from '../page.ts';
import { HISTORY_UNREAD } from '../queue.ts';
import type { ChatMessage } from '../types.ts';

export interface MessageKey { remoteJid?: string | null; remoteJidAlt?: string | null; fromMe?: boolean | null; id?: string | null; participant?: string | null; participantAlt?: string | null }
export interface WireMessage { key: MessageKey; message?: Record<string, any> | null; messageTimestamp?: unknown; pushName?: string | null; participant?: string | null; messageStubType?: unknown; messageStubParameters?: unknown }
export interface Stanza { tag: string; attrs: Record<string, string>; content?: unknown }

/** The parts of Baileys this file uses. */
export interface BaileysRead {
  proto: { Message: { decode(bytes: Uint8Array): Record<string, any>; encode(message: Record<string, any>): { finish(): Uint8Array }; ProtocolMessage: { Type: Record<string, number> } }; WebMessageInfo: { decode(bytes: Uint8Array): WireMessage } };
  decodeMessageNode(stanza: Stanza, meId: string, meLid: string): { fullMessage: WireMessage };
  unpadRandomMax16(bytes: Uint8Array): Uint8Array;
  unwrapDeviceSentMessage(message: Record<string, any>): Record<string, any>;
  cleanMessage(message: WireMessage, meId: string, meLid: string): void;
  normalizeMessageContent(message: Record<string, any> | null | undefined): Record<string, any> | undefined;
  toNumber(value: unknown): number;
  jidNormalizedUser(jid: string | null | undefined): string;
  downloadAndProcessHistorySyncNotification(notification: unknown, options: unknown): Promise<{ messages: WireMessage[]; contacts: Array<{ id: string; name?: string; notify?: string }>; lidPnMappings: Array<{ lid: string; pn: string }> }>;
}

export interface Directory {
  /** Records that a hidden ID and a phone number are one person. */
  same(lid: string, pn: string): void;
  /** The phone number's ID when it's known, else the ID itself. */
  known(id: string): Promise<string> | string;
  /** The name of a chat or a person, as saved by the owner, else as they call themselves. */
  name(id: string): string | null;
  /** Whether the owner saved that name himself. */
  isSaved(id: string): boolean;
  /** The other IDs of a chat or a person. */
  others(id: string): string[];
  rename(id: string, name: string, savedByOwner: boolean): void;
  /** When a message that is already here was sent. */
  sentAt(key: string): string | null;
}

export const isGroup = (id: string) => id.endsWith('@g.us');
const isLid = (id: string) => id.endsWith('@lid') || id.endsWith('@hosted.lid');
const isPhone = (id: string) => id.endsWith('@s.whatsapp.net') || id.endsWith('@hosted');
/** Status posts and channels are no conversations; the collector never asks for them either. */
export const isIgnoredChat = (id: string | null | undefined): boolean => !id || id === 'status@broadcast' || id.endsWith('@newsletter');

/** The parts as they were written, one below the other. */
const words = (parts: Array<string | null | undefined>): string | null => parts.filter(Boolean).join('\n') || null;

const MEDIA: Readonly<Record<string, string>> = { imageMessage: 'photo', videoMessage: 'video', ptvMessage: 'video note', documentMessage: 'document', stickerMessage: 'sticker', stickerPackMessage: 'sticker pack',
  albumMessage: 'album', liveLocationMessage: 'live location', locationMessage: 'location', contactMessage: 'contact', contactsArrayMessage: 'contacts', callLogMesssage: 'call', call: 'call' };

/** Keys and context that come along with a message and say nothing themselves. */
const KEYS_ONLY: ReadonlySet<string> = new Set(['messageContextInfo', 'senderKeyDistributionMessage', 'fastRatchetKeySenderKeyDistributionMessage']);
/** Kinds with buttons or lists: `allSaid` finds all their words. */
const WHOLE: ReadonlySet<string> = new Set(['buttonsMessage', 'templateMessage', 'interactiveMessage', 'interactiveResponseMessage', 'listMessage', 'highlyStructuredMessage']);
const SAID = /(text|title|caption|description|name|conversation|message|body|footer|note|comment)$/i;

/** Every text a person would read in a message of many parts, in its order, and one word per attachment. */
function allSaid(part: unknown, found: { text: string[]; attachments: string[] }): void {
  if (Array.isArray(part)) { for (const item of part) allSaid(item, found); return; }
  if (typeof part !== 'object' || part === null || part instanceof Uint8Array) return;
  for (const [name, value] of Object.entries(part)) {
    // The message this one answers is somebody else's text, and a native button's `name` is only its kind.
    if (name === 'contextInfo' || (name === 'name' && 'buttonParamsJson' in part)) continue;
    if (/ParamsJson$/i.test(name) && typeof value === 'string') {
      try { allSaid(JSON.parse(value), found); } catch { /* not for reading */ }
    } else if (typeof value === 'string') { if (value && SAID.test(name)) found.text.push(value); }
    else {
      if (Object.hasOwn(MEDIA, name) && value) found.attachments.push(MEDIA[name]!);
      allSaid(value, found);
    }
  }
}

/** A shared contact with the numbers and addresses on its card. */
function contactOf({ displayName, vcard }: { displayName?: string; vcard?: string }): string {
  const ways = [...(vcard ?? '').matchAll(/^(?:item\d+\.)?(?:TEL|EMAIL)[^:\r\n]*:([^\r\n]+)/gim)].map(found => found[1]!.trim());
  return `${displayName || 'without a name'}${ways.length ? ` (${ways.join(', ')})` : ''}`;
}

/** What a message says, in words and one word per attachment; null when it is WhatsApp's own housekeeping. */
export function contentOf(raw: Record<string, any> | null | undefined, baileys: BaileysRead): Pick<ChatMessage, 'text' | 'attachments' | 'sign'> | null {
  const content = baileys.normalizeMessageContent(raw);
  const type = content && Object.keys(content).find(name => !KEYS_ONLY.has(name) && content[name] !== null && content[name] !== undefined);
  if (!content || !type) return null;
  const body = content[type];
  if (type === 'conversation') return { text: body, attachments: [] };
  switch (type) {
    case 'protocolMessage':
    case 'keepInChatMessage':
    case 'pinInChatMessage':
    case 'encReactionMessage':
    case 'deviceSentMessage': return null;
    case 'extendedTextMessage': return { text: body.text || null, attachments: [] };
    case 'audioMessage': return { text: null, attachments: [body.ptt ? 'voice note' : 'audio'] };
    case 'documentMessage': return { text: words([body.caption]), attachments: [`document${body.fileName ? `: ${body.fileName}` : ''}`] };
    case 'reactionMessage': return { text: body.text ? `reacted with ${body.text}` : 'took a reaction back', attachments: [], sign: true };
    case 'contactMessage': return { text: null, attachments: [`contact: ${contactOf(body)}`] };
    case 'contactsArrayMessage': return { text: null, attachments: [`contacts: ${(body.contacts ?? []).map(contactOf).join(', ')}`] };
    case 'locationMessage':
    case 'liveLocationMessage': return { text: words([body.name, body.address, body.caption, body.comment]), attachments: [`${MEDIA[type]}: ${body.degreesLatitude}, ${body.degreesLongitude}`] };
    case 'pollCreationMessage':
    case 'pollCreationMessageV2':
    case 'pollCreationMessageV3': return { text: words([`Poll: ${body.name ?? ''}`, ...(body.options ?? []).map((o: any) => `- ${o.optionName}`)]), attachments: [] };
    case 'pollUpdateMessage': return { text: 'voted in a poll', attachments: [], sign: true };
    case 'eventMessage': {
      const [starts, ends] = [body.startTime, body.endTime].map(at => { const seconds = baileys.toNumber(at); return seconds > 0 ? `${new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC` : null; });
      return { text: words([`${body.isCanceled ? 'Cancelled event' : 'Event'}: ${body.name ?? ''}`, starts && `When: ${starts}${ends ? ` to ${ends}` : ''}`, body.description, body.location?.name, body.joinLink]), attachments: [] };
    }
    case 'groupInviteMessage': return { text: words([`Invitation to the group ${body.groupName ?? ''}`, body.caption]), attachments: [] };
    case 'buttonsResponseMessage': return { text: words([body.selectedDisplayText]), attachments: [] };
    case 'listResponseMessage': return { text: words([body.title, body.description]), attachments: [] };
    case 'templateButtonReplyMessage': return { text: words([body.selectedDisplayText]), attachments: [] };
    default: {
      if (MEDIA[type]) return { text: words([body.caption, body.text]), attachments: [MEDIA[type]] };
      const found = { text: [] as string[], attachments: [] as string[] };
      allSaid(body, found);
      if (!WHOLE.has(type)) found.attachments.push(`something GBrain can't show yet (${type.replace(/Message(V\d)?$/, '')})`);
      return { text: words(found.text), attachments: found.attachments };
    }
  }
}

const iso = (seconds: number, fallback: number): string => new Date(seconds > 0 ? seconds * 1000 : fallback).toISOString();

/** The key a message has in the queue: the same however WhatsApp names the chat and the sender. */
const queueKey = (chat: string, sender: string | null, id: string): string => JSON.stringify([chat, sender, id]);
/** The keys it has if it came while the chat or the sender was only known by another ID. */
function otherKeys(chat: string, sender: string | null, id: string, directory: Directory): string[] {
  if (chat === sender) return directory.others(chat).map(other => queueKey(other, other, id));
  const senders = sender ? [sender, ...directory.others(sender)] : [null];
  return [chat, ...directory.others(chat)].flatMap(c => senders.map(s => queueKey(c, s, id))).slice(1);
}

/** The message a reply or a reaction is about. `mine`: whether the owner wrote it, where WhatsApp says so. */
function answeredBy(content: Record<string, any> | null | undefined): { id: string; author: string | null; mine?: boolean } | null {
  const reacted = content?.reactionMessage?.key;
  if (reacted?.id) return { id: reacted.id, author: reacted.participant ?? null, ...(reacted.fromMe ? { mine: true } : {}) };
  for (const part of Object.values(content ?? {})) {
    const { stanzaId, participant } = (part as { contextInfo?: { stanzaId?: string; participant?: string } } | null)?.contextInfo ?? {};
    if (stanzaId && participant) return { id: stanzaId, author: participant };
  }
  return null;
}

/** Learns from a message that a hidden ID and a phone number are one person. */
export function samePeople(id: string, alt: string, directory: Directory): void {
  if (isLid(id) && isPhone(alt)) directory.same(id, alt);
  else if (isPhone(id) && isLid(alt)) directory.same(alt, id);
}

export async function toMessages(wire: WireMessage, directory: Directory, baileys: BaileysRead, receivedAt: number, me: readonly string[] = []): Promise<ChatMessage[]> {
  const { key } = wire;
  const normal = (id: string | null | undefined) => (id ? baileys.jidNormalizedUser(id) : '');
  let chat = normal(key.remoteJid);
  if (isIgnoredChat(chat) || !key.id) return [];
  const group = isGroup(chat);
  const participant = normal(key.participant ?? wire.participant);
  const own = !!key.fromMe;
  // What somebody sends to a broadcast list belongs to the chat with him; what the owner sends to his own list stays there.
  if (chat.endsWith('@broadcast') && !own && participant) chat = participant;
  samePeople(chat, normal(key.remoteJidAlt), directory);
  samePeople(participant, normal(key.participantAlt), directory);
  const many = group || chat.endsWith('@broadcast');
  const chatId = many ? chat : await directory.known(chat);
  const sender = own ? null : many ? (participant ? await directory.known(participant) : null) : chatId;
  if (!own && sender && wire.pushName) directory.rename(sender, wire.pushName, false);
  const senderName = sender ? directory.name(sender) : null;
  const senderSaved = !!sender && directory.isSaved(sender);
  const title = directory.name(chatId);
  const base = { chat: chatId, chatName: title && !many && !directory.isSaved(chatId) ? nameWithTail(title, chatId) : title, group, sentAt: iso(baileys.toNumber(wire.messageTimestamp), receivedAt), direction: own ? 'out' as const : 'in' as const, sender, senderName, senderSaved };
  const message = (over: Partial<ChatMessage>): ChatMessage => ({ ...base, key: queueKey(chatId, sender, key.id!), otherKeys: otherKeys(chatId, sender, key.id!, directory), text: null, attachments: [], ...over });

  const housekeeping = baileys.normalizeMessageContent(wire.message)?.protocolMessage;
  if (housekeeping) {
    const { REVOKE, MESSAGE_EDIT } = baileys.proto.Message.ProtocolMessage.Type;
    const type = housekeeping.type ?? REVOKE;
    if (type !== REVOKE && type !== MESSAGE_EDIT) return [];
    if (!housekeeping.key?.id) return [];
    // Whoever wrote the first message is named only when an admin deletes somebody else's.
    const target = housekeeping.key.participant && group ? await directory.known(normal(housekeeping.key.participant)) : sender;
    const keys = [target, null].flatMap(who => [queueKey(chatId, who, housekeeping.key.id), ...otherKeys(chatId, who, housekeeping.key.id, directory)]);
    const sentAt = keys.reduce<string | null>((found, known) => found ?? directory.sentAt(known), null);
    // It may be in a part of the history that is still being fetched.
    const earlier = { sentAt, ...(sentAt ? {} : { keys }) };
    if (type === REVOKE) return [message({ change: { kind: 'deleted', ...earlier } })];
    const edited = contentOf(housekeeping.editedMessage, baileys);
    return [message({ text: edited?.text ?? null, attachments: edited?.attachments ?? ['a change GBrain could not read'], change: { kind: 'edited', ...earlier } })];
  }
  const content = contentOf(wire.message, baileys);
  if (!content) return [];
  const answered = answeredBy(baileys.normalizeMessageContent(wire.message));
  if (!answered) return [message(content)];
  const author = normal(answered.author);
  const mine = answered.mine ?? (!!author && me.some(id => normal(id) === author));
  const by = mine ? null : many ? author && await directory.known(author) : chatId;
  const keys = [...(by ? [by] : []), null].flatMap(who => [queueKey(chatId, who, answered.id), ...otherKeys(chatId, who, answered.id, directory)]);
  return [message({ ...content, ...(mine || by ? { answers: { keys, by: by ? { sender: by, senderName: directory.name(by), senderSaved: directory.isSaved(by) } : null } } : {}) })];
}

/** What is kept of an arrival beside its text: the stanza it came in, or what Baileys read of it. `me` is the owner as he was then. */
export type Arrival = { me: { id: string; lid?: string } } & ({ stanza: Stanza } | { wire: WireMessage });

/**
 * Reads one arrival: a message, the messages the phone sends when it's linked, or one it sent again on request.
 * `fetched` runs the download of a part of the history and may give it up; a small part is `atHand`, in the message itself.
 */
export async function readArrival(arrival: { raw: string; plain: Uint8Array | null; receivedAt: number }, directory: Directory, baileys: BaileysRead,
  fetched: <T>(download: (signal?: AbortSignal) => Promise<T>, atHand: boolean) => Promise<T> = download => download()): Promise<ChatMessage[]> {
  const raw = JSON.parse(arrival.raw) as Arrival;
  const { me } = raw;
  if (!arrival.plain) throw new Error('This arrival holds no message.');
  const lid = me.lid ?? '';
  const fullMessage = 'wire' in raw ? raw.wire : baileys.decodeMessageNode(raw.stanza, me.id, lid).fullMessage;
  // Baileys puts what the owner writes to Meta AI into the chat with himself.
  if ('stanza' in raw && fullMessage.key.fromMe && raw.stanza.attrs.recipient) fullMessage.key.remoteJid = raw.stanza.attrs.recipient;
  fullMessage.message = baileys.unwrapDeviceSentMessage(baileys.proto.Message.decode('wire' in raw ? arrival.plain : baileys.unpadRandomMax16(arrival.plain)));
  baileys.cleanMessage(fullMessage, me.id, lid);
  // Only the owner's own phone may hand over the history or a message again.
  const own = fullMessage.key.fromMe ? baileys.normalizeMessageContent(fullMessage.message)?.protocolMessage : undefined;
  if (own?.historySyncNotification) {
    const part = own.historySyncNotification;
    const read = (signal?: AbortSignal) => baileys.downloadAndProcessHistorySyncNotification(part, { signal });
    const history = await fetched(read, !!part.initialHistBootstrapInlinePayload?.length).catch((error: unknown) => {
      // Only the server's name: the rest of the address opens the file.
      const reason = (error instanceof Error ? error.message : String(error)).replace(/https?:\/\/([^\s/]+)\S*/g, '$1');
      throw new Error(`${HISTORY_UNREAD} (${reason}).`);
    });
    for (const { lid: hidden, pn } of history.lidPnMappings) directory.same(baileys.jidNormalizedUser(hidden), baileys.jidNormalizedUser(pn));
    for (const contact of history.contacts) {
      const name = contact.name ?? contact.notify;
      if (contact.id && name) directory.rename(baileys.jidNormalizedUser(contact.id), name, !!contact.name);
    }
    const said = (await Promise.all(history.messages.map(async wire => {
      baileys.cleanMessage(wire, me.id, lid);
      return toMessages(wire, directory, baileys, arrival.receivedAt, [me.id, lid]);
    }))).flat();
    // The newest comes first there, so messages of one second would be the wrong way round.
    const back = said.reduce((n, { chat, sentAt }, at) => n + (said[at - 1]?.chat !== chat ? 0 : Math.sign(Date.parse(said[at - 1]!.sentAt) - Date.parse(sentAt))), 0);
    return back > 0 ? said.reverse() : said;
  }
  const answers = own?.peerDataOperationRequestResponseMessage?.peerDataOperationResult as Array<{ placeholderMessageResendResponse?: { webMessageInfoBytes?: Uint8Array } }> | undefined;
  if (answers) {
    const found: ChatMessage[] = [];
    for (const { placeholderMessageResendResponse: answer } of answers) {
      if (!answer?.webMessageInfoBytes) continue;
      const wire = baileys.proto.WebMessageInfo.decode(answer.webMessageInfoBytes);
      baileys.cleanMessage(wire, me.id, lid);
      found.push(...await toMessages(wire, directory, baileys, arrival.receivedAt, [me.id, lid]));
    }
    return found;
  }
  return toMessages(fullMessage, directory, baileys, arrival.receivedAt, [me.id, lid]);
}
