/**
 * A made-up WhatsApp server and the phones behind it, for running the real client against without a network. It speaks
 * the Noise handshake and the binary stanzas, encrypts messages with the Signal protocol, and keeps every stanza the
 * client sent. The library (`b`) is the pinned one; everything here is invented.
 */
import { createHash, randomBytes } from 'node:crypto';

type Any = any;
export interface Node { tag: string; attrs: Record<string, string>; content?: Node[] | Uint8Array | string }
const HEADER = Buffer.from([87, 65, 6, 3]);
const sha = (...parts: Uint8Array[]) => createHash('sha256').update(Buffer.concat(parts)).digest();
export const child = (node: Node | undefined, tag: string): Node | undefined => (Array.isArray(node?.content) ? node.content.find(c => c.tag === tag) : undefined);
const bytes = (node: Node | undefined) => Buffer.from(node!.content as Uint8Array);
const number = (value: Uint8Array) => value.reduce((n, b) => n * 256 + b, 0);

/** The server's half of Noise_XX_25519_AESGCM_SHA256. */
class Noise {
  private hash = Buffer.from('Noise_XX_25519_AESGCM_SHA256\0\0\0\0');
  private chain = this.hash;
  private key = this.hash;
  private n = 0;
  private send: { key: Buffer; n: number } | null = null;
  private receive: { key: Buffer; n: number } | null = null;
  constructor(private readonly b: Any) {}
  private iv(n: number) { const iv = Buffer.alloc(12); iv.writeUInt32BE(n, 8); return iv; }
  add(data: Uint8Array) { this.hash = sha(this.hash, data); }
  mix(shared: Uint8Array) {
    const out = Buffer.from(this.b.hkdf(shared, 64, { salt: this.chain, info: '' }));
    this.chain = out.subarray(0, 32); this.key = out.subarray(32); this.n = 0;
  }
  seal(data: Uint8Array) { const out = this.b.aesEncryptGCM(data, this.key, this.iv(this.n++), this.hash); this.add(out); return out as Buffer; }
  open(data: Uint8Array) { const out = this.b.aesDecryptGCM(data, this.key, this.iv(this.n++), this.hash); this.add(data); return out as Buffer; }
  finish() {
    const out = Buffer.from(this.b.hkdf(new Uint8Array(0), 64, { salt: this.chain, info: '' }));
    this.receive = { key: out.subarray(0, 32), n: 0 }; this.send = { key: out.subarray(32), n: 0 };
  }
  sealFrame(data: Uint8Array) { return this.b.aesEncryptGCM(data, this.send!.key, this.iv(this.send!.n++), new Uint8Array(0)) as Buffer; }
  openFrame(data: Uint8Array) { return this.b.aesDecryptGCM(data, this.receive!.key, this.iv(this.receive!.n++), new Uint8Array(0)) as Buffer; }
}

/** One phone (or another device of the owner): its own keys and the sessions it has with others. */
export class Phone {
  readonly creds: Any;
  readonly repository: Any;
  private known = false;
  constructor(readonly b: Any, readonly pn: string, readonly lid: string, readonly name: string) {
    this.creds = b.initAuthCreds();
    const rows = new Map<string, unknown>();
    const quiet: Any = { level: 'silent', child: () => quiet, trace() {}, debug() {}, info() {}, warn() {}, error() {} };
    const store = {
      get: async (type: string, ids: string[]) => Object.fromEntries(ids.filter(id => rows.has(`${type}/${id}`)).map(id => [id, rows.get(`${type}/${id}`)])),
      set: async (data: Any) => { for (const [type, records] of Object.entries<Any>(data)) for (const [id, value] of Object.entries(records)) { if (value) rows.set(`${type}/${id}`, value); else rows.delete(`${type}/${id}`); } },
    };
    const keys = b.addTransactionCapability(store, quiet, { maxCommitRetries: 1, delayBetweenTriesMs: 1 });
    this.repository = b.DEFAULT_CONNECTION_CONFIG.makeSignalRepository({ creds: this.creds, keys }, quiet, async () => []);
  }

