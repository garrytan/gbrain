/**
 * Receives WhatsApp messages as a linked device and puts them into the queue. Runs in a process of its own
 * (../child.ts), without a database address or model keys. The one thing it sends is what the owner put into the outbox:
 * see gate.ts and ../outbox.ts.
 */
import type { MessageQueue } from '../queue.ts';
import { Outbox, type Outgoing } from '../outbox.ts';
import { finishRun, startRun } from '../status.ts';
import type { PairingProblem } from '../pairing.ts';
import { makeDirectory } from './directory.ts';
import { refuseFrame, type Frame, type NewGroup } from './gate.ts';
import { accountOf, linkedTo, WhatsAppLogin, type BaileysLogin, type Creds } from './login.ts';
import { isGroup, isIgnoredChat, readArrival, toMessages, type Arrival, type BaileysRead, type MessageKey, type Stanza, type WireMessage } from './read.ts';

interface SignalRepository {
  decryptMessage(args: { ciphertext: Uint8Array } & Record<string, unknown>): Promise<Uint8Array>;
  decryptGroupMessage(args: { msg: Uint8Array } & Record<string, unknown>): Promise<Uint8Array>;
  lidMapping: { getPNForLID(lid: string): Promise<string | null | undefined> };
}
interface Socket {
  ws: { on(event: 'frame', listener: (frame: Stanza | Uint8Array) => void): void };
  ev: { on(event: string, listener: (value: any) => void): void };
  signalRepository: SignalRepository;
  requestPairingCode(phone: string): Promise<string>;
  groupMetadata(id: string): Promise<{ subject?: string; participants?: Array<{ id: string; lid?: string; phoneNumber?: string }> }>;
  groupCreate(name: string, members: readonly string[]): Promise<unknown>;
  onWhatsApp(...phones: string[]): Promise<Array<{ jid: string; exists: boolean }> | undefined>;
  relayMessage(chat: string, message: Record<string, unknown>, options: { messageId: string; awaitServerAck: boolean }): Promise<unknown>;
  logout(): Promise<void>;
  end(error?: Error): Promise<void>;
}
export type Baileys = BaileysLogin & BaileysRead & {
  makeWASocket(config: Record<string, unknown>): Socket;
  fetchLatestWaWebVersion(): Promise<{ version: number[]; isLatest: boolean }>;
  DEFAULT_CONNECTION_CONFIG: { makeSignalRepository(auth: unknown, logger: unknown, pnToLid: unknown): SignalRepository };
};

export type CollectorEvent =
  | { type: 'code'; code: string; expires_at: string | null }
  | { type: 'finishing' }
  | { type: 'connected' }
  | { type: 'ended'; problem: PairingProblem | null };

export interface WhatsAppOptions {
  queue: MessageQueue;
  key: Uint8Array;
  baileys: Baileys;
  /** Links a new device first; without it the saved login is used. */
  pair?: { method: 'qr' } | { method: 'phone_code'; phone: string };
  emit?: (event: CollectorEvent) => void;
  /** Ends the process at once: something could not be put on disk, so WhatsApp must not hear that it arrived. */
  abort: (error: unknown) => never;
  /** Tests only: another server and shorter waits. */
  connection?: Record<string, unknown>;
  waits?: Partial<typeof WAITS>;
  newestVersion?: () => Promise<{ version: number[]; isLatest: boolean }>;
}

export interface WhatsAppCollector {
  /** Settles when collecting has ended for good: stopped, unlinked, or the login is over. */
  done: Promise<void>;
  stop(): Promise<void>;
  /** Ends the link at WhatsApp; false when it couldn't be told. */
  unlink(): Promise<boolean>;
}

const WAITS = { report: 45_000, first: 1000, most: 60_000, unlink: 15_000,
  /** Between two looks into the outbox. */
  outbox: 500,
  /** How long nothing that arrives may be decryptable before the owner sees it, and before he is asked for a new link. */
  unreadable: 10 * 60_000, outdated: 24 * 60 * 60_000,
  /** How long WhatsApp and the sender's phone get to send a message again that could not be decrypted. */
  unread: 24 * 60 * 60_000 };
