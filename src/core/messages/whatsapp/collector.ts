/**
 * Receives WhatsApp messages as a linked device and puts them into the queue. Runs in a process of its own
 * (../child.ts), without a database address or model keys. It sends nothing a person could notice: see gate.ts.
 */
import type { MessageQueue } from '../queue.ts';
import { finishRun, messageConnection, startRun } from '../status.ts';
import type { PairingProblem } from '../pairing.ts';
import { arrivalReader, HISTORY_WAITS } from './arrivals.ts';
import { makeDirectory } from './directory.ts';
import { refuseFrame, type Frame } from './gate.ts';
import { accountOf, attempts, linkedTo, WhatsAppLogin, type BaileysLogin, type Creds } from './login.ts';
import { isIgnoredChat, toMessages, type Arrival, type BaileysRead, type Stanza, type WireMessage } from './read.ts';

interface SignalRepository {
  decryptMessage(args: { ciphertext: Uint8Array } & Record<string, unknown>): Promise<Uint8Array>;
  decryptGroupMessage(args: { msg: Uint8Array } & Record<string, unknown>): Promise<Uint8Array>;
  lidMapping: { getPNForLID(lid: string): Promise<string | null | undefined> };
}
export interface Socket {
  ws: { on(event: 'frame', listener: (frame: Stanza | Uint8Array) => void): void; on(event: 'open', listener: () => void): void };
  ev: { on(event: string, listener: (value: any) => void): void };
  signalRepository: SignalRepository;
  requestPairingCode(phone: string): Promise<string>;
  groupMetadata(id: string): Promise<{ subject?: string; participants?: Array<{ id: string; lid?: string; phoneNumber?: string }> }>;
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
  /** Accounts that are linked here already, under another name. */
  others?: readonly string[];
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
  /**
   * WhatsApp may take a device that keeps coming back for an attack. So the pauses after connections it ended soon grow up
   * to `mostRefused`; after `tries` of them GBrain stops, and looks only once in `givenUp` whether it is over. A
   * connection that held for `steady` begins the count anew. A network that doesn't reach WhatsApp doesn't count.
   */
  mostRefused: 15 * 60_000, tries: 12, givenUp: 24 * 60 * 60_000, steady: 5 * 60_000,
  /** How long nothing that arrives may be decryptable before the owner sees it, and before he is asked for a new link. */
  unreadable: 10 * 60_000, outdated: 24 * 60 * 60_000,
  /** How long WhatsApp and the sender's phone get to send a message again that could not be decrypted. */
  unread: 24 * 60 * 60_000,
  ...HISTORY_WAITS };
/** Longer than two reports, so that one late report isn't shown as a dead collector. */
const GOOD_FOR = 2 * 60_000 + 15_000;
/** A link that is over stays over: nobody reports again before the owner has linked anew, so that report counts until then. */
const UNTIL_LINKED = 10 * 365 * 86_400_000;
/**
 * WhatsApp's answers that are about this link or this account. They end the login for good: another try, even one a day,
 * could make a block worse. Every other answer (428, 408, 440, 500, 503 and any number nobody has seen yet) and a
 * connection that just closes count as out of reach, and so does any number that came from before WhatsApp itself spoke,
 * such as a proxy's 403.
 */
