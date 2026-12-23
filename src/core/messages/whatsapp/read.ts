/**
 * Turns what WhatsApp sent into messages. Everything a person sent becomes one: a kind this doesn't know is saved as a
 * line that says so, never skipped. Only WhatsApp's own housekeeping (keys, settings, receipts) gives no message.
 */
import type { ChatMessage } from '../types.ts';

export interface MessageKey { remoteJid?: string | null; remoteJidAlt?: string | null; fromMe?: boolean | null; id?: string | null; participant?: string | null; participantAlt?: string | null }
export interface WireMessage { key: MessageKey; message?: Record<string, any> | null; messageTimestamp?: unknown; pushName?: string | null; participant?: string | null; messageStubType?: unknown; messageStubParameters?: unknown }
export interface Stanza { tag: string; attrs: Record<string, string>; content?: unknown }

/** The parts of Baileys this file uses. */
export interface BaileysRead {
  proto: { Message: { decode(bytes: Uint8Array): Record<string, any>; ProtocolMessage: { Type: Record<string, number> } }; WebMessageInfo: { decode(bytes: Uint8Array): WireMessage } };
  decodeMessageNode(stanza: Stanza, meId: string, meLid: string): { fullMessage: WireMessage };
  unpadRandomMax16(bytes: Uint8Array): Uint8Array;
  unwrapDeviceSentMessage(message: Record<string, any>): Record<string, any>;
  cleanMessage(message: WireMessage, meId: string, meLid: string): void;
  extractMessageContent(message: Record<string, any>): Record<string, any> | undefined;
  getContentType(message: Record<string, any> | undefined): string | undefined;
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
  rename(id: string, name: string, savedByOwner: boolean): void;
  /** When a message that is already here was sent. */
  sentAt(key: string): string | null;
  me: { id: string; lid?: string };
}

const isGroup = (id: string) => id.endsWith('@g.us');
const isLid = (id: string) => id.endsWith('@lid') || id.endsWith('@hosted.lid');
const isPhone = (id: string) => id.endsWith('@s.whatsapp.net') || id.endsWith('@hosted');
/** Status posts and channels are no conversations; the collector never asks for them either. */
export const isIgnoredChat = (id: string | null | undefined): boolean => !id || id === 'status@broadcast' || id.endsWith('@newsletter');

const words = (parts: Array<string | null | undefined>): string | null => parts.map(p => p?.trim()).filter(Boolean).join('\n') || null;

const MEDIA: Readonly<Record<string, string>> = { imageMessage: 'photo', videoMessage: 'video', ptvMessage: 'video note', documentMessage: 'document', stickerMessage: 'sticker', stickerPackMessage: 'sticker pack',
  albumMessage: 'album', liveLocationMessage: 'live location', locationMessage: 'location', contactMessage: 'contact', contactsArrayMessage: 'contacts', callLogMesssage: 'call', call: 'call' };