/** Longer than two reports, so that one late report isn't shown as a dead collector. */
const GOOD_FOR = 2 * 60_000 + 15_000;
const LOGIN_OVER: Readonly<Record<number, { code: string; message: string }>> = {
  401: { code: 'logged_out', message: 'WhatsApp ended the link to this server.' },
  403: { code: 'logged_out', message: 'WhatsApp refused this account.' },
  411: { code: 'logged_out', message: 'WhatsApp wants this device to be linked again.' },
};
const USED_ELSEWHERE = 440;
const RESTART = 515;
/** WhatsApp no longer accepts the version of its web client that the library names. */
const TOO_OLD = 405;

/** The kind of a message WhatsApp's library could not decrypt. */
const UNREADABLE = 2;
/** The library's answer to a message whose key was used before: it is here already. */
const ALREADY_READ = '487';

const silent = { level: 'silent', child: () => silent, trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} };

const pause = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  if (signal.aborted) return resolve();
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

export function collectWhatsApp(options: WhatsAppOptions): WhatsAppCollector {
  const { queue, baileys, abort } = options;
  const waits = { ...WAITS, ...options.waits };
  const emit = options.emit ?? (() => {});
  if (options.pair && WhatsAppLogin.exists(queue)) throw new Error('WhatsApp is linked already; a second link would replace it.');
  const login = new WhatsAppLogin(queue, options.key, baileys, abort);
  const stopping = new AbortController();
  let socket: Socket | null = null;
  let open = false;
  queue.db.exec('CREATE TABLE IF NOT EXISTS unread (id TEXT PRIMARY KEY, wire TEXT NOT NULL, since INTEGER NOT NULL)');
  const directory = makeDirectory(queue, async lid => await socket?.signalRepository.lidMapping.getPNForLID(lid).catch(() => null) ?? null);
  /** Puts what arrived on disk, with who the owner was then: only that says which messages are his own. */
  const keepArrival = (id: string, from: { stanza: Stanza } | { wire: WireMessage }, plain: Uint8Array) => {
    const { id: pn, lid } = login.creds.me!;
    queue.arrive(JSON.stringify({ ...from, me: { id: pn, lid } } satisfies Arrival), plain);
    queue.db.query('DELETE FROM unread WHERE id=?').run(id);
    seen.add(id);
  };
  /**
   * Baileys calls this before it tells WhatsApp that a message has arrived. Most are on disk by then; what comes without
   * the decryption below, such as a bot's answer, is put there now.
   */
  const beforeReceipt = ({ key, message, messageTimestamp, pushName, participant }: WireMessage) => {
    if (!key.id || !message || seen.has(key.id) || foreign() || isIgnoredChat(key.remoteJid)) return;
    try { keepArrival(key.id, { wire: { key, messageTimestamp: baileys.toNumber(messageTimestamp), pushName, participant } }, baileys.proto.Message.encode(message).finish()); } catch (error) { abort(error); }
    void read();
  };
  /** The stanza each encrypted part came in, by its bytes, until it has been decrypted. */
  const stanzas = new WeakMap<Uint8Array, Stanza>();
  /** Messages that are on disk and that Baileys has not reported yet. */
  const seen = new Set<string>();
  let received = 0;
  let run = 0;

  let reading: Promise<void> = Promise.resolve();
  const read = (retry = false) => {
    reading = reading.then(async () => {
      const { added } = await queue.readArrivals(async arrival => {
        const messages = await readArrival(arrival, directory, baileys);
        for (const message of messages) if (message.group && !message.chatName) message.chatName = await groupName(message.chat);
        return messages;
      }, { retry });
      received += added;
    }).catch(error => abort(error));
    return reading;
  };

  const askedGroups = new Set<string>();
  async function groupName(id: string): Promise<string | null> {
    const name = directory.name(id);
    if (name || !open || !socket || askedGroups.has(id)) return name;
    askedGroups.add(id);
    const group = await Promise.race([socket.groupMetadata(id).catch(() => null), pause(10_000, stopping.signal)]);
    if (!group) return null;
    for (const person of group.participants ?? []) {
      const [lid, pn] = person.id.endsWith('@lid') ? [person.id, person.phoneNumber] : [person.lid, person.id];
      if (lid && pn) directory.same(baileys.jidNormalizedUser(lid), baileys.jidNormalizedUser(pn));
    }
    if (group.subject) directory.rename(id, group.subject, true);
    return group.subject ?? null;
  }

  const keepingRepository = (auth: unknown, logger: unknown, pnToLid: unknown): SignalRepository => {
    const repository = baileys.DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnToLid);
    const keep = (sealed: Uint8Array) => (plain: Uint8Array) => {
      if (foreign()) return;
      const stanza = stanzas.get(sealed);
      if (!stanza) throw new Error('A message was decrypted that came in no stanza.');
      keepArrival(stanza.attrs.id!, { stanza }, plain);
    };
    const { decryptMessage, decryptGroupMessage } = repository;
    repository.decryptMessage = args => login.decrypting(() => decryptMessage.call(repository, args), keep(args.ciphertext)).finally(() => void read());
    repository.decryptGroupMessage = args => login.decrypting(() => decryptGroupMessage.call(repository, args), keep(args.msg)).finally(() => void read());
    return repository;
  };

  /** The messages in a row that could not be decrypted: each is asked for again, and one that can be read ends the row. */
  const unreadable = (): { since: number; n: number } | null => JSON.parse(queue.get('unreadable') ?? 'null');

  /** A message that isn't readable yet: it may be sent again, and if it isn't, its chat says that one is missing. */
  const waitFor = ({ key, messageTimestamp, pushName }: WireMessage) => queue.db.query('INSERT OR IGNORE INTO unread(id,wire,since) VALUES(?,?,?)')
    .run(key.id!, JSON.stringify({ key, messageTimestamp: baileys.toNumber(messageTimestamp), pushName }), Date.now());
  /** Baileys gives a message up without another word, such as an answer of Meta AI to a question it never saw. */
  const givenUp = ({ id, to, participant, recipient, error }: Frame['attrs']) => {
    if (!id || error === ALREADY_READ || seen.has(id) || foreign() || isIgnoredChat(to)) return;
    waitFor({ key: { id, remoteJid: recipient ?? to, participant, fromMe: isOwn(participant ?? to!) }, messageTimestamp: Math.floor(Date.now() / 1000) });
  };

  /** What reached us without the ways above, and what could not be decrypted at all. */
  const upserted = async (messages: WireMessage[]) => {
    for (const wire of messages) {
      const id = wire.key.id;
      if (!id) continue;
      const kept = seen.delete(id);
      if (foreign() || isIgnoredChat(wire.key.remoteJid)) continue;
      // Also when a part of it could be read: a group's new key comes along with a message, and only the message counts.
      if (wire.messageStubType === UNREADABLE) {
        waitFor(wire);
        const before = unreadable();
        queue.set('unreadable', JSON.stringify({ since: before?.since ?? Date.now(), n: (before?.n ?? 0) + 1 }));
        continue;
      }
      // A line about the group itself, such as a new member, says nothing about decrypting.
      if (!wire.message) continue;
      queue.set('unreadable', null);
      if (!kept) received += queue.receive(await toMessages(wire, directory, baileys, Date.now()));
    }
  };
  const giveUpUnread = async () => {
    for (const row of queue.db.query<{ id: string; wire: string }, [number]>('SELECT id,wire FROM unread WHERE since<?').all(Date.now() - waits.unread)) {
      const [message] = await toMessages({ ...JSON.parse(row.wire) as WireMessage, message: { conversation: '' } }, directory, baileys, Date.now());
      queue.tx(() => {
        // A key of its own: should the message still arrive one day, it is added too.
        if (message) queue.receive([{ ...message, key: `${message.key}?`, text: null, attachments: ['a message WhatsApp could not decrypt'] }]);
        queue.db.query('DELETE FROM unread WHERE id=?').run(row.id);
      });
    }
  };

  const outbox = new Outbox(queue);
  outbox.cutOff();
  /** Messages that left this process, and WhatsApp's answer to each: null when it took it, else its error. */
  const left = new Set<string>();
  const answers = new Map<string, string | null>();
  const own = () => [login.creds.me?.id, login.creds.me?.lid];
  const isOwn = (id: string) => own().some(mine => !!mine && accountOf(mine) === accountOf(id));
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
        if (!account) { outbox.settle(id, 'failed', 'This phone number has no WhatsApp account, so nothing was sent.'); return; }
        // WhatsApp may know somebody by another number, but only the owner can say that it is the same person.
        if (account.jid !== chat) { outbox.settle(id, 'failed', `WhatsApp names +${accountOf(account.jid)} for this number, so nothing was sent. If that is the same person, send it there.`); return; }
      }
      await current.relayMessage(chat, { extendedTextMessage: { text } }, { messageId: wireId, awaitServerAck: true });
    } catch (error) { failure = error instanceof Error ? error.message : String(error); }
    const answer = answers.get(wireId);
    if (answer === null || outbox.get(id)?.state === 'sent') {
      const messages = await ownMessage(message, chat);
      queue.tx(() => { outbox.settle(id, 'sent', null); queue.receive(messages); });
    } else if (answer !== undefined) outbox.settle(id, 'failed', `WhatsApp refused the message (${answer}).`);
    else if (!left.has(wireId)) outbox.settle(id, 'failed', `Nothing was sent: ${failure || 'the message did not go out.'}`);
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
        outbox.settle(id, 'failed', `WhatsApp has no account for ${unknown.join(', ')}${others.length ? ` and names ${others.join(', ')} instead` : ''}, so no group was created.`);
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
    } else if (refused && /^4\d\d$/.test(refused.attrs.code ?? '')) outbox.settle(id, 'failed', `WhatsApp refused to create the group (${refused.attrs.code}).`);
    else if (!wanted.request) outbox.settle(id, 'failed', `No group was created: ${failure || 'the request did not go out.'}`);
    else outbox.settle(id, 'unknown', 'WhatsApp has not confirmed the group. Look in WhatsApp before you try again.');
  }
  let sending: Promise<void> | null = null;
  const sendWaiting = () => {
    if (sending || !open || !linked || foreign() || unlinking || stopping.signal.aborted) return;
    const next = outbox.take();
    if (next) sending = (next.members ? createGroup : send)(socket!, next).catch(abort).finally(() => { sending = null; });
  };

  /** One connection, from connecting until it closes; gives WhatsApp's reason. */
  async function connect(): Promise<{ code: number; wasOpen: boolean }> {
    const current = baileys.makeWASocket({
      auth: { creds: login.creds, keys: login.keys }, logger: silent, markOnlineOnConnect: false, syncFullHistory: false,
      shouldIgnoreJid: isIgnoredChat, shouldSyncHistoryMessage: () => false, enableRecentMessageCache: false,
      // For a phone that could not decrypt it: only one the message went to gets it again.
      getMessage: async (key: MessageKey) => {
        const row = outbox.leftAs(key.id ?? '');
        if (!row || !await isTo(row, key.remoteJid) || (!isGroup(row.to) && key.participant && !isOwn(key.participant) && !await isTo(row, key.participant))) return undefined;
        return { extendedTextMessage: { text: row.text } };
      },
      ...(version ? { version } : {}), ...options.connection, makeSignalRepository: keepingRepository, beforeReceipt, refuseFrame: (frame: Frame) => {
        const refused = refuseFrame(frame, own(), (id, to) => { const row = outbox.leftAs(id); return !!row && queue.resolve(baileys.jidNormalizedUser(to)) === queue.resolve(baileys.jidNormalizedUser(row.to)); }, creating?.request ? null : creating);
        // The only request that creates something: from here on the group may exist, and no second one leaves.
        if (!refused && creating && frame.tag === 'iq' && frame.attrs.type === 'set' && frame.attrs.xmlns === 'w:g2') creating.request = frame.attrs.id;
        if (!refused && frame.tag === 'message' && frame.attrs.id) left.add(frame.attrs.id);
        if (frame.tag === 'ack' && frame.attrs.class === 'message' && frame.attrs.error) try { givenUp(frame.attrs); } catch (error) { abort(error); }
        return refused;
      },
    });
    socket = current;
    let wasOpen = false;
    let asked = false;
    return new Promise(resolve => {
      current.ws.on('frame', frame => {
        if (frame instanceof Uint8Array) return;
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
        const parts = Array.isArray(frame.content) ? frame.content as Stanza[] : [];
        if (options.pair && !linked && [frame, ...parts].some(part => /passkey/i.test([part.tag, ...Object.values(part.attrs)].join(' ')))) {
          problem = { code: 'passkey_required', message: 'WhatsApp asks for a passkey, which this kind of link can’t answer.' };
          void current.end();
          return;
        }
        const bare: Stanza = { tag: frame.tag, attrs: frame.attrs, content: parts.map(({ tag, attrs }) => ({ tag, attrs })) };
        for (const part of parts) if (part.content instanceof Uint8Array) stanzas.set(part.content, bare);
      });
      current.ev.on('creds.update', () => login.saveCreds());
      current.ev.on('messages.upsert', ({ messages }) => void upserted(messages).catch(abort));
      current.ev.on('lid-mapping.update', ({ lid, pn }) => directory.same(baileys.jidNormalizedUser(lid), baileys.jidNormalizedUser(pn)));
      const contacts = (list: Array<{ id?: string; name?: string; notify?: string }>) => {
        for (const { id, name, notify } of list) if (id && (name || notify)) directory.rename(baileys.jidNormalizedUser(id), (name ?? notify)!, !!name);
      };
      current.ev.on('contacts.upsert', contacts);
      current.ev.on('contacts.update', contacts);
      const groups = (list: Array<{ id?: string; subject?: string }>) => { for (const { id, subject } of list) if (id && subject) directory.rename(id, subject, true); };
      current.ev.on('groups.upsert', groups);
      current.ev.on('groups.update', groups);
      current.ev.on('connection.update', (update: { qr?: string; isNewLogin?: boolean; connection?: string; lastDisconnect?: { error?: { output?: { statusCode?: number } } } }) => {
        if (update.qr && options.pair) {
          if (options.pair.method === 'qr') {
            emit({ type: 'code', code: update.qr, expires_at: new Date(Date.now() + (codes++ === 0 ? 60_000 : 20_000)).toISOString() });
          } else if (!asked) {
            asked = true;
            current.requestPairingCode(options.pair.phone).then(code => emit({ type: 'code', code, expires_at: null }),
              () => { problem = { code: 'refused', message: 'WhatsApp gave no code for this number.' }; void current.end(); });
          }
        }
        if (update.isNewLogin) {
          paired = true;
          const account = accountOf(login.creds.me?.id ?? '');
          const before = queue.get('account');
          if (before && before !== account) problem = { code: 'other_account', message: 'That phone uses another WhatsApp account.' };
          else emit({ type: 'finishing' });
        }
        if (update.connection === 'open') {
          open = wasOpen = true;
          opened();
        }
        if (update.connection === 'close') {
          open = false;
          resolve({ code: update.lastDisconnect?.error?.output?.statusCode ?? 0, wasOpen });
        }
      });
    });
  }

  /** The web client's version WhatsApp itself offers, once it has refused the library's. */
  let version: number[] | null = null;
  const renewVersion = async (): Promise<boolean> => {
    const newest = await (options.newestVersion ?? (() => baileys.fetchLatestWaWebVersion()))().catch(() => null);
    if (!newest?.isLatest || newest.version.join() === version?.join()) return false;
    version = newest.version;
    return true;
  };
  let codes = 0;
  let problem: PairingProblem | null = null;
  /** The phone has accepted this device; from here on a lost connection is made again. */
  let paired = false;
  /** This login has been connected and is the owner's. */
  let linked = !options.pair;
  let unlinking = false;
  const foreign = () => problem?.code === 'other_account';
  const opened = () => {
    if (foreign()) {
      void socket!.logout().catch(() => socket?.end());
      return;
    }
    if (!linked) linkedTo(queue, login.creds.me!.id);
    run = startRun(queue);
    received = 0;
    report();
    if (options.pair && !linked) emit({ type: 'connected' });
    linked = true;
    void read(true);
  };
  const report = () => {
    if (!open || foreign()) return;
    const row = unreadable();
    const age = row ? Date.now() - row.since : 0;
    finishRun(queue, run, !row || age < waits.unreadable ? { ok: true, received }
      : age < waits.outdated || row.n < 3 ? { ok: false, received, code: 'cannot_decrypt', message: 'WhatsApp messages arrive that GBrain can’t decrypt yet. It has asked for them again.' }
      : { ok: false, received, code: 'login_outdated', message: 'GBrain can’t decrypt WhatsApp messages any more. Turn WhatsApp off and link it again.' }, GOOD_FOR);
  };
  const failed = (code: string, message: string, goodFor = GOOD_FOR) => finishRun(queue, startRun(queue), { ok: false, code, message }, goodFor);

  async function collect(): Promise<void> {
    await read(true);
    let ticks = 0;
    const reports = setInterval(() => {
      try {
        report();
        // An arrival that could not be read, such as a history the network cut off, gets another try.
        void read(++ticks % 12 === 0);
        void giveUpUnread().catch(abort);
      } catch (error) { abort(error); }
    }, waits.report);
    const sends = setInterval(() => { try { sendWaiting(); } catch (error) { abort(error); } }, waits.outbox);
    try {
      for (let failures = 0; !stopping.signal.aborted;) {
        const { code, wasOpen } = await connect();
        if (stopping.signal.aborted || unlinking || (foreign() && wasOpen)) break;
        if (code === TOO_OLD && await renewVersion()) continue;
        if (!linked && !paired) {
          if (!problem && !codes) problem = { code: 'service_unreachable', message: 'WhatsApp can’t be reached.' };
          break;
        }
        if (code === RESTART) { failures = 0; continue; }
        const over = LOGIN_OVER[code];
        if (over) {
          if (linked) {
            failed(over.code, over.message);
            WhatsAppLogin.forget(queue);
          } else problem ??= { code: 'refused', message: over.message };
          break;
        }
        failures = wasOpen ? 1 : failures + 1;
        const elsewhere = code === USED_ELSEWHERE;
        const wait = elsewhere ? 15 * 60_000 : Math.min(waits.most, waits.first * 2 ** (failures - 1));
        if (linked && (failures > 2 || elsewhere)) {
          failed('service_unreachable', elsewhere ? 'Another program is using this WhatsApp link. GBrain tries again in 15 minutes.' : 'WhatsApp can’t be reached. GBrain keeps trying.', wait + GOOD_FOR);
        }
        await pause(wait, stopping.signal);
      }
    } finally {
      clearInterval(reports);
      clearInterval(sends);
      await sending;
      await reading;
    }
    if (!linked) {
      WhatsAppLogin.forget(queue);
      emit({ type: 'ended', problem });
    }
  }

  const done = collect();
  const end = async () => { stopping.abort(); await socket?.end().catch(() => {}); await done.catch(() => {}); };
  return {
    done,
    stop: end,
    async unlink() {
      unlinking = true;
      for (let waited = 0; !open && waited < waits.unlink; waited += 100) await pause(100, stopping.signal);
      const told = open && await socket!.logout().then(() => true, () => false);
      await end();
      WhatsAppLogin.forget(queue);
      return told;
    },
  };
}
