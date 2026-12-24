/**
 * Sends what the owner put into the outbox (../outbox.ts), one message or new group at a time, and keeps what WhatsApp
 * answers. Nothing else leaves: `refuse` asks gate.ts about every outgoing frame.
 */
import { Outbox, type Outgoing } from '../outbox.ts';
import type { MessageQueue } from '../queue.ts';
import type { Baileys, Socket } from './collector.ts';
import type { makeDirectory } from './directory.ts';
import { refuseFrame, type Frame, type NewGroup } from './gate.ts';
import { accountOf } from './login.ts';
import { isGroup, toMessages, type MessageKey, type Stanza } from './read.ts';

interface SendingParts {
  queue: MessageQueue;
  directory: ReturnType<typeof makeDirectory>;
  baileys: Baileys;
  abort: (error: unknown) => never;
  /** The owner's own IDs: his phone number and his hidden one. */
  own(): Array<string | undefined>;
  isOwn(id: string): boolean;
}

export function makeSending({ queue, directory, baileys, abort, own, isOwn }: SendingParts) {
  const outbox = new Outbox(queue);
  outbox.cutOff();
  /** Messages that left this process, and WhatsApp's answer to each: null when it took it, else its error. */
  const left = new Set<string>();
  const answers = new Map<string, string | null>();
  /** Whether `id`, a phone number or a hidden ID, is the chat this message went to. */
  const isTo = async (row: Outgoing, id: string | null | undefined): Promise<boolean> =>
    !!id && await directory.known(baileys.jidNormalizedUser(id)) === await directory.known(baileys.jidNormalizedUser(row.to));
  const ownMessage = ({ wireId, text, at }: Outgoing, chat: string) =>
    toMessages({ key: { id: wireId, remoteJid: chat, fromMe: true }, message: { conversation: text }, messageTimestamp: Math.floor(at / 1000) }, directory, baileys, at);
  /** Sends one message of the owner's. Only WhatsApp's answer counts as sent; without one nobody knows, so it isn't tried again. */
  async function send(current: Socket, message: Outgoing): Promise<void> {
    const { id, chat, text, wireId } = message;
    let failure = '';
    try {
      if (chat.endsWith('@s.whatsapp.net')) {
        const account = (await current.onWhatsApp(chat))?.find(found => found.exists);
        if (!account) { outbox.settle(id, 'failed', 'This phone number has no WhatsApp account, so nothing was sent.', 'no_account'); return; }
        // WhatsApp may know somebody by another number, but only the owner can say that it is the same person.
        if (account.jid !== chat) { outbox.settle(id, 'failed', `WhatsApp names +${accountOf(account.jid)} for this number, so nothing was sent. If that is the same person, send it there.`, 'other_number'); return; }
      }
      await current.relayMessage(chat, { extendedTextMessage: { text } }, { messageId: wireId, awaitServerAck: true });
    } catch (error) { failure = error instanceof Error ? error.message : String(error); }
    const answer = answers.get(wireId);
    if (answer === null || outbox.get(id)?.state === 'sent') {
      const messages = await ownMessage(message, chat);
      queue.tx(() => { outbox.settle(id, 'sent', null); queue.receive(messages); });
    } else if (answer !== undefined) outbox.settle(id, 'failed', `WhatsApp refused the message (${answer}).`, 'refused');
    else if (!left.has(wireId)) outbox.settle(id, 'failed', `Nothing was sent: ${failure || 'the message did not go out.'}`, 'no_connection_now');
    else outbox.settle(id, 'unknown', 'WhatsApp has not confirmed it. Look at the chat before you send it again.');
  }
  /** The group being created: the request that left for it, and WhatsApp's answer. */
  let creating: (NewGroup & { request?: string; answer?: Stanza }) | null = null;
  /** Creates one group the owner asked for. Without WhatsApp's answer nobody knows whether it exists, so it isn't tried again. */
  async function createGroup(current: Socket, { id, text: name, members }: Outgoing): Promise<void> {
    let failure = '';
    const wanted: NewGroup & { request?: string; answer?: Stanza } = { name, members: members! };
    try {
      const found = (await current.onWhatsApp(...members!) ?? []).filter(person => person.exists).map(person => person.jid);
      const unknown = members!.filter(person => !found.includes(person)).map(person => `+${accountOf(person)}`);
      const others = found.filter(person => !members!.includes(person)).map(person => `+${accountOf(person)}`);
      if (unknown.length || others.length) {
        outbox.settle(id, 'failed', `WhatsApp has no account for ${unknown.join(', ')}${others.length ? ` and names ${others.join(', ')} instead` : ''}, so no group was created.`, unknown.length ? 'no_account' : 'other_number');
        return;
      }
      creating = wanted;
      await current.groupCreate(name, wanted.members);
    } catch (error) { failure = error instanceof Error ? error.message : String(error); } finally { creating = null; }
    const parts = Array.isArray(wanted.answer?.content) ? wanted.answer.content as Stanza[] : [];
    const group = parts.find(part => part.tag === 'group');
    const refused = parts.find(part => part.tag === 'error');
    if (group?.attrs.id) {
      const chat = `${group.attrs.id.split('@')[0]}@g.us`;
      const inside = new Set<string>();
      const others: string[] = [];
      for (const { tag, attrs } of Array.isArray(group.content) ? group.content as Stanza[] : []) {
        if (tag !== 'participant' || attrs.error) continue;
        const ids = await Promise.all([attrs.jid, attrs.phone_number].filter(person => !!person).map(person => directory.known(baileys.jidNormalizedUser(person))));
        for (const person of ids) inside.add(person);
        if (!ids.some(person => isOwn(person) || wanted.members.includes(person))) others.push(ids.at(-1)!);
      }
      const missing = wanted.members.filter(person => !inside.has(person)).map(person => `+${accountOf(person)}`);
      const notes = [missing.length ? `WhatsApp did not add ${missing.join(', ')}. Invite them from your phone.` : '',
        others.length ? `Somebody you did not name is in it: ${others.map(person => (person.endsWith('@lid') ? person : `+${accountOf(person)}`)).join(', ')}. Look in WhatsApp before you write there.` : ''].filter(Boolean);
      queue.tx(() => {
        outbox.goesTo(id, chat);
        outbox.settle(id, 'sent', notes.length ? `The group exists. ${notes.join(' ')}` : null);
        directory.rename(chat, name, true);
      });
    } else if (refused && /^4\d\d$/.test(refused.attrs.code ?? '')) outbox.settle(id, 'failed', `WhatsApp refused to create the group (${refused.attrs.code}).`, 'refused');
    else if (!wanted.request) outbox.settle(id, 'failed', `No group was created: ${failure || 'the request did not go out.'}`, 'no_connection_now');
    else outbox.settle(id, 'unknown', 'WhatsApp has not confirmed the group. Look in WhatsApp before you try again.');
  }
  let sending: Promise<void> | null = null;

  return {
    /** Sends the next one that waits, unless one is on its way. */
    next(current: Socket): void {
      if (sending) return;
      const next = outbox.take();
      if (next) sending = (next.members ? createGroup : send)(current, next).catch(abort).finally(() => { sending = null; });
    },
    /** Settles when nothing is on its way. */
    settled: async (): Promise<void> => { await sending; },
    /** A message for a phone that could not decrypt it: only one the message went to gets it again. */
    async again(key: MessageKey): Promise<Record<string, unknown> | undefined> {
      const row = outbox.leftAs(key.id ?? '');
      if (!row || !await isTo(row, key.remoteJid) || (!isGroup(row.to) && key.participant && !isOwn(key.participant) && !await isTo(row, key.participant))) return undefined;
      return { extendedTextMessage: { text: row.text } };
    },
    /** An error when `frame` may not leave; else it leaves now, and that is written down. */
    refuse(frame: Frame): Error | null {
      const refused = refuseFrame(frame, own(), (id, to) => { const row = outbox.leftAs(id); return !!row && queue.resolve(baileys.jidNormalizedUser(to)) === queue.resolve(baileys.jidNormalizedUser(row.to)); }, creating?.request ? null : creating);
      // The only request that creates something: from here on the group may exist, and no second one leaves.
      if (!refused && creating && frame.tag === 'iq' && frame.attrs.type === 'set' && frame.attrs.xmlns === 'w:g2') creating.request = frame.attrs.id;
      if (!refused && frame.tag === 'message' && frame.attrs.id) left.add(frame.attrs.id);
      return refused;
    },
    /** What arrives: WhatsApp's answers, and the receipts of the phones a message went to. */
    heard(frame: Stanza): void {
      if (frame.tag === 'iq' && creating?.request && frame.attrs.id === creating.request) creating.answer = frame;
      if (frame.tag === 'ack' && frame.attrs.class === 'message') answers.set(frame.attrs.id!, frame.attrs.error ?? null);
      if (frame.tag === 'receipt' && [undefined, 'inactive', 'read', 'played'].includes(frame.attrs.type) && !isOwn(frame.attrs.participant ?? frame.attrs.from!)) {
        const list = Array.isArray(frame.content) ? (frame.content as Stanza[])[0]?.content : null;
        const more = Array.isArray(list) ? (list as Stanza[]).map(item => item.attrs.id!) : [];
        const ids = [frame.attrs.id!, ...more];
        void (async () => {
          for (const id of ids) {
            const row = outbox.leftAs(id);
            if (!row || !await isTo(row, frame.attrs.from)) continue;
            // It has arrived, whatever WhatsApp's own answer was or will be, so it belongs in the chat now.
            const messages = row.state === 'sent' ? [] : await ownMessage(row, row.to);
            queue.tx(() => { outbox.receipt(row.id, ['read', 'played'].includes(frame.attrs.type ?? ''), Number(frame.attrs.t) * 1000 || Date.now()); queue.receive(messages); });
          }
        })().catch(abort);
      }
    },
  };
}