/** What a message says, in words and one word per attachment; null when it is WhatsApp's own housekeeping. */
export function contentOf(raw: Record<string, any> | null | undefined, baileys: BaileysRead): { text: string | null; attachments: string[] } | null {
  if (!raw) return null;
  const content = baileys.extractMessageContent(raw);
  const type = baileys.getContentType(content);
  if (!content || !type) return null;
  const body = content[type];
  if (type === 'conversation') return { text: body, attachments: [] };
  switch (type) {
    case 'protocolMessage':
    case 'keepInChatMessage':
    case 'pinInChatMessage':
    case 'encReactionMessage':
    case 'deviceSentMessage': return null;
    case 'extendedTextMessage': return { text: words([body.text]), attachments: [] };
    case 'audioMessage': return { text: null, attachments: [body.ptt ? 'voice note' : 'audio'] };
    case 'documentMessage': return { text: words([body.caption]), attachments: [`document${body.fileName ? `: ${body.fileName}` : ''}`] };
    case 'reactionMessage': return { text: body.text ? `reacted with ${body.text}` : 'took a reaction back', attachments: [] };
    case 'contactMessage': return { text: null, attachments: [`contact: ${body.displayName ?? 'without a name'}`] };
    case 'contactsArrayMessage': return { text: null, attachments: [`contacts: ${(body.contacts ?? []).map((c: any) => c.displayName).filter(Boolean).join(', ') || 'without names'}`] };
    case 'locationMessage':
    case 'liveLocationMessage': return { text: words([body.name, body.address, body.caption]), attachments: [`${MEDIA[type]}: ${body.degreesLatitude}, ${body.degreesLongitude}`] };
    case 'pollCreationMessage':
    case 'pollCreationMessageV2':
    case 'pollCreationMessageV3': return { text: words([`Poll: ${body.name ?? ''}`, ...(body.options ?? []).map((o: any) => `- ${o.optionName}`)]), attachments: [] };
    case 'pollUpdateMessage': return { text: 'voted in a poll', attachments: [] };
    case 'eventMessage': return { text: words([`Event: ${body.name ?? ''}`, body.description, body.location?.name]), attachments: [] };
    case 'groupInviteMessage': return { text: words([`Invitation to the group ${body.groupName ?? ''}`, body.caption]), attachments: [] };
    case 'buttonsResponseMessage': return { text: words([body.selectedDisplayText]), attachments: [] };
    case 'listResponseMessage': return { text: words([body.title]), attachments: [] };
    case 'templateButtonReplyMessage': return { text: words([body.selectedDisplayText]), attachments: [] };
    case 'listMessage': return { text: words([body.title, body.description]), attachments: [] };
    case 'interactiveMessage': return { text: words([body.header?.title, body.body?.text, body.footer?.text]), attachments: [] };
    default: {
      const caption = typeof body === 'object' && body !== null ? words([body.caption, body.text]) : null;
      return { text: caption, attachments: [MEDIA[type] ?? `something GBrain can't show yet (${type.replace(/Message(V\d)?$/, '')})`] };
    }
  }
}

const iso = (seconds: number, fallback: number): string => new Date(seconds > 0 ? seconds * 1000 : fallback).toISOString();

/** The key a message has in the queue: the same however WhatsApp names the chat and the sender. */
const queueKey = (chat: string, sender: string | null, id: string): string => JSON.stringify([chat, sender, id]);

export async function toMessages(wire: WireMessage, directory: Directory, baileys: BaileysRead, receivedAt: number): Promise<ChatMessage[]> {
  const { key } = wire;
  const normal = (id: string | null | undefined) => (id ? baileys.jidNormalizedUser(id) : '');
  let chat = normal(key.remoteJid);
  if (isIgnoredChat(chat) || !key.id) return [];
  const group = isGroup(chat);
  const participant = normal(key.participant ?? wire.participant);
  // A message to a broadcast list reaches the person it came from.
  if (chat.endsWith('@broadcast')) { if (!participant) return []; chat = participant; }
  for (const [id, alt] of [[chat, normal(key.remoteJidAlt)], [participant, normal(key.participantAlt)]] as const) {
    if (!alt || !id) continue;
    if (isLid(id) && isPhone(alt)) directory.same(id, alt);
    else if (isPhone(id) && isLid(alt)) directory.same(alt, id);
  }
  const chatId = group ? chat : await directory.known(chat);
  const own = !!key.fromMe;
  const sender = own ? null : group ? (participant ? await directory.known(participant) : null) : chatId;
  if (!own && sender && wire.pushName) directory.rename(sender, wire.pushName, false);
  const senderName = sender ? directory.name(sender) : null;
  const base = { chat: chatId, chatName: directory.name(chatId), group, sentAt: iso(baileys.toNumber(wire.messageTimestamp), receivedAt), direction: own ? 'out' as const : 'in' as const, sender, senderName };
  const message = (over: Partial<ChatMessage>): ChatMessage => ({ ...base, key: queueKey(chatId, sender, key.id!), text: null, attachments: [], ...over });

  const housekeeping = baileys.extractMessageContent(wire.message ?? {})?.protocolMessage;
  if (housekeeping) {
    const { REVOKE, MESSAGE_EDIT } = baileys.proto.Message.ProtocolMessage.Type;
    const type = housekeeping.type ?? REVOKE;
    if (type !== REVOKE && type !== MESSAGE_EDIT) return [];
    if (!housekeeping.key?.id) return [];
    // Whoever wrote the first message is named only when an admin deletes somebody else's.
    const target = housekeeping.key.participant && group ? await directory.known(normal(housekeeping.key.participant)) : sender;
    const sentAt = directory.sentAt(queueKey(chatId, target, housekeeping.key.id)) ?? directory.sentAt(queueKey(chatId, null, housekeeping.key.id));
    if (type === REVOKE) return [message({ change: { kind: 'deleted', sentAt } })];
    const edited = contentOf(housekeeping.editedMessage, baileys);
    return [message({ text: edited?.text ?? null, attachments: edited?.attachments ?? ['a change GBrain could not read'], change: { kind: 'edited', sentAt } })];
  }
  const content = contentOf(wire.message, baileys);
  return content ? [message(content)] : [];
}

