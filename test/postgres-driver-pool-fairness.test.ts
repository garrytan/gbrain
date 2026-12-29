/**
 * How the vendored Postgres driver shares a busy pool (#12122, #12134). A BEGIN or a reserve() needs a connection
 * with nothing in flight, so while statements kept arriving on every busy connection it never got one; and a new
 * statement was pipelined behind whichever connection was next in turn, one running for seconds included.
 *
 * Every case runs against a scripted server that runs each connection's statements one at a time, as a Postgres
 * backend does, and answers a held one only when the test says so, so order decides the outcome and not timing.
 * Real Postgres over a delayed link: test/e2e/postgres-driver-pool-fairness-postgres.test.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import esm from '#postgres';

const cjs = createRequire(import.meta.url)('#postgres') as typeof esm;
const STALL_MS = 250;

function message(type: string, payload: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0);
  head.writeInt32BE(4 + payload.length, 1);
  return Buffer.concat([head, payload]);
}

interface Conn { id: number; socket: net.Socket; waiting: string[]; running: string | null; status: string }

/** `hold:<name>` in a statement keeps it running until `answer(name)`; every other statement answers at once. */
async function scriptedServer(opts: { delayMs?: number } = {}) {
  const started: Array<{ conn: number; sql: string }> = [];
  const received: string[] = [];
  const conns: Conn[] = [];
  const later = (send: () => void) => { opts.delayMs ? setTimeout(send, opts.delayMs) : send(); };
  const settle = (c: Conn) => {
    const sql = c.running!;
    c.running = null;
    if (/^begin/i.test(sql)) c.status = 'T';
    if (/^(commit|rollback)/i.test(sql)) c.status = 'I';
    const status = c.status;
    later(() => c.socket.destroyed || c.socket.write(Buffer.concat([
      message('n', Buffer.alloc(0)), message('C', Buffer.from(/^begin/i.test(sql) ? 'BEGIN\0' : 'SELECT 0\0')), message('Z', Buffer.from(status)),
    ])));
    run(c);
  };
  const run = (c: Conn) => {
    if (c.running !== null || !c.waiting.length) return;
    c.running = c.waiting.shift()!;
    started.push({ conn: c.id, sql: c.running });
    if (!c.running.includes('hold:')) settle(c);
  };
  const server = net.createServer((socket) => {
    const c: Conn = { id: conns.length + 1, socket, waiting: [], running: null, status: 'I' };
    conns.push(c);
    let open = false;
    let buf = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const at = open ? 1 : 0;
        if (buf.length < at + 4 || buf.length < at + buf.readInt32BE(at)) return;
        const size = at + buf.readInt32BE(at);
        const type = open ? String.fromCharCode(buf[0]!) : 'startup';
        const body = buf.subarray(at + 4, size);
        buf = buf.subarray(size);
        if (type === 'startup') {
          open = true;
          later(() => socket.write(Buffer.concat([message('R', Buffer.alloc(4)), message('Z', Buffer.from('I'))])));
        } else if (type === 'Q' || type === 'P') {
          // The driver sends its own COMMIT and ROLLBACK through the extended protocol: Parse (name, text) up to Sync.
          const text = body.toString('utf8');
          const sql = (type === 'Q' ? text.slice(0, -1) : text.split('\0')[1]!).trim();
          received.push(sql);
          c.waiting.push(sql);
          run(c);
        } else if (type === 'X') socket.end();
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    started,
    received,
    order: () => started.map(s => s.sql),
    connOf: (sql: string) => started.find(s => s.sql.includes(sql))?.conn,
    answer(name: string) {
      const c = conns.find(x => x.running?.includes(`hold:${name}`));
      if (!c) throw new Error(`hold:${name} is not running; started: ${JSON.stringify(started)}`);
      settle(c);
    },
    /** The statements this connection has been sent behind the one that is running. */
    behind: (name: string) => conns.find(x => x.running?.includes(`hold:${name}`))!.waiting,
    drop(name: string) { conns.find(x => x.running?.includes(`hold:${name}`))!.socket.destroy(); },
    close: () => { for (const c of conns) c.socket.destroy(); server.close(); },
  };
}

const cleanup: Array<() => unknown> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

async function pool(driver: typeof esm, max: number, extra: Record<string, unknown> = {}, server: { delayMs?: number; cold?: boolean } = {}) {
  const srv = await scriptedServer(server);
  const sql = driver(`postgres://u@127.0.0.1:${srv.port}/db?sslmode=disable`, { max, fetch_types: false, backoff: 0, onnotice: () => {}, ...extra } as never);
  cleanup.push(() => srv.close(), () => sql.end({ timeout: 0 }));
  // A new connection takes nothing behind its first statement, so every connection answers one before the case starts.
  if (!server.cold) {
    await Promise.all(Array.from({ length: max }, (_, i) => sql.unsafe(`select warm${i}`)));
    expect(new Set(srv.started.map(s => s.conn)).size).toBe(max);
    srv.started.length = srv.received.length = 0;
  }
  // `run` sends one statement and remembers how it settled.
  const outcomes = new Map<string, string>();
  const run = (text: string, on: { unsafe: typeof sql.unsafe } = sql) => {
    const query = on.unsafe(text);
    const done = query.then(() => { outcomes.set(text, 'ok'); }, (e: { code?: string }) => { outcomes.set(text, e.code ?? String(e)); });
    return { query, done };
  };
  return { srv, sql, run, outcomes };
}

/** Lets the driver's immediates and the loopback socket deliver what was sent. */
// gstack-timing-ok: a fixed settle window; each assertion after it is about order, and a slower machine only makes a wrong order likelier to show
const settled = () => Bun.sleep(30);

async function until(check: () => boolean, what: string) {
  const deadline = performance.now() + 5_000;
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

describe.each([['esm', esm], ['cjs', cjs]] as const)('a busy pool (%s)', (_name, driver) => {
  test.each(['begin', 'reserve'] as const)('%s gets a connection while statements keep arriving', async (claim) => {
    const { srv, sql, run } = await pool(driver, 2);
    run('hold:a1'); run('hold:b1');
    await settled();
    let claimed = false;
    const done = claim === 'begin'
      ? sql.begin(async () => { claimed = true; })
      : sql.reserve().then((r) => { claimed = true; r.release(); });
    // Each round answers one statement per connection after another has been sent behind it, so neither connection
    // is ever idle unless the pool keeps one back.
    for (let i = 2; i < 12 && !claimed; i++) {
      run(`hold:a${i}`); run(`hold:b${i}`);
      await settled();
      for (const s of new Map(srv.started.filter(x => x.sql.startsWith('hold:')).map(x => [x.conn, x.sql])).values()) {
        try { srv.answer(s.slice(5)); } catch { /* already answered: that connection was handed over */ }
      }
      await settled();
    }
    expect(claimed).toBe(true);
    await done;
  });

  test('one waiting claim keeps back one connection, and the rest go on taking statements', async () => {
    const { srv, sql, run, outcomes } = await pool(driver, 3);
    run('hold:a'); run('hold:b'); run('hold:c');
    await settled();
    const claim = sql.begin(async () => 'committed');
    for (let i = 0; i < 6; i++) run(`select ${i}`);
    await settled();
    expect(['a', 'b', 'c'].map(n => srv.behind(n).length).sort()).toEqual([0, 3, 3]);
    srv.answer(['a', 'b', 'c'].find(n => srv.behind(n).length === 0)!);
    expect(await claim).toBe('committed');
    expect(outcomes.size).toBe(1);
  });

  test('a new statement goes behind the connection with the fewest waiting', async () => {
    const { srv, run } = await pool(driver, 2);
    run('hold:a'); run('hold:b');
    await settled();
    for (let i = 0; i < 4; i++) run(`hold:q${i}`);
    await settled();
    // Connection b works through its two while a stays on its first, so b has none waiting and a has two.
    srv.answer('b');
    await settled();
    const next = srv.started.at(-1)!;
    srv.answer(next.sql.slice(5));
    await settled();
    run('select 1'); run('select 2');
    srv.answer(srv.started.at(-1)!.sql.slice(5));
    await settled();
    expect(srv.connOf('select 1')).toBe(srv.connOf('hold:b'));
    expect(srv.connOf('select 2')).toBe(srv.connOf('hold:b'));
  });

  test('nothing new is sent behind a statement that has stalled', async () => {
    const { srv, run, outcomes } = await pool(driver, 2);
    run('hold:slow');
    await settled();
    // gstack-timing-ok: the stall threshold is wall-clock time by contract
    await Bun.sleep(STALL_MS + 100);
    run('hold:fast');
    await settled();
    const quick = Array.from({ length: 6 }, (_, i) => run(`select ${i}`));
    await settled();
    srv.answer('fast');
    await Promise.all(quick.map(q => q.done));
    expect([...outcomes.keys()].filter(k => k.startsWith('select')).length).toBe(6);
    expect(outcomes.has('hold:slow')).toBe(false);
  });

  test('with every connection stalled, a statement runs on the first one to finish', async () => {
    const { srv, run } = await pool(driver, 2);
    run('hold:a'); run('hold:b');
    await settled();
    // gstack-timing-ok: the stall threshold is wall-clock time by contract
    await Bun.sleep(STALL_MS + 100);
    const quick = [run('select 1'), run('select 2')];
    await settled();
    srv.answer('b');
    await Promise.all(quick.map(q => q.done));
    expect(srv.connOf('select 1')).toBe(srv.connOf('hold:b'));
    expect(srv.connOf('select 2')).toBe(srv.connOf('hold:b'));
  });

  test('a stalled connection is not the one kept back for a claim', async () => {
    const { srv, sql, run } = await pool(driver, 3);
    run('hold:slow');
    await settled();
    // gstack-timing-ok: the stall threshold is wall-clock time by contract
    await Bun.sleep(STALL_MS + 100);
    run('hold:a'); run('hold:b');
    await settled();
    const claim = sql.begin(async () => 'committed');
    run('select 1'); run('select 2');
    await settled();
    expect(srv.behind('slow')).toEqual([]);
    expect(['a', 'b'].map(n => srv.behind(n).length).sort()).toEqual([0, 2]);
    srv.answer(srv.behind('a').length === 0 ? 'a' : 'b');
    expect(await claim).toBe('committed');
  });

  test('a connection its transaction keeps busy is not mistaken for one that is about to be free', async () => {
    const { srv, sql, run } = await pool(driver, 3);
    // A statement with a parameter is described first, which takes the held connection out of pipelining too.
    const holder = sql.begin(async (tx) => { await tx.unsafe('hold:held $1', ['x']); }).catch(() => 'ended');
    await until(() => srv.connOf('hold:held') !== undefined, 'the held statement');
    run('hold:a'); run('hold:b');
    await settled();
    const claim = sql.begin(async () => 'committed');
    run('select 1'); run('select 2');
    await settled();
    expect(['a', 'b'].map(n => srv.behind(n).length).sort()).toEqual([0, 2]);
    srv.answer(srv.behind('a').length === 0 ? 'a' : 'b');
    expect(await claim).toBe('committed');
    await sql.end({ timeout: 0 });
    expect(await holder).toBe('ended');
  });

  test('when the connection kept back for a claim stalls, another one is kept back', async () => {
    const { srv, sql, run, outcomes } = await pool(driver, 3);
    run('hold:a'); run('hold:b'); run('hold:c');
    await settled();
    const claim = sql.begin(async () => 'committed');
    run('hold:d'); run('hold:e');
    await settled();
    const kept = ['a', 'b', 'c'].find(n => srv.behind(n).length === 0)!;
    // gstack-timing-ok: the stall threshold is wall-clock time by contract
    await Bun.sleep(STALL_MS + 100);
    for (const n of ['a', 'b', 'c']) if (n !== kept) srv.answer(n);
    await settled();
    run('select 1'); run('select 2');
    await settled();
    expect(['d', 'e'].map(n => srv.behind(n).length).sort()).toEqual([0, 2]);
    srv.answer(srv.behind('d').length === 0 ? 'd' : 'e');
    expect(await claim).toBe('committed');
    expect(outcomes.has(`hold:${kept}`)).toBe(false);
  });

  test('a transaction that waits on a pooled statement gets it while another claim waits', async () => {
    const { srv, sql, run } = await pool(driver, 2);
    let second: Promise<unknown> | undefined;
    const first = sql.begin(async (tx) => {
      await tx.unsafe('select in_first');
      run('hold:b');
      await settled();
      second = sql.begin(async () => 'second');
      run('hold:c');
      await settled();
      const pooled = run('select for_holder');
      await settled();
      expect(srv.behind('b')).toEqual(['hold:c', 'select for_holder']);
      srv.answer('b');
      await settled();
      srv.answer('c');
      await pooled.done;
      return 'first';
    });
    expect(await first).toBe('first');
    expect(await second).toBe('second');
  });

  test('while a connection is held, a statement goes behind a stalled one instead of waiting behind a claim', async () => {
    const { srv, sql, run } = await pool(driver, 2);
    const held = await sql.reserve();
    run('hold:slow');
    await settled();
    // gstack-timing-ok: the stall threshold is wall-clock time by contract
    await Bun.sleep(STALL_MS + 100);
    // The claim could keep the connection for as long as the holder makes it wait, while the holder waits on the statement.
    const claim = sql.begin(async (tx) => { await tx.unsafe('hold:claim'); });
    const pooled = run('select for_holder');
    await settled();
    expect(srv.behind('slow')).toEqual(['select for_holder']);
    srv.answer('slow');
    await pooled.done;
    await until(() => srv.order().includes('hold:claim'), 'the claim to start');
    srv.answer('claim');
    await claim;
    held.release();
  });

  test('while a connection is held, a statement goes to a draining connection before a stalled one', async () => {
    const { srv, sql, run } = await pool(driver, 3);
    const held = await sql.reserve();
    run('hold:a'); run('hold:b');
    await settled();
    // Three more leave one connection with two waiting and the other with one, which the next statement drains.
    run('hold:c'); run('hold:d'); run('hold:e');
    await settled();
    const [slow, draining] = srv.behind('a').length === 2 ? ['a', 'b'] : ['b', 'a'];
    const claim = sql.reserve();
    run('select other');
    await settled();
    const [next] = srv.behind(draining).map(sql => sql.slice(5));
    // gstack-timing-ok: the stall threshold is wall-clock time by contract
    await Bun.sleep(STALL_MS + 100);
    srv.answer(draining);
    await settled();
    const pooled = run('select for_holder');
    await settled();
    expect(srv.behind(slow)).not.toContain('select for_holder');
    expect(srv.behind(next!)).toEqual(['select for_holder']);
    srv.answer(next!);
    await pooled.done;
    (await claim).release();
    held.release();
  });

  test('while a connection is held, a statement goes behind a draining connection that has stalled when no other is left', async () => {
    const { srv, sql, run } = await pool(driver, 2);
    run('hold:a'); run('hold:b');
    await settled();
    const holder = sql.begin(async (tx) => { await tx.unsafe('hold:holder'); });
    // This drains one connection for the holder and goes to the other, which answers first and is handed over.
    run('select other');
    await settled();
    const [draining, taking] = srv.behind('a').length === 0 ? ['a', 'b'] : ['b', 'a'];
    srv.answer(taking);
    await until(() => srv.order().includes('hold:holder'), 'the holder to start');
    // gstack-timing-ok: the stall threshold is wall-clock time by contract
    await Bun.sleep(STALL_MS + 100);
    // The second claim would wait on a lock the holder has, while the holder waits on the statement.
    const second = sql.begin(async (tx) => { await tx.unsafe('hold:second'); });
    const pooled = run('select for_holder');
    await settled();
    expect(srv.behind(draining)).toEqual(['select for_holder']);
    srv.answer(draining);
    await pooled.done;
    srv.answer('holder');
    await holder;
    await until(() => srv.order().includes('hold:second'), 'the second claim to start');
    srv.answer('second');
    await second;
  });

  test('a claim is not overtaken by a statement that arrived after it', async () => {
    const { srv, sql, run } = await pool(driver, 2);
    const held = await sql.reserve();
    // A statement with a parameter is described first, so its connection takes nothing behind it and both of these wait.
    const described = sql.unsafe('hold:described $1', ['x']).catch(() => 'ended');
    await settled();
    // The holder waits on the claim. The statement after it would wait on a lock the holder has.
    const claim = sql.reserve();
    const locked = run('hold:locked');
    await settled();
    expect(srv.order()).toEqual(['hold:described $1']);
    srv.drop('described');
    expect(await described).toBe('ended');
    (await claim).release();
    held.release();
    await until(() => srv.order().includes('hold:locked'), 'the statement to start');
    srv.answer('locked');
    await locked.done;
  });

  test('while a connection is held, a draining one takes a statement that no other can', async () => {
    const { srv, sql, run } = await pool(driver, 3);
    const held = await sql.reserve();
    run('hold:a'); run('hold:b');
    await settled();
    const claim = sql.begin(async () => 'committed');
    // The first of these drains one connection for the claim and goes to the other. The statement with a parameter
    // follows it there and is described first, so that connection takes nothing more either.
    run('hold:c');
    await settled();
    const [draining, taking] = srv.behind('a').length === 0 ? ['a', 'b'] : ['b', 'a'];
    const described = sql.unsafe('hold:described $1', ['x']).catch(() => 'ended');
    await settled();
    expect(srv.behind(taking)).toEqual(['hold:c', 'hold:described $1']);
    const pooled = run('select for_holder');
    await settled();
    expect(srv.behind(draining)).toEqual(['select for_holder']);
    srv.answer(draining);
    await pooled.done;
    expect(await claim).toBe('committed');
    held.release();
    await sql.end({ timeout: 0 });
    expect(await described).toBe('ended');
  });

  test('a statement that waited behind a claim gets a connection as soon as the claim has its own', async () => {
    const { srv, sql, run } = await pool(driver, 2);
    run('hold:a'); run('hold:b');
    await settled();
    // gstack-timing-ok: the stall threshold is wall-clock time by contract
    await Bun.sleep(STALL_MS + 100);
    const claim = sql.begin(async (tx) => { await tx.unsafe('hold:claim'); return 'committed'; });
    const pooled = run('select for_holder');
    await settled();
    expect(srv.received).toEqual(['hold:a', 'hold:b']);
    srv.answer('a');
    await until(() => srv.order().includes('hold:claim'), 'the claim to start');
    expect(srv.behind('b')).toEqual(['select for_holder']);
    srv.answer('b');
    await pooled.done;
    srv.answer('claim');
    expect(await claim).toBe('committed');
  });

  test('a claim cancelled while a connection is kept back for it leaves the pool as it was', async () => {
    const { srv, sql, run, outcomes } = await pool(driver, 2);
    run('hold:a'); run('hold:b');
    await settled();
    const reserving = new AbortController();
    const reserved = (sql.reserve as (o: { signal: AbortSignal }) => Promise<unknown>)({ signal: reserving.signal }).then(() => 'reserved', () => 'aborted');
    const beginning = new AbortController();
    const began = (sql.begin as unknown as (o: { signal: AbortSignal }, fn: () => Promise<void>) => Promise<unknown>)({ signal: beginning.signal }, async () => {}).then(() => 'began', (e: { code: string }) => e.code);
    run('select 1');
    await settled();
    reserving.abort(new Error('nobody waits any more'));
    beginning.abort();
    expect(await reserved).toBe('aborted');
    expect(await began).toBe('57014');
    srv.answer('a'); srv.answer('b');
    await until(() => outcomes.size === 3, 'every statement to settle');
    const { pool: state } = sql as unknown as { pool: Record<string, number> };
    expect({ open: state.open, busy: state.busy, full: state.full, reserved: state.reserved, queued: state.queued }).toEqual({ open: 2, busy: 0, full: 0, reserved: 0, queued: 0 });
    expect(srv.order().filter(s => s.startsWith('begin'))).toEqual([]);
  });

  test('a connection that drops while it is kept back rejects what it had, once, and the claim still gets one', async () => {
    const { srv, sql, run, outcomes } = await pool(driver, 2);
    run('hold:a'); run('hold:b');
    await settled();
    const claim = sql.begin(async () => 'committed');
    run('hold:c'); run('hold:d');
    await settled();
    const [kept, taking] = srv.behind('a').length === 0 ? ['a', 'b'] : ['b', 'a'];
    expect(srv.behind(taking)).toEqual(['hold:c', 'hold:d']);
    srv.drop(kept);
    expect(await claim).toBe('committed');
    for (const n of [taking, 'c', 'd']) { srv.answer(n); await settled(); }
    await until(() => outcomes.size === 4, 'every statement to settle');
    expect(outcomes.get(`hold:${kept}`)).toBe('CONNECTION_CLOSED');
    expect([taking, 'c', 'd'].map(n => outcomes.get(`hold:${n}`))).toEqual(['ok', 'ok', 'ok']);
    for (const n of ['a', 'b', 'c', 'd']) expect(srv.received.filter(s => s === `hold:${n}`)).toHaveLength(1);
  });

  test('shutdown settles every waiting claim and statement', async () => {
    const { sql, run, outcomes } = await pool(driver, 2);
    run('hold:a'); run('hold:b');
    await settled();
    const claims = [sql.begin(async () => {}), sql.begin(async () => {}), sql.reserve()].map(p => Promise.resolve(p as Promise<unknown>).then(() => 'granted', (e: { code: string }) => e.code));
    // gstack-timing-ok: the stall threshold is wall-clock time by contract
    await Bun.sleep(STALL_MS + 100);
    const waiting = run('select 1');
    await settled();
    await sql.end({ timeout: 0.05 });
    await waiting.done;
    expect((await Promise.all(claims)).every(c => c === 'CONNECTION_ENDED' || c === 'CONNECTION_DESTROYED')).toBe(true);
    expect([...outcomes.values()].every(c => c.startsWith('CONNECTION_'))).toBe(true);
    expect(outcomes.size).toBe(3);
  });

  test('on a pool of one connection a claim never lands inside a transaction opened with a plain BEGIN', async () => {
    const { srv, sql, run } = await pool(driver, 1);
    await run('begin').done;
    await run('insert row').done;
    run('hold:work');
    await settled();
    const claim = sql.reserve().then(r => r.release());
    const commit = run('commit');
    await settled();
    expect(srv.behind('work')).toEqual(['commit']);
    srv.answer('work');
    await commit.done;
    await claim;
    expect(new Set(srv.started.map(s => s.conn)).size).toBe(1);
  });

  test('on a pool of one connection another caller\'s waiting statement never lands inside a transaction opened with a plain BEGIN', async () => {
    const { srv, sql, run } = await pool(driver, 1, { max_pipeline: 1 });
    await run('begin').done;
    // With one statement behind the running one, the connection takes no more and the rest wait in the pool's queue.
    run('hold:first'); run('select second'); run('hold:third');
    await settled();
    const claim = sql.reserve().then(r => r.release());
    const other = run('insert by_another_caller');
    await settled();
    expect(srv.order()).toEqual(['begin', 'hold:first']);
    srv.answer('first');
    await until(() => srv.order().includes('hold:third'), 'the last statement of the transaction to start');
    const rollback = run('rollback');
    await settled();
    expect(srv.behind('third')).toEqual(['rollback']);
    srv.answer('third');
    await Promise.all([rollback.done, claim, other.done]);
    expect(srv.order().slice(-2)).toEqual(['rollback', 'insert by_another_caller']);
    expect(new Set(srv.started.map(s => s.conn)).size).toBe(1);
  });

  test('a pool that does not pipeline serves its queue in order of arrival', async () => {
    const { srv, sql, run } = await pool(driver, 2, { max_pipeline: 0 });
    const held = await sql.reserve();
    run('hold:a');
    await settled();
    const claim = sql.begin(async () => {});
    const after = run('select after');
    // gstack-timing-ok: the stall threshold is wall-clock time by contract
    await Bun.sleep(STALL_MS + 100);
    expect(srv.received).toEqual(['hold:a']);
    srv.answer('a');
    await claim;
    await after.done;
    expect(srv.order()).toEqual(['hold:a', 'begin', 'commit', 'select after']);
    held.release();
  });

  test('a database further away than the stall time still gets pipelined statements', async () => {
    const { srv, run } = await pool(driver, 2, {}, { delayMs: STALL_MS + 100 });
    run('hold:a'); run('hold:b');
    // gstack-timing-ok: the stall threshold is wall-clock time by contract
    await Bun.sleep(STALL_MS + 100);
    run('select c');
    await settled();
    expect([...srv.behind('a'), ...srv.behind('b')]).toEqual(['select c']);
  });

  test('a slow first statement is not taken for the distance to the database', async () => {
    const { srv, run } = await pool(driver, 2, {}, { cold: true });
    const first = run('hold:first');
    await until(() => srv.order().includes('hold:first'), 'the first statement');
    // gstack-timing-ok: the stall threshold is wall-clock time by contract
    await Bun.sleep(STALL_MS * 2);
    srv.answer('first');
    await first.done;
    run('hold:slow');
    await settled();
    // gstack-timing-ok: the stall threshold is wall-clock time by contract
    await Bun.sleep(STALL_MS + 100);
    run('hold:opens');
    run('select 1');
    await settled();
    expect(srv.behind('slow')).toEqual([]);
  });
});

test('all three shipped copies route statements the same way', () => {
  const body = (path: string) => {
    const source = readFileSync(new URL(`../vendor/postgres/${path}`, import.meta.url), 'utf8');
    return source.slice(source.indexOf(path.endsWith('index.js') ? 'function Postgres(a, b) {' : 'let uid = 1'));
  };
  for (const file of ['index.js', 'connection.js']) {
    expect(body(`cjs/src/${file}`)).toBe(body(`src/${file}`));
    expect(body(`cf/src/${file}`)).toBe(body(`src/${file}`));
  }
  expect(body('src/index.js')).toContain('function pipelineTarget()');
});
