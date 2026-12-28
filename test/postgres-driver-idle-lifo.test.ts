/**
 * The vendored Postgres driver hands idle connections out last-in-first-out (LIFO):
 * the connection that went idle most recently takes the next statement or reservation.
 * Stock postgres.js uses FIFO (oldest idle first), so steady low-rate traffic rotates
 * through every open connection and keeps all of them from reaching idle_timeout.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import postgres from '#postgres';

type Q = {
  length: number;
  push: (x: unknown) => unknown;
  shift: () => unknown;
  pop: () => unknown;
  remove: (x: unknown) => unknown;
  peek: () => unknown;
};

const esm = (path: string) => import(path).then(m => m.default as (initial?: unknown[]) => Q);
const EsmQueue = await esm('../vendor/postgres/src/queue.js');
const CfQueue = await esm('../vendor/postgres/cf/src/queue.js');
const CjsQueue = createRequire(import.meta.url)('../vendor/postgres/cjs/src/queue.js') as (initial?: unknown[]) => Q;
const copies: Array<[string, (initial?: unknown[]) => Q]> = [
  ['src', EsmQueue],
  ['cjs/src', CjsQueue],
  ['cf/src', CfQueue],
];

describe.each(copies)('vendored Queue (%s): pop', (_name, Queue) => {
  test('pop takes the newest entry, shift takes the oldest, and empty pop returns undefined', () => {
    const q = Queue();
    expect(q.pop()).toBeUndefined();
    expect(q.length).toBe(0);
    for (const x of ['a', 'b', 'c']) q.push(x);
    expect(q.pop()).toBe('c');
    expect(q.shift()).toBe('a');
    expect(q.length).toBe(1);
    expect(q.pop()).toBe('b');
    expect(q.length).toBe(0);
    expect(q.pop()).toBeUndefined();
    expect(q.length).toBe(0);
  });

  test('pop after shifts never returns shifted tombstones and resets cleanly when emptied', () => {
    const q = Queue();
    for (const x of [1, 2, 3, 4]) q.push(x);
    expect(q.shift()).toBe(1);
    expect(q.shift()).toBe(2);
    expect(q.pop()).toBe(4);
    expect(q.pop()).toBe(3);
    expect(q.pop()).toBeUndefined();
    expect(q.length).toBe(0);
    q.push(5);
    expect(q.peek()).toBe(5);
    expect(q.pop()).toBe(5);
    expect(q.length).toBe(0);
  });

  test('remove then pop preserves remaining order and handles emptying after shift', () => {
    const q = Queue();
    for (const x of ['a', 'b', 'c']) q.push(x);
    expect(q.remove('c')).toBe('c');
    expect(q.pop()).toBe('b');
    expect(q.length).toBe(1);
    expect(q.shift()).toBe('a');
    expect(q.length).toBe(0);

    for (const x of ['x', 'y']) q.push(x);
    expect(q.shift()).toBe('x');
    expect(q.remove('y')).toBe('y');
    expect(q.length).toBe(0);
    expect(q.pop()).toBeUndefined();
  });
});

describe('vendored driver hands idle connections out newest first', () => {
  test.each(['src', 'cjs/src', 'cf/src'])('%s/index.js uses open.pop() for statements and reservations', (dir) => {
    const source = readFileSync(new URL(`../vendor/postgres/${dir}/index.js`, import.meta.url), 'utf8');
    expect(source).toContain('return go(open.pop(), query)');
    expect(source).toContain('? claim(open.pop())');
    expect(source).not.toContain('open.shift()');
  });
});

function pgMsg(type: string, payload: Buffer): Buffer {
  const buf = Buffer.alloc(1 + 4 + payload.length);
  buf[0] = type.charCodeAt(0);
  buf.writeInt32BE(4 + payload.length, 1);
  payload.copy(buf, 5);
  return buf;
}

function authOkAndReady(): Buffer {
  const authOk = Buffer.alloc(4);
  authOk.writeInt32BE(0, 0);
  return Buffer.concat([pgMsg('R', authOk), pgMsg('Z', Buffer.from('I'))]);
}

function simpleSelectResponse(value: string): Buffer {
  const valBuf = Buffer.from(value, 'utf8');
  const rowDesc = Buffer.concat([
    Buffer.from([0, 1]),
    Buffer.from('conn_id\0'),
    Buffer.alloc(4),
    Buffer.alloc(2),
    Buffer.from([0, 0, 0, 23]),
    Buffer.from([0, 4]),
    Buffer.from([255, 255, 255, 255]),
    Buffer.from([0, 0]),
  ]);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeInt32BE(valBuf.length, 0);
  const dataRow = Buffer.concat([Buffer.from([0, 1]), lenBuf, valBuf]);
  return Buffer.concat([
    pgMsg('T', rowDesc),
    pgMsg('D', dataRow),
    pgMsg('C', Buffer.from('SELECT 1\0')),
    pgMsg('Z', Buffer.from('I')),
  ]);
}

function startMockPgPoolServer() {
  let nextConnId = 1;
  const openSockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    const connId = nextConnId++;
    openSockets.add(socket);
    socket.on('close', () => openSockets.delete(socket));
    socket.on('error', () => {});
    let started = false;
    let buf = Buffer.alloc(0);

    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length > 0) {
        if (!started) {
          if (buf.length < 8) return;
          const len = buf.readInt32BE(0);
          if (buf.length < len) return;
          const code = buf.readInt32BE(4);
          buf = buf.subarray(len);
          if (code === 80877103) {
            socket.write(Buffer.from('N'));
            continue;
          }
          started = true;
          socket.write(authOkAndReady());
          continue;
        }
        if (buf.length < 5) return;
        const msgType = String.fromCharCode(buf[0]!);
        const msgLen = buf.readInt32BE(1);
        if (buf.length < 1 + msgLen) return;
        const payload = buf.subarray(5, 1 + msgLen);
        buf = buf.subarray(1 + msgLen);
        if (msgType === 'Q') {
          const queryText = payload.toString('utf8');
          const delayMatch = /\/\*delay:(\d+)\*\//.exec(queryText);
          const delayMs = delayMatch ? Number(delayMatch[1]) : 0;
          const send = () => { if (!socket.destroyed) socket.write(simpleSelectResponse(String(connId))); };
          if (delayMs > 0) setTimeout(send, delayMs);
          else send();
        } else if (msgType === 'X') {
          socket.end();
        }
      }
    });
  });

  return new Promise<{
    port: number;
    openCount: () => number;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as net.AddressInfo).port,
        openCount: () => openSockets.size,
        close: async () => {
          for (const s of openSockets) s.destroy();
          await new Promise<void>((r) => server.close(() => r()));
        },
      });
    });
  });
}

describe('vendored driver behavioral LIFO idle drain', () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (closers.length) await closers.pop()!().catch(() => {});
  });

  test('light steady traffic reuses one warm connection and lets the other 3 idle out', async () => {
    const srv = await startMockPgPoolServer();
    closers.push(srv.close);
    const sql = postgres(`postgresql://user@127.0.0.1:${srv.port}/db?sslmode=disable`, {
      max: 4,
      idle_timeout: 1,
      fetch_types: false,
      prepare: false,
      onnotice: () => {},
    });
    closers.push(() => sql.end({ timeout: 1 }));

    // Open all 4 connections concurrently.
    await Promise.all(Array.from({ length: 4 }, () => sql.unsafe('SELECT 1 /*delay:120*/')));
    expect(srv.openCount()).toBe(4);

    // Run 1 statement every 150ms for ~2.2s: under FIFO every connection is touched every 600ms (< 1s idle_timeout)
    // and all 4 stay open; under LIFO the newest connection handles every query and the other 3 close.
    const seenConnIds = new Set<string>();
    const until = performance.now() + 2_200;
    while (performance.now() < until) {
      const [row] = await sql.unsafe('SELECT 1') as unknown as Array<{ conn_id: string }>;
      seenConnIds.add(String(row!.conn_id));
      // gstack-timing-ok: idle_timeout=1s drain contract requires pacing queries across the idle window
      await Bun.sleep(150);
    }

    expect(seenConnIds.size).toBe(1);
    expect(srv.openCount()).toBe(1);
  }, 15_000);

  test('reserve() also claims the most recently idle connection so older ones drain', async () => {
    const srv = await startMockPgPoolServer();
    closers.push(srv.close);
    const sql = postgres(`postgresql://user@127.0.0.1:${srv.port}/db?sslmode=disable`, {
      max: 3,
      idle_timeout: 1,
      fetch_types: false,
      prepare: false,
      onnotice: () => {},
    });
    closers.push(() => sql.end({ timeout: 1 }));

    await Promise.all(Array.from({ length: 3 }, () => sql.unsafe('SELECT 1 /*delay:120*/')));
    expect(srv.openCount()).toBe(3);

    const seenConnIds = new Set<string>();
    const until = performance.now() + 2_200;
    while (performance.now() < until) {
      const reserved = await sql.reserve();
      try {
        const [row] = await reserved.unsafe('SELECT 1') as unknown as Array<{ conn_id: string }>;
        seenConnIds.add(String(row!.conn_id));
      } finally {
        reserved.release();
      }
      // gstack-timing-ok: idle_timeout=1s drain contract requires pacing reservations across the idle window
      await Bun.sleep(150);
    }

    expect(seenConnIds.size).toBe(1);
    expect(srv.openCount()).toBe(1);
  }, 15_000);
});