/** Reads one arrival: a decrypted stanza, the messages the phone sends when it's linked, or one it sent again on request. */
export async function readArrival(arrival: { raw: string; plain: Uint8Array | null; receivedAt: number }, directory: Directory, baileys: BaileysRead, downloads: unknown = {}): Promise<ChatMessage[]> {
  const raw = JSON.parse(arrival.raw) as { stanza?: Stanza; wire?: string };
  const lid = directory.me.lid ?? '';
  if (raw.wire) return toMessages(baileys.proto.WebMessageInfo.decode(Buffer.from(raw.wire, 'base64')), directory, baileys, arrival.receivedAt);
  if (!raw.stanza || !arrival.plain) throw new Error('This arrival holds no message.');
  const { fullMessage } = baileys.decodeMessageNode(raw.stanza, directory.me.id, lid);
  fullMessage.message = baileys.unwrapDeviceSentMessage(baileys.proto.Message.decode(baileys.unpadRandomMax16(arrival.plain)));
  baileys.cleanMessage(fullMessage, directory.me.id, lid);
  // Only the owner's own phone may hand over the history or a message again.
  const own = fullMessage.key.fromMe ? baileys.extractMessageContent(fullMessage.message)?.protocolMessage : undefined;
  if (own?.historySyncNotification) {
    const history = await baileys.downloadAndProcessHistorySyncNotification(own.historySyncNotification, downloads);
    for (const { lid: hidden, pn } of history.lidPnMappings) directory.same(baileys.jidNormalizedUser(hidden), baileys.jidNormalizedUser(pn));
    for (const contact of history.contacts) {
      const name = contact.name ?? contact.notify;
      if (contact.id && name) directory.rename(baileys.jidNormalizedUser(contact.id), name, !!contact.name);
    }
    return (await Promise.all(history.messages.map(async wire => {
      baileys.cleanMessage(wire, directory.me.id, lid);
      return toMessages(wire, directory, baileys, arrival.receivedAt);
    }))).flat();
  }
  const answers = own?.peerDataOperationRequestResponseMessage?.peerDataOperationResult as Array<{ placeholderMessageResendResponse?: { webMessageInfoBytes?: Uint8Array } }> | undefined;
  if (answers) {
    const found: ChatMessage[] = [];
    for (const { placeholderMessageResendResponse: answer } of answers) {
      if (!answer?.webMessageInfoBytes) continue;
      const wire = baileys.proto.WebMessageInfo.decode(answer.webMessageInfoBytes);
      baileys.cleanMessage(wire, directory.me.id, lid);
      found.push(...await toMessages(wire, directory, baileys, arrival.receivedAt));
    }
    return found;
  }
  return toMessages(fullMessage, directory, baileys, arrival.receivedAt);
}