  /** Encrypts for the linked device, with one of the one-time keys it uploaded the first time. */
  async seal(to: MadeUpDevice, message: Any): Promise<Node> {
    if (!this.known) { await this.repository.injectE2ESession({ jid: to.jid, session: to.bundle() }); this.known = true; }
    const { type, ciphertext } = await this.repository.encryptMessage({ jid: to.jid, data: this.b.encodeWAMessage(message) });
    return { tag: 'enc', attrs: { v: '2', type }, content: ciphertext };
  }
  forgetSession() { this.known = false; }
  /** Starts anew with the keys the device put into its request for a message. */
  async renew(to: MadeUpDevice, session: Any) { await this.repository.injectE2ESession({ jid: to.jid, session }); this.known = true; }

  /** What this phone needs to give a sender for a first message. */
  keys(): Node[] {
    const { signedIdentityKey, signedPreKey, registrationId } = this.creds;
    const big = (n: number, size: number) => { const b = Buffer.alloc(size); b.writeUIntBE(n, 0, size); return b; };
    return [{ tag: 'registration', attrs: {}, content: big(registrationId, 4) }, { tag: 'type', attrs: {}, content: Buffer.from([5]) }, { tag: 'identity', attrs: {}, content: signedIdentityKey.public },
      { tag: 'skey', attrs: {}, content: [{ tag: 'id', attrs: {}, content: big(signedPreKey.keyId, 3) }, { tag: 'value', attrs: {}, content: signedPreKey.keyPair.public }, { tag: 'signature', attrs: {}, content: signedPreKey.signature }] }];
  }
  /** The messages this phone could read, as they were written. */
  readonly inbox: Any[] = [];
  async receive(from: MadeUpDevice, group: string | null, parts: Node[]) {
    for (const { tag, attrs, content } of parts) {
      if (tag !== 'enc') continue;
      const plain = attrs.type === 'skmsg' ? await this.repository.decryptGroupMessage({ group, authorJid: from.jid, msg: content }) : await this.repository.decryptMessage({ jid: from.jid, type: attrs.type, ciphertext: content });
      const message = this.b.proto.Message.decode(this.b.unpadRandomMax16(plain));
      if (message.senderKeyDistributionMessage) await this.repository.processSenderKeyDistributionMessage({ item: message.senderKeyDistributionMessage, authorJid: from.jid });
      const said = this.b.extractMessageContent(message.deviceSentMessage?.message ?? message);
      if (said?.extendedTextMessage || said?.conversation) this.inbox.push(said.extendedTextMessage?.text ?? said.conversation);
    }
  }

  /** `withKey`: false when the device has had this phone's key for the group already. */
  async sealForGroup(to: MadeUpDevice, group: string, message: Any, withKey = true): Promise<Node[]> {
    const own = this.pn;
    if (!withKey) return [await this.groupPart(group, message)];
    const distribution = await this.repository.getSenderKeyDistributionMessage({ group, meId: own });
    const hello = await this.seal(to, { senderKeyDistributionMessage: { groupId: group, axolotlSenderKeyDistributionMessage: distribution } });
    return [hello, await this.groupPart(group, message)];
  }
  private async groupPart(group: string, message: Any): Promise<Node> {
    const sealed = await this.repository.encryptGroupMessage({ group, meId: this.pn, data: this.b.encodeWAMessage(message) });
    return { tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: sealed.ciphertext ?? sealed };
  }
}

/** What the server knows of the linked device. */
export class MadeUpDevice {
  jid = '';
  registrationId = 0;
  identity = Buffer.alloc(0);
  noiseKey = Buffer.alloc(0);
  signed: Any = null;
  preKeys: Array<{ keyId: number; publicKey: Buffer }> = [];
  usedPreKeys: number[] = [];
  constructor(private readonly b: Any) {}
  bundle() {
    const preKey = this.preKeys.shift();
    if (preKey) this.usedPreKeys.push(preKey.keyId);
    return { registrationId: this.registrationId, identityKey: this.b.generateSignalPubKey(this.identity), signedPreKey: this.signed, ...(preKey ? { preKey } : {}) };
  }
}

