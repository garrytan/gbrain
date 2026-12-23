/**
 * A transaction-mode pooler that never resets session state between clients, as Supavisor behaves: a client's plain
 * `SET` stays on the shared server connection and the next client inherits it. PgBouncer cannot show this for
 * `default_transaction_read_only`, which it tracks and restores per client.
 *
 * It speaks enough of the wire protocol for gbrain's driver: clients connect without authentication, the pooler logs in
 * to Postgres with SCRAM, and a server connection returns to the pool when the server reports idle (ReadyForQuery `I`)
 * and every Sync or simple Query the client sent has been answered.
 */
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import net from 'node:net';

interface ServerConn { sock: net.Socket; client: ClientConn | null; buf: Buffer; params: Buffer; unanswered: number }
interface ClientConn { sock: net.Socket; server: ServerConn | null; queue: Buffer[]; buf: Buffer; started: boolean }

const EMPTY = Buffer.alloc(0);
const SSL_REQUEST = 80877103, CANCEL_REQUEST = 80877102, PROTOCOL_3 = 196608;

const int32 = (n: number) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const message = (type: string, body: Buffer) => Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);

/** Takes the complete typed messages off `conn.buf`. */
function* messages(conn: { buf: Buffer }): Generator<{ type: string; raw: Buffer }> {
  while (conn.buf.length >= 5) {
    const length = conn.buf.readInt32BE(1) + 1;
    if (conn.buf.length < length) return;
    const raw = Buffer.from(conn.buf.subarray(0, length));
    conn.buf = conn.buf.subarray(length);
    yield { type: String.fromCharCode(raw[0]!), raw };
  }
}

/** One server connection, logged in and idle. */
async function connectServer(url: URL, onMessages: (server: ServerConn, batch: Array<{ type: string; raw: Buffer }>) => void): Promise<ServerConn> {
  const password = decodeURIComponent(url.password);
  const server: ServerConn = { sock: net.connect(Number(url.port || 5432), url.hostname), client: null, buf: EMPTY, params: EMPTY, unanswered: 0 };
  server.sock.on('error', () => undefined);
  server.sock.once('connect', () => {
    const settings = Buffer.from(`user\0${decodeURIComponent(url.username)}\0database\0${url.pathname.slice(1)}\0\0`);
    server.sock.write(Buffer.concat([int32(settings.length + 8), int32(PROTOCOL_3), settings]));
  });
  await new Promise<void>((resolve, reject) => {
    let ready = false, clientFirst = '';
    server.sock.once('close', () => reject(new Error('server connection closed during login')));
    server.sock.on('data', (data: Buffer) => {
      server.buf = Buffer.concat([server.buf, data]);
      const batch: Array<{ type: string; raw: Buffer }> = [];
      for (const { type, raw } of messages(server)) {
        if (ready) { batch.push({ type, raw }); continue; }
        if (type === 'S') server.params = Buffer.concat([server.params, raw]);
        if (type === 'E') reject(new Error(`login refused: ${raw.toString()}`));
        if (type === 'Z') { ready = true; resolve(); }
        if (type !== 'R') continue;
        const kind = raw.readInt32BE(5);
        if (kind === 10) {
          clientFirst = `n=*,r=${randomBytes(18).toString('base64')}`;
          const initial = Buffer.from(`n,,${clientFirst}`);
          server.sock.write(message('p', Buffer.concat([Buffer.from('SCRAM-SHA-256\0'), int32(initial.length), initial])));
        } else if (kind === 11) {
          const serverFirst = raw.subarray(9).toString();
          const field = Object.fromEntries(serverFirst.split(',').map(part => [part[0]!, part.slice(2)]));
          const salted = pbkdf2Sync(password, Buffer.from(field.s!, 'base64'), Number(field.i), 32, 'sha256');
          const clientKey = createHmac('sha256', salted).update('Client Key').digest();
          const signature = createHmac('sha256', createHash('sha256').update(clientKey).digest())
            .update(`${clientFirst},${serverFirst},c=biws,r=${field.r}`).digest();
          server.sock.write(message('p', Buffer.from(`c=biws,r=${field.r},p=${Buffer.from(clientKey.map((byte, i) => byte ^ signature[i]!)).toString('base64')}`)));
        }
      }
      if (batch.length) onMessages(server, batch);
    });
  });
  return server;
}

/** Starts the pooler over `servers` shared connections to `databaseUrl` (SCRAM or trust auth). */
export async function startSessionLeakingPooler(databaseUrl: string, servers = 1): Promise<{ url: string; close(): void }> {
  const target = new URL(databaseUrl);
  const waiting: ClientConn[] = [];
  const flush = (client: ClientConn) => {
    for (const raw of client.queue.splice(0)) {
      if (raw[0] === 0x53 /* Sync */ || raw[0] === 0x51 /* Query */) client.server!.unanswered++;
      client.server!.sock.write(raw);
    }
  };
  const release = (server: ServerConn) => {
    if (server.client) server.client.server = null;
    server.client = null;
    server.unanswered = 0;
    const next = waiting.shift();
    if (!next) return;
    server.client = next;
    next.server = server;
    flush(next);
  };
  const pool = await Promise.all(Array.from({ length: servers }, () => connectServer(target, (server, batch) => {
    for (const { type, raw } of batch) {
      server.client?.sock.write(raw);
      if (type === 'Z' && --server.unanswered <= 0 && raw[5] === 0x49 /* idle */) release(server);
    }
  })));
  const front = net.createServer(sock => {
    const client: ClientConn = { sock, server: null, queue: [], buf: EMPTY, started: false };
    sock.on('error', () => undefined);
    sock.on('close', () => {
      const index = waiting.indexOf(client);
      if (index >= 0) waiting.splice(index, 1);
      if (!client.server) return;
      client.server.client = null;
      client.server.unanswered++;
      client.server.sock.write(message('Q', Buffer.from('ROLLBACK\0')));
    });
    sock.on('data', (data: Buffer) => {
      client.buf = Buffer.concat([client.buf, data]);
      while (!client.started && client.buf.length >= 8) {
        const length = client.buf.readInt32BE(0);
        if (client.buf.length < length) return;
        const code = client.buf.readInt32BE(4);
        client.buf = client.buf.subarray(length);
        if (code === CANCEL_REQUEST) { sock.end(); return; }
        if (code === SSL_REQUEST) { sock.write('N'); continue; }
        client.started = true;
        sock.write(Buffer.concat([message('R', int32(0)), pool[0]!.params, message('K', Buffer.concat([int32(1), int32(1)])), message('Z', Buffer.from('I'))]));
      }
      if (!client.started) return;
      for (const { type, raw } of messages(client)) {
        if (type === 'X') { sock.end(); return; }
        client.queue.push(raw);
      }
      if (!client.queue.length) return;
      if (client.server) { flush(client); return; }
      if (waiting.includes(client)) return;
      waiting.push(client);
      const idle = pool.find(server => !server.client && server.unanswered <= 0);
      if (idle) release(idle);
    });
  });
  await new Promise<void>(resolve => front.listen(0, '127.0.0.1', resolve));
  const url = new URL(databaseUrl);
  url.hostname = '127.0.0.1';
  url.port = String((front.address() as net.AddressInfo).port);
  return { url: url.toString(), close() { front.close(); for (const server of pool) server.sock.destroy(); } };
}