const LOGIN_OVER: Readonly<Record<number, { code: string; message: string }>> = {
  401: { code: 'logged_out', message: 'WhatsApp ended the link to this server.' },
  402: { code: 'logged_out', message: 'WhatsApp has blocked this account for a time. WhatsApp on the phone says for how long.' },
  403: { code: 'logged_out', message: 'WhatsApp refused this account.' },
  406: { code: 'logged_out', message: 'WhatsApp has blocked this account. WhatsApp on the phone says more.' },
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

/** A message nobody sent again in time leaves a line in its chat that one is missing. */
async function giveUpUnread(queue: MessageQueue, directory: ReturnType<typeof makeDirectory>, baileys: Baileys, before: number): Promise<void> {
  for (const row of queue.db.query<{ id: string; wire: string }, [number]>('SELECT id,wire FROM unread WHERE since<?').all(before)) {
    const [message] = await toMessages({ ...JSON.parse(row.wire) as WireMessage, message: { conversation: '' } }, directory, baileys, Date.now());
    queue.tx(() => {
      // A key of its own: should the message still arrive one day, it is added too.
      // The owner's phone may have handed it over in a message of its own.
      if (message && ![message.key, ...message.otherKeys ?? []].some(key => queue.sentAt(key) !== null)) queue.receive([{ ...message, key: `${message.key}?`, text: null, attachments: ['a message WhatsApp could not decrypt'] }]);
      queue.db.query('DELETE FROM unread WHERE id=?').run(row.id);
    });
  }
}

export function collectWhatsApp(options: WhatsAppOptions): WhatsAppCollector {
  const { queue, baileys, abort } = options;
  const waits = { ...WAITS, ...options.waits };
  const emit = options.emit ?? (() => {});
  if (options.pair && WhatsAppLogin.exists(queue)) throw new Error('WhatsApp is linked already; a second link would replace it.');
  const login = new WhatsAppLogin(queue, options.key, baileys, abort);
  const stopping = new AbortController();
  let socket: Socket | null = null;
  let open = false;
  let openedAt = 0;
  queue.db.exec('CREATE TABLE IF NOT EXISTS unread (id TEXT PRIMARY KEY, wire TEXT NOT NULL, since INTEGER NOT NULL)');
  // silent-read-ok: a number that can't be looked up now leaves the chat under its hidden ID, and `same` joins the two once it is known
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

  const ending = new AbortController();
  const arrivals = arrivalReader(queue, directory, baileys, ending.signal, waits, async message => {
    if (message.group && !message.chatName) message.chatName = await groupName(message.chat);
  });
  let fetching: Promise<void> | null = null;
  let reading: Promise<void> = Promise.resolve();
  const read = (retry = false) => {
    reading = reading.then(async () => {
      const { added, late } = await arrivals.read(retry);
      received += added;
      if (retry || late) fetchHistory();
    }).catch(error => abort(error));
    return reading;
  };
  /** The parts of the history that could not be fetched in their turn: nothing waits for them. */
  const fetchHistory = () => {
    fetching ??= arrivals.history().then(({ added }) => { received += added; }).catch(error => abort(error)).finally(() => { fetching = null; });
  };

  const askedGroups = new Set<string>();
  async function groupName(id: string): Promise<string | null> {
    const name = directory.name(id);
    if (name || !open || !socket || askedGroups.has(id)) return name;
    askedGroups.add(id);
    // silent-read-ok: a group whose name can't be read now is shown by its ID, and its messages are saved all the same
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

  const own = () => [login.creds.me?.id, login.creds.me?.lid];
  const isOwn = (id: string) => own().some(mine => !!mine && accountOf(mine) === accountOf(id));

  /** One connection, from connecting until it closes; gives WhatsApp's reason. */
  async function connect(): Promise<{ code: number; reached: boolean; wasOpen: boolean; held: boolean }> {
    const current = baileys.makeWASocket({
      auth: { creds: login.creds, keys: login.keys }, logger: silent, markOnlineOnConnect: false, syncFullHistory: false,
      shouldIgnoreJid: isIgnoredChat, shouldSyncHistoryMessage: () => false, enableRecentMessageCache: false,
      getMessage: async () => undefined,
      // The name in the phone's list of linked devices. A link by phone code is refused under a name of our own.
      ...(options.pair?.method === 'qr' ? { browser: ['GBrain', 'Chrome', '1.0'] } : {}),
      ...(version ? { version } : {}), ...options.connection, makeSignalRepository: keepingRepository, beforeReceipt, refuseFrame: (frame: Frame) => {
        const refused = refuseFrame(frame, own());
        if (frame.tag === 'ack' && frame.attrs.class === 'message' && frame.attrs.error) try { givenUp(frame.attrs); } catch (error) { abort(error); }
        return refused;
      },
    });
    socket = current;
    let wasOpen = false;
    let asked = false;
    let reached = false;
    return new Promise(resolve => {
      current.ws.on('open', () => { reached = true; attempts.set(queue, attempts.of(queue).n + 1); });
      current.ws.on('frame', frame => {
        if (frame instanceof Uint8Array) return;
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
      // Names and numbers of another person's phone are none of the owner's, whatever it is connected for.
      const learn = (event: string, listener: (value: any) => void) => current.ev.on(event, value => { if (!foreign()) listener(value); });
      learn('lid-mapping.update', ({ lid, pn }) => directory.same(baileys.jidNormalizedUser(lid), baileys.jidNormalizedUser(pn)));
      const contacts = (list: Array<{ id?: string; name?: string; notify?: string }>) => {
        for (const { id, name, notify } of list) if (id && (name || notify)) directory.rename(baileys.jidNormalizedUser(id), (name ?? notify)!, !!name);
      };
      learn('contacts.upsert', contacts);
      learn('contacts.update', contacts);
      const groups = (list: Array<{ id?: string; subject?: string }>) => { for (const { id, subject } of list) if (id && subject) directory.rename(id, subject, true); };
      learn('groups.upsert', groups);
      learn('groups.update', groups);
      current.ev.on('connection.update', (update: { qr?: string; isNewLogin?: boolean; connection?: string; lastDisconnect?: { error?: { output?: { statusCode?: number } } } }) => {
        if (update.qr && options.pair) {
          if (options.pair.method === 'qr') {
            emit({ type: 'code', code: update.qr, expires_at: new Date(Date.now() + (codes++ === 0 ? 60_000 : 20_000)).toISOString() });
          } else if (!asked) {
            asked = true;
            current.requestPairingCode(options.pair.phone).then(code => { codes++; emit({ type: 'code', code, expires_at: null }); },
              () => { problem = { code: 'refused', message: 'WhatsApp gave no code for this number.' }; void current.end(); });
          }
        }
        if (update.isNewLogin) {
          paired = true;
          const account = accountOf(login.creds.me?.id ?? '');
          const before = queue.get('account');
          if (options.others?.includes(account)) problem = { code: 'linked_here', message: 'That phone is linked here already, as another number.' };
          else if (before && before !== account) problem = OTHER_ACCOUNT;
          else emit({ type: 'finishing' });
        }
        if (update.connection === 'open') {
          open = wasOpen = true;
          openedAt = Date.now();
          opened();
        }
        if (update.connection === 'close') {
          const holds = held();
          open = false;
          resolve({ code: update.lastDisconnect?.error?.output?.statusCode ?? 0, reached, wasOpen, held: holds });
        }
      });
    });
  }

  /** The web client's version WhatsApp itself offers, once it has refused the library's. */
  let version: number[] | null = null;
  const renewVersion = async (): Promise<boolean> => {
    // silent-read-ok: without a newer version the refusal counts, and the owner is told that WhatsApp can't be reached
    const newest = await (options.newestVersion ?? (() => baileys.fetchLatestWaWebVersion()))().catch(() => null);
    if (!newest?.isLatest || newest.version.join() === version?.join()) return false;
    version = newest.version;
    return true;
  };
  let codes = 0;
  const OTHER_ACCOUNT = { code: 'other_account', message: 'That phone uses another WhatsApp account than the messages here. Link it as another number beside this one.' };
  /** A saved login counts only for the account whose link was finished last: the one of an attempt that was cut off may be another phone's. */
  let problem: PairingProblem | null = options.pair || accountOf(login.creds.me?.id ?? '') === queue.get('account') ? null : OTHER_ACCOUNT;
  /** The phone has accepted this device; from here on a lost connection is made again. */
  let paired = false;
  /** This login has been connected and is the owner's. */
  let linked = !options.pair && !problem;
  let unlinking = false;
  let pausing: AbortController | null = null;
  const foreign = () => problem?.code === 'other_account' || problem?.code === 'linked_here';
  const opened = () => {
    // Connected only to say goodbye: that is no working link, and it turns nothing on.
    if (unlinking) return;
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
  /** A connection that has lasted ends the count of those that didn't. */
  const held = (): boolean => {
    if (!open || Date.now() - openedAt < waits.steady) return false;
    if (attempts.of(queue).n) attempts.set(queue, 0);
    return true;
  };
  const report = () => {
    if (!open || unlinking || foreign()) return;
    held();
    const row = unreadable();
    const age = row ? Date.now() - row.since : 0;
    // Where connections kept ending, one that is open works only once it has held: no flicker between the two.
    if (!row && attempts.of(queue).n > 2 && ['service_unreachable', 'turned_away'].includes(messageConnection(queue).problem?.code ?? '')) return;
    finishRun(queue, run, !row || age < waits.unreadable ? { ok: true, received }
      : age < waits.outdated || row.n < 3 ? { ok: false, received, code: 'cannot_decrypt', message: 'WhatsApp messages arrive that GBrain can’t decrypt yet. It has asked for them again.' }
      : { ok: false, received, code: 'login_outdated', message: 'GBrain can’t decrypt WhatsApp messages any more. Turn WhatsApp off and link it again.' }, GOOD_FOR);
  };
  const failed = (code: string, message: string, goodFor = GOOD_FOR) => finishRun(queue, startRun(queue), { ok: false, code, message }, goodFor);

  /** `unreached`: how many times in a row the network did not get as far as WhatsApp. */
  async function pauseAfter(unreached: number, elsewhere = false, started = false): Promise<void> {
    if (unlinking) return;
    const { n, last } = attempts.of(queue);
    const doubled = (times: number, most: number) => (times ? Math.min(most, waits.first * 2 ** (times - 1)) : 0);
    const gaveUp = n >= waits.tries;
    const refused = gaveUp ? waits.givenUp : Math.max(doubled(n, waits.mostRefused), elsewhere ? waits.mostRefused : 0);
    // A clock that was put back must not make the pause longer.
    const wait = Math.max(doubled(unreached, waits.most), Math.min(refused, last + refused - Date.now()));
    if (wait <= 0) return;
    // Starts of the server itself are in the count too, and they are no trouble with WhatsApp.
    if (linked && (gaveUp || (!started && (elsewhere || n > 2 || unreached > 2)))) {
      const [code, message] = gaveUp ? ['turned_away', 'WhatsApp ended the connection many times in a row, so GBrain has stopped trying and looks once a day. New messages wait at WhatsApp.']
        : elsewhere ? ['service_unreachable', `Another program is using this WhatsApp link. GBrain tries again in ${Math.ceil(wait / 60_000)} minutes.`]
        : ['service_unreachable', n > 2 ? 'WhatsApp keeps ending the connection. GBrain tries again after growing pauses.' : 'WhatsApp can’t be reached. GBrain keeps trying.'];
      failed(code!, message!, wait + waits.steady + GOOD_FOR);
    }
    pausing = new AbortController();
    await pause(wait, AbortSignal.any([stopping.signal, pausing.signal]));
  }

  async function collect(): Promise<void> {
    void read(true);
    let ticks = 0;
    const reports = setInterval(() => {
      try {
        report();
        // An arrival that could not be read, such as a history the network cut off, gets another try.
        void read(++ticks % 12 === 0);
        void giveUpUnread(queue, directory, baileys, Date.now() - waits.unread).catch(abort);
      } catch (error) { abort(error); }
    }, waits.report);
    try {
      if (options.pair) attempts.set(queue, 0);
      else await pauseAfter(0, false, true);
      for (let failures = 0, restarted = false; !stopping.signal.aborted;) {
        const { n: before } = attempts.of(queue);
        const { code, reached, wasOpen, held: lasted } = await connect();
        if (stopping.signal.aborted || unlinking || (foreign() && wasOpen)) break;
        if (code === TOO_OLD && await renewVersion()) { attempts.set(queue, before); continue; }
        if (!linked && !paired) {
          if (!problem && !codes) problem = { code: 'service_unreachable', message: 'WhatsApp can’t be reached.' };
          break;
        }
        if (lasted) restarted = false;
        // Part of every link, and now and then later; a second one before a connection has held waits like any other.
        if (code === RESTART && !restarted) { restarted = true; attempts.set(queue, lasted ? 0 : before); continue; }
        const over = reached ? LOGIN_OVER[code] : undefined;
        if (over) {
          if (linked) {
            failed(over.code, over.message, UNTIL_LINKED);
            WhatsAppLogin.forget(queue);
          } else problem ??= { code: 'refused', message: over.message };
          break;
        }
        failures = reached ? 1 : failures + 1;
        if (!linked && attempts.of(queue).n > waits.tries) { problem ??= { code: 'service_unreachable', message: 'WhatsApp ended the connection each time.' }; break; }
        await pauseAfter(failures, code === USED_ELSEWHERE);
      }
    } finally {
      clearInterval(reports);
      ending.abort();
      await reading;
      await fetching;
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
      pausing?.abort();
      for (let waited = 0; !open && waited < waits.unlink; waited += 100) await pause(100, stopping.signal);
      const told = open && await socket!.logout().then(() => true, () => false);
      await end();
      WhatsAppLogin.forget(queue);
      return told;
    },
  };
}