export class MadeUpWhatsApp {
  readonly rootKey: Any;
  /** Every stanza the client sent, oldest first, over all connections. */
  readonly frames: Node[] = [];
  readonly device: MadeUpDevice;
  /** Messages the server still holds: sent again at every new connection until the client says it has them. */
  readonly held = new Map<string, Node>();
  readonly groups = new Map<string, { subject: string; people: Array<{ lid: string; pn: string }> }>();
  /** Answers a request to create a group; null leaves it without an answer. */
  createGroup: (name: string, people: string[]) => Node[] | null = (name, people) => this.newGroup(name, people);
  /** Numbers it answers for with another one. */
  readonly knownAs = new Map<string, string>();
  linkedJid: string | null = null;
  connections = 0;
  /** Called for each stanza before it is answered. */
  onFrame: (node: Node) => void | Promise<void> = () => {};
  /** Refuses new logins with this reason, as after the owner removed the device. */
  refuseLogin: string | null = null;
  /** The oldest version of the web client it still takes. */
  oldestRevision = 0;
  private server: ReturnType<typeof Bun.serve> | null = null;
  private socket: { node(node: Node): void; close(): void } | null = null;
  private readonly serverKey: Any;
  private chainBytes: Uint8Array;
  private waiters: Array<{ match(node: Node): boolean; resolve(node: Node): void }> = [];
  loggedIn = false;

  constructor(readonly b: Any, readonly owner: Phone, readonly ownDevice = 7) {
    const { Curve, proto } = b;
    this.device = new MadeUpDevice(b);
    this.rootKey = Curve.generateKeyPair();
    this.serverKey = Curve.generateKeyPair();
    const middle = Curve.generateKeyPair();
    const D = proto.CertChain.NoiseCertificate.Details;
    const middleDetails = D.encode({ serial: 2, issuerSerial: 1, key: middle.public }).finish();
    const leafDetails = D.encode({ serial: 3, issuerSerial: 2, key: this.serverKey.public }).finish();
    this.chainBytes = proto.CertChain.encode({
      intermediate: { details: middleDetails, signature: Curve.sign(this.rootKey.private, middleDetails) },
      leaf: { details: leafDetails, signature: Curve.sign(middle.private, leafDetails) },
    }).finish();
  }

  /** What the client has to be told to accept this server. */
  get connection() {
    return { waWebSocketUrl: `ws://127.0.0.1:${this.server!.port}/ws/chat`, noiseCertificateRoot: { publicKey: this.rootKey.public.toString('base64'), serial: 1 } };
  }

  start(port = 0): this {
    const hub = this;
    this.server = Bun.serve<{ take(data: Uint8Array): void; gone(): void }, never>({
      port, hostname: '127.0.0.1',
      fetch(req, server) { return server.upgrade(req, { data: null as never }) ? undefined : new Response('no', { status: 400 }); },
      websocket: {
        open(ws) { ws.data = hub.accept(data => { ws.send(data); }, () => ws.close()); },
        message(ws, data) { ws.data.take(typeof data === 'string' ? Buffer.from(data) : data); },
        close(ws) { ws.data.gone(); },
      },
    });
    return this;
  }
  get port(): number { return this.server!.port!; }
  async stop() { this.socket?.close(); await this.server?.stop(true); this.server = null; }
  drop() { this.socket?.close(); }

  /** Resolves with the first stanza, sent already or later, that `match` accepts. */
  frame(match: (node: Node) => boolean, ms = 20_000): Promise<Node> {
    const before = this.frames.find(match);
    if (before) return Promise.resolve(before);
    return this.nextFrame(match, ms);
  }
  nextFrame(match: (node: Node) => boolean, ms = 20_000): Promise<Node> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the client never sent that')), ms);
      this.waiters.push({ match, resolve: node => { clearTimeout(timer); resolve(node); } });
    });
  }

  private accept(send: (data: Uint8Array) => void, close: () => void) {
    const { proto, Curve, encodeBinaryNode, decodeBinaryNode } = this.b;
    const noise = new Noise(this.b);
    const own = Curve.generateKeyPair();
    let buffer = Buffer.alloc(0);
    let step = 0;
    let clientEphemeral: Buffer;
    this.connections++;
    this.loggedIn = false;
    const frame = (data: Uint8Array) => { const head = Buffer.alloc(3); head.writeUIntBE(data.length, 0, 3); send(Buffer.concat([head, data])); };
    const connection = { node: (node: Node) => frame(noise.sealFrame(encodeBinaryNode(node))), close };
    const work: Array<() => Promise<void>> = [];
    let busy = false;
    const run = async () => { if (busy) return; busy = true; while (work.length) await work.shift()!().catch(error => { console.error('made-up WhatsApp:', error); close(); }); busy = false; };
    const frameIn = async (data: Buffer) => {
      if (step === 0) {
        noise.add(HEADER);
        clientEphemeral = Buffer.from(proto.HandshakeMessage.decode(data).clientHello.ephemeral);
        noise.add(clientEphemeral);
        noise.add(own.public);
        noise.mix(Curve.sharedKey(own.private, clientEphemeral));
        const key = noise.seal(this.serverKey.public);
        noise.mix(Curve.sharedKey(this.serverKey.private, clientEphemeral));
        const payload = noise.seal(this.chainBytes);
        frame(proto.HandshakeMessage.encode({ serverHello: { ephemeral: own.public, static: key, payload } }).finish());
        step = 1;
      } else if (step === 1) {
        const { clientFinish } = proto.HandshakeMessage.decode(data);
        const clientKey = noise.open(clientFinish.static);
        noise.mix(Curve.sharedKey(own.private, clientKey));
        const payload = proto.ClientPayload.decode(noise.open(clientFinish.payload));
        noise.finish();
        step = 2;
        this.socket = connection;
        if (Number(payload.userAgent.appVersion.tertiary) < this.oldestRevision) { connection.node({ tag: 'failure', attrs: { reason: '405', location: 'made-up' } }); setTimeout(() => connection.close(), 20); return; }
        if (payload.devicePairingData) this.register(payload, clientKey); else this.login(connection);
      } else {
        const node = await decodeBinaryNode(noise.openFrame(data)) as Node;
        this.frames.push(node);
        this.waiters = this.waiters.filter(w => { if (!w.match(node)) return true; w.resolve(node); return false; });
        await this.onFrame(node);
        this.answer(node, connection);
      }
    };
    return {
      take: (data: Uint8Array) => {
        buffer = Buffer.concat([buffer, data]);
        if (step === 0 && buffer.subarray(0, 4).equals(HEADER)) buffer = buffer.subarray(4);
        while (buffer.length >= 3) {
          const size = buffer.readUIntBE(0, 3);
          if (buffer.length < 3 + size) break;
          const body = Buffer.from(buffer.subarray(3, 3 + size));
          buffer = buffer.subarray(3 + size);
          work.push(() => frameIn(body));
        }
        void run();
      },
      gone: () => { if (this.socket === connection) { this.socket = null; this.loggedIn = false; } },
    };
  }

  // Linking

  private readonly refs = ['made-up-ref-1', 'made-up-ref-2', 'made-up-ref-3'];
  private linkCode: { wrapped: Buffer; serverKey: Buffer } | null = null;
  private primaryEphemeral: Any = null;
  /** Shown once per connection in a QR code; how many the server hands out. */
  refCount = 3;

  private register(payload: Any, noiseKey: Buffer) {
    const { eIdent, eRegid } = payload.devicePairingData;
    this.device.identity = Buffer.from(eIdent);
    this.device.registrationId = number(eRegid);
    this.device.noiseKey = Buffer.from(noiseKey);
    this.socket!.node({ tag: 'iq', attrs: { from: 's.whatsapp.net', type: 'set', id: 'pair-1' }, content: [{ tag: 'pair-device', attrs: {}, content: this.refs.slice(0, this.refCount).map(ref => ({ tag: 'ref', attrs: {}, content: Buffer.from(ref) })) }] });
  }

  /** The owner's phone scans the QR code. */
  scan(qr: string, by: Phone = this.owner) {
    const parts = qr.split(',');
    if (!parts[0]!.includes('made-up-ref')) throw new Error('not this server’s QR code');
    if (parts[1] !== this.device.noiseKey.toString('base64') || parts[2] !== this.device.identity.toString('base64')) throw new Error('the QR code holds other keys');
    this.accept_link(Buffer.from(parts[3]!, 'base64'), by);
  }

  /** The owner types the code on his phone. */
  async type(code: string, by: Phone = this.owner) {
    const { b } = this;
    const wrapped = this.linkCode!.wrapped;
    const key = async (salt: Uint8Array) => b.derivePairingCodeKey(code, salt);
    const companion = b.aesDecryptCTR(wrapped.subarray(48), await key(wrapped.subarray(0, 32)), wrapped.subarray(32, 48));
    this.primaryEphemeral = b.Curve.generateKeyPair();
    const salt = randomBytes(32); const iv = randomBytes(16);
    const mine = Buffer.concat([salt, iv, b.aesEncryptCTR(this.primaryEphemeral.public, await key(salt), iv)]);
    const finished = this.nextFrame(node => child(node, 'link_code_companion_reg')?.attrs.stage === 'companion_finish');
    this.socket!.node({ tag: 'notification', attrs: { from: 's.whatsapp.net', type: 'link_code_companion_reg', id: 'link-1', t: now() }, content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'primary_hello' }, content: [
      { tag: 'link_code_pairing_wrapped_primary_ephemeral_pub', attrs: {}, content: mine },
      { tag: 'primary_identity_pub', attrs: {}, content: by.creds.signedIdentityKey.public },
      { tag: 'link_code_pairing_ref', attrs: {}, content: Buffer.from('made-up-link') },
    ] }] });
    const bundle = bytes(child(child(await finished, 'link_code_companion_reg'), 'link_code_pairing_wrapped_key_bundle'));
    const shared = b.Curve.sharedKey(this.primaryEphemeral.private, companion);
    const opened = b.aesDecryptGCM(bundle.subarray(44), Buffer.from(b.hkdf(shared, 32, { salt: bundle.subarray(0, 32), info: 'link_code_pairing_key_bundle_encryption_key' })), bundle.subarray(32, 44), Buffer.alloc(0));
    const random = opened.subarray(64);
    const identity = b.Curve.sharedKey(by.creds.signedIdentityKey.private, this.device.identity);
    this.accept_link(Buffer.from(b.hkdf(Buffer.concat([shared, identity, random]), 32, { info: 'adv_secret' })), by);
  }

  private accept_link(advSecret: Buffer, by: Phone) {
    const { proto, Curve, hmacSign } = this.b;
    const details = proto.ADVDeviceIdentity.encode({ rawId: 1, timestamp: 1798050000, keyIndex: 1, deviceType: 0 }).finish();
    const account = by.creds.signedIdentityKey;
    const signed = proto.ADVSignedDeviceIdentity.encode({ details, accountSignatureKey: account.public, accountSignature: Curve.sign(account.private, Buffer.concat([Buffer.from([6, 0]), details, this.device.identity])) }).finish();
    const identity = proto.ADVSignedDeviceIdentityHMAC.encode({ details: signed, hmac: hmacSign(signed, advSecret) }).finish();
    const at = (id: string) => id.replace('@', `:${this.ownDevice}@`);
    this.linkedJid = this.device.jid = at(by.pn);
    const reply = this.nextFrame(node => node.tag === 'iq' && node.attrs.id === 'pair-2');
    this.socket!.node({ tag: 'iq', attrs: { from: 's.whatsapp.net', type: 'set', id: 'pair-2', t: now() }, content: [{ tag: 'pair-success', attrs: {}, content: [
      { tag: 'device-identity', attrs: {}, content: identity }, { tag: 'device', attrs: { jid: at(by.pn), lid: at(by.lid) } }, { tag: 'platform', attrs: { name: 'made-up' } },
    ] }] });
    this.lid = at(by.lid);
    void reply.then(() => { this.socket?.node({ tag: 'stream:error', attrs: { code: '515' } }); setTimeout(() => this.socket?.close(), 50); });
  }
  private lid = '';

  /** A phone that wants a passkey, or any other stanza while linking. */
  sendNode(node: Node) { this.socket!.node(node); }

  // Being linked

  private login(connection: { node(node: Node): void; close(): void }) {
    if (this.refuseLogin || !this.linkedJid) { connection.node({ tag: 'failure', attrs: { reason: this.refuseLogin ?? '401', location: 'made-up' } }); setTimeout(() => connection.close(), 20); return; }
    connection.node({ tag: 'success', attrs: { t: now(), props: '1', companion_enc_static: 'x', lid: this.lid, display_name: 'Owner' } });
  }

  /** Whether the senders' phones are there to send a message again that this device could not decrypt. */
  resend = true;
  /** The IDs this device asked for again, with how often. */
  readonly askedAgain: string[] = [];
  private readonly sent = new Map<string, { from: Phone; attrs: Record<string, string>; seal(): Promise<Node[]> }>();
  private async sendAgain(node: Node) {
    const id = node.attrs.id!;
    this.askedAgain.push(id);
    this.held.delete(id);
    const message = this.sent.get(id);
    if (!message || !this.resend) return;
    const session = this.b.extractE2ESessionFromRetryReceipt(node);
    if (session) await message.from.renew(this.device, session);
    this.deliver({ tag: 'message', attrs: message.attrs, content: await message.seal() });
  }

  people: Phone[] = [];
  private person = (jid: string) => this.people.find(p => [p.pn, p.lid].some(id => id.split('@')[0] === jid.split(/[:@]/)[0] && id.endsWith(jid.split('@')[1]!)));
  /** How the server answers a message the client sends: it takes it, refuses it with an error, or the connection is gone. */
  answersMessage: 'take' | 'refuse' | 'cut' = 'take';
  private async takeMessage(node: Node, connection: { node(node: Node): void; close(): void }) {
    if (node.attrs.category === 'peer') return;
    if (this.answersMessage === 'cut') { connection.close(); return; }
    if (this.answersMessage === 'refuse') { connection.node({ tag: 'ack', attrs: { class: 'message', id: node.attrs.id!, from: node.attrs.to!, error: '463', t: now() } }); return; }
    const parts = node.content as Node[];
    const group = node.attrs.to!.endsWith('@g.us') ? node.attrs.to! : null;
    const own = parts.filter(p => p.tag === 'enc');
    for (const to of (child(node, 'participants')?.content ?? []) as Node[]) await this.person(to.attrs.jid!)!.receive(this.device, group, to.content as Node[]);
    // A copy for one phone that asked for it again.
    if (!group && own.length) await this.person(node.attrs.to!)!.receive(this.device, null, own);
    if (group) for (const p of this.groups.get(group)!.people as Phone[]) await p.receive(this.device, group, own);
    connection.node({ tag: 'ack', attrs: { class: 'message', id: node.attrs.id!, from: node.attrs.to!, t: now() } });
  }

  private answer(node: Node, connection: { node(node: Node): void; close(): void }) {
    if (node.tag === 'message') { this.takeMessage(node, connection).catch(error => { console.error('made-up WhatsApp could not read a message:', error); connection.close(); }); return; }
    if (node.tag === 'receipt' && node.attrs.type === 'retry') { void this.sendAgain(node); return; }
    if ((node.tag === 'ack' && node.attrs.class === 'message') || (node.tag === 'receipt' && node.attrs.type !== 'retry')) { this.held.delete(node.attrs.id!); return; }
    if (node.tag !== 'iq' || node.attrs.type === 'result') return;
    const reply = (content?: Node[]) => connection.node({ tag: 'iq', attrs: { from: 's.whatsapp.net', type: 'result', id: node.attrs.id! }, ...(content ? { content } : {}) });
    const first = Array.isArray(node.content) ? node.content[0] : undefined;
    switch (`${node.attrs.xmlns} ${node.attrs.type}`) {
      case 'encrypt get':
        if (first?.tag === 'key') { reply([{ tag: 'list', attrs: {}, content: (first.content as Node[]).map(({ attrs }) => ({ tag: 'user', attrs: { jid: attrs.jid! }, content: this.person(attrs.jid!)!.keys() })) }]); return; }
        reply([first?.tag === 'count' ? { tag: 'count', attrs: { value: String(this.device.preKeys.length) } } : { tag: 'digest', attrs: {} }]); return;
      case 'encrypt set': {
        const list = child(node, 'list');
        const signed = child(node, 'skey');
        if (list) this.device.preKeys.push(...(list.content as Node[]).map(key => ({ keyId: number(bytes(child(key, 'id'))), publicKey: this.b.generateSignalPubKey(bytes(child(key, 'value'))) })));
        if (signed) this.device.signed = { keyId: number(bytes(child(signed, 'id'))), publicKey: this.b.generateSignalPubKey(bytes(child(signed, 'value'))), signature: bytes(child(signed, 'signature')) };
        reply(); return;
      }
      case 'w:m set':
        reply([{ tag: 'media_conn', attrs: { auth: 'made-up', ttl: '3600' }, content: [{ tag: 'host', attrs: { hostname: '127.0.0.1' } }] }]);
        this.loggedIn = true;
        connection.node({ tag: 'ib', attrs: { from: 's.whatsapp.net' }, content: [{ tag: 'offline_preview', attrs: { count: String(this.held.size) } }] });
        for (const held of this.held.values()) connection.node({ ...held, attrs: { ...held.attrs, offline: '1' } });
        connection.node({ tag: 'ib', attrs: { from: 's.whatsapp.net' }, content: [{ tag: 'offline', attrs: { count: String(this.held.size) } }] });
        return;
      case 'w:g2 set': {
        const answer = this.createGroup(first!.attrs.subject!, (first!.content as Node[]).map(p => p.attrs.jid!));
        if (answer) reply(answer);
        return;
      }
      case 'w:g2 get': {
        const group = this.groups.get(node.attrs.to!);
        reply(group ? [{ tag: 'group', attrs: { id: node.attrs.to!.split('@')[0]!, subject: group.subject, creation: now(), s_t: now(), addressing_mode: 'lid' }, content: group.people.map(p => ({ tag: 'participant', attrs: { jid: p.lid, phone_number: p.pn } })) }] : [{ tag: 'error', attrs: { code: '404', text: 'item-not-found' } }]);
        return;
      }
      case 'usync get': {
        const users = (child(first, 'list')?.content ?? []) as Node[];
        const asked = ((child(first, 'query')?.content ?? []) as Node[]).map(p => p.tag);
        const list = users.flatMap(user => {
          const phone = child(user, 'contact')?.content;
          const jid = user.attrs.jid ?? `${Buffer.from(phone as Uint8Array ?? '').toString().replace(/\D/g, '')}@s.whatsapp.net`;
          const who = this.person(jid);
          return [{ tag: 'user', attrs: { jid: this.knownAs.get(jid) ?? jid }, content: asked.flatMap((tag): Node[] => tag === 'contact' ? [{ tag, attrs: { type: who ? 'in' : 'out' } }] : !who ? []
            : tag === 'lid' ? [{ tag, attrs: { val: who.lid } }]
            : tag === 'devices' ? [{ tag, attrs: {}, content: [{ tag: 'device-list', attrs: {}, content: [{ tag: 'device', attrs: { id: '0' } }] }] }] : []) }];
        });
        reply([{ tag: 'usync', attrs: {}, content: [{ tag: 'result', attrs: {} }, { tag: 'list', attrs: {}, content: list }] }]);
        return;
      }
      case 'md set':
        if (first?.tag === 'remove-companion-device') { this.linkedJid = null; reply(); return; }
        if (first?.attrs.stage === 'companion_hello') {
          this.linkCode = { wrapped: bytes(child(first, 'link_code_pairing_wrapped_companion_ephemeral_pub')), serverKey: bytes(child(first, 'companion_server_auth_key_pub')) };
          reply([{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'link_code_pairing_ref', attrs: {}, content: Buffer.from('made-up-link') }] }]);
          return;
        }
        reply(); return;
      case 'w:sync:app:state set': reply([{ tag: 'sync', attrs: {}, content: [] }]); return;
      default: reply();
    }
  }

  /** Creates a group as WhatsApp does; whoever is in `kept` can't be added. */
  newGroup(name: string, people: string[], kept: readonly string[] = []): Node[] {
    const id = `12036399900000000${this.groups.size}`;
    const members = [this.owner, ...people.map(jid => this.person(jid)!)];
    this.groups.set(`${id}@g.us`, { subject: name, people: members.filter(p => !kept.includes(p.pn)) });
    return [{ tag: 'group', attrs: { id, subject: name, creation: now(), s_t: now(), addressing_mode: 'lid' }, content: members.map(p => ({ tag: 'participant', attrs: { jid: p.lid, phone_number: p.pn, ...(kept.includes(p.pn) ? { error: '403' } : {}) } })) }];
  }

  /** Puts a message on the server; it goes out now when the client is there. */
  deliver(node: Node) {
    this.held.set(node.attrs.id!, node);
    if (this.loggedIn) this.socket?.node(node);
  }

  private next = 0;
  id(): string { return `3EB0MADEUP${String(++this.next).padStart(4, '0')}`; }

  async direct(from: Phone, message: Any, over: Record<string, string> = {}): Promise<string> {
    const id = over.id ?? this.id();
    return this.send(id, from, { id, from: from.pn, sender_lid: from.lid, t: now(), type: 'text', notify: from.name, ...over }, async () => [await from.seal(this.device, message)]);
  }
  /** Something the owner wrote on his phone. */
  async own(to: string, message: Any, over: Record<string, string> = {}): Promise<string> {
    const id = this.id();
    this.deliver({ tag: 'message', attrs: { id, from: this.owner.pn, recipient: to, t: now(), type: 'text', ...over }, content: [await this.owner.seal(this.device, { deviceSentMessage: { destinationJid: to, message } })] });
    return id;
  }
  async group(from: Phone, group: string, message: Any, withKey = true): Promise<string> {
    const id = this.id();
    return this.send(id, from, { id, from: group, participant: from.lid, participant_pn: from.pn, addressing_mode: 'lid', t: now(), type: 'text', notify: from.name },
      () => from.sealForGroup(this.device, group, message), await from.sealForGroup(this.device, group, message, withKey));
  }
  private async send(id: string, from: Phone, attrs: Record<string, string>, seal: () => Promise<Node[]>, first?: Node[]): Promise<string> {
    this.sent.set(id, { from, attrs, seal });
    this.deliver({ tag: 'message', attrs, content: first ?? await seal() });
    return id;
  }
  /** Something the owner's phone tells this device itself, such as the history. */
  async peer(message: Any): Promise<string> {
    const id = this.id();
    this.deliver({ tag: 'message', attrs: { id, from: this.owner.pn, category: 'peer', t: now(), type: 'text' }, content: [await this.owner.seal(this.device, message)] });
    return id;
  }
}

const now = () => String(Math.floor(Date.now() / 1000));
