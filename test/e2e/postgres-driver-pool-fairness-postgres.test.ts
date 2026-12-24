/**
 * #12122 and #12134 on real Postgres over a delayed link. While 40 loops kept every connection of a pool busy, a
 * transaction never got a connection, and statements were pipelined behind one that ran for seconds. The routing rules
 * themselves are pinned without a database in test/postgres-driver-pool-fairness.test.ts; this file proves the outcome,
 * and that a write is stored once when it is acknowledged and never twice, with connections dropping under load.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import postgres from '#postgres';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';

const url = process.env.DATABASE_URL;
const ONE_WAY_MS = 10;
const POOL = 5;
const READERS = 40;

/** A TCP proxy in front of Postgres that delivers every byte `ONE_WAY_MS` later, in order. */
async function delayedLink(target: URL) {
  const pairs = new Set<net.Socket>();
  const forward = (from: net.Socket, to: net.Socket) => {
    from.on('data', (bytes: Buffer) => { setTimeout(() => { if (!to.destroyed) to.write(bytes); }, ONE_WAY_MS); });
    from.on('error', () => {});
    from.on('close', () => { pairs.delete(from); setTimeout(() => to.destroy(), ONE_WAY_MS); });
  };
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port || 5432), target.hostname);
    client.setNoDelay(true); upstream.setNoDelay(true);
    pairs.add(client);
    forward(client, upstream); forward(upstream, client);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const through = new URL(target);
  through.hostname = '127.0.0.1';
  through.port = String((server.address() as net.AddressInfo).port);
  return {
    url: through.toString(),
    /** Cuts the connection that has been open longest. */
    dropOne() { const [oldest] = pairs; oldest?.destroy(); },
    close() { for (const s of pairs) s.destroy(); server.close(); },
  };
}

describe.skipIf(!url)('a pool kept busy by readers over a 20 ms link', () => {
  const table = `pool_fairness_${randomUUID().slice(0, 8)}`;
  let link: Awaited<ReturnType<typeof delayedLink>>;
  let admin: postgres.Sql;

  beforeAll(async () => {
    assertSafeE2eDatabaseUrl(url!);
    link = await delayedLink(new URL(url!));
    admin = postgres(url!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE TABLE ${table} (id text NOT NULL)`);
  });
  afterAll(async () => {
    await admin?.unsafe(`DROP TABLE IF EXISTS ${table}`);
    await admin?.end({ timeout: 1 });
    link?.close();
  });

  /** Runs `body` while READERS loops read without a pause; `reads` keeps each answered read's milliseconds. */
  async function whileReading<T>(body: (sql: postgres.Sql, reads: number[]) => Promise<T>): Promise<T> {
    const sql = postgres(link.url, { max: POOL, onnotice: () => {} });
    const reads: number[] = [];
    let reading = true;
    try {
      await Promise.all(Array.from({ length: POOL }, () => sql.unsafe('SELECT 1')));
      const loops = Array.from({ length: READERS }, async () => {
        while (reading) {
          const from = performance.now();
          await sql.unsafe('SELECT pg_sleep(0.003)').then(() => { reads.push(performance.now() - from); }, () => {});
        }
      });
      try {
        return await body(sql, reads);
      } finally {
        reading = false;
        await Promise.all(loops);
      }
    } finally {
      await sql.end({ timeout: 2 });
    }
  }

  test('every write transaction commits while the readers go on', async () => {
    const { committed, slowest, readsDuring } = await whileReading(async (sql, reads) => {
      const before = reads.length;
      let slowest = 0;
      const committed: string[] = [];
      for (let i = 0; i < 15; i++) {
        const id = randomUUID();
        const from = performance.now();
        await Promise.race([
          sql.begin(async (tx) => { await tx.unsafe(`INSERT INTO ${table} VALUES ($1)`, [id]); }).then(() => committed.push(id)),
          Bun.sleep(5_000),
        ]);
        slowest = Math.max(slowest, performance.now() - from);
        if (slowest >= 5_000) break;
      }
      return { committed, slowest, readsDuring: reads.length - before };
    });
    expect(slowest).toBeLessThan(5_000);
    expect(committed.length).toBe(15);
    expect(readsDuring).toBeGreaterThan(committed.length);
    const [{ n }] = await admin.unsafe(`SELECT count(*)::int AS n FROM ${table} WHERE id = ANY($1::text[])`, [committed]) as unknown as [{ n: number }];
    expect(n).toBe(15);
  }, 60_000);

  test('one slow statement delays only the statements already sent behind it', async () => {
    const trapped = await whileReading(async (sql, reads) => {
      // gstack-timing-ok: lets the readers fill the pool before the slow statement joins them
      await Bun.sleep(300);
      const from = reads.length;
      await sql.unsafe('SELECT pg_sleep(3)');
      // gstack-timing-ok: the statements behind the slow one answer right after it, over the delayed link
      await Bun.sleep(500);
      return reads.slice(from).filter(ms => ms > 1_500).length;
    });
    // Every connection carries about READERS / POOL statements, so at most a round or so is behind the slow one when it
    // counts as stalled. Taking turns traps every reader: each of the 40 loops ends up behind it.
    expect(trapped).toBeLessThanOrEqual(2 * READERS / POOL);
  }, 60_000);

  test('with connections dropping, an acknowledged write is stored once and no write twice', async () => {
    const acknowledged: string[] = [];
    const sent: string[] = [];
    await whileReading(async (sql) => {
      const drops = setInterval(() => link.dropOne(), 120);
      const write = async (id: string, how: number) => {
        sent.push(id);
        const insert = `INSERT INTO ${table} VALUES ($1)`;
        if (how === 0) await sql.unsafe(insert, [id]);
        else if (how === 1) await sql.begin(async (tx) => { await tx.unsafe(insert, [id]); });
        else {
          const held = await sql.reserve();
          try { await held.unsafe(insert, [id]); } finally { held.release(); }
        }
        acknowledged.push(id);
      };
      try {
        await Promise.all(Array.from({ length: 6 }, async (_, lane) => {
          for (let i = 0; i < 25; i++) await write(randomUUID(), (lane + i) % 3).catch(() => {});
        }));
      } finally {
        clearInterval(drops);
      }
    });
    const rows = await admin.unsafe(`SELECT id, count(*)::int AS n FROM ${table} WHERE id = ANY($1::text[]) GROUP BY id`, [sent]) as unknown as Array<{ id: string; n: number }>;
    const stored = new Map(rows.map(r => [r.id, r.n]));
    expect(sent.length).toBe(150);
    expect(acknowledged.length).toBeGreaterThan(50);
    expect(acknowledged.length).toBeLessThan(150);
    expect(acknowledged.filter(id => stored.get(id) !== 1)).toEqual([]);
    expect(rows.filter(r => r.n !== 1)).toEqual([]);
  }, 90_000);

  // A pool of one connection keeps a transaction its user opened with a plain BEGIN. The statement with a parameter is
  // described first, so the ones after it wait in the pool's queue until it answers.
  async function rawTransaction(body: (sql: postgres.Sql) => Promise<void>) {
    const sql = postgres(url!, { max: 1, onnotice: () => {} });
    try {
      await sql.unsafe('SELECT 1');
      await sql.unsafe('BEGIN');
      await body(sql);
    } finally {
      await sql.end({ timeout: 2 });
    }
  }
  const stored = async (id: string) => ((await admin.unsafe(`SELECT count(*)::int AS n FROM ${table} WHERE id = $1`, [id])) as unknown as [{ n: number }])[0].n;

  test('on a pool of one connection, a rollback does not take another caller\'s acknowledged write with it', async () => {
    const id = randomUUID();
    await rawTransaction(async (sql) => {
      const first = sql.unsafe('SELECT pg_sleep($1::float)', [0.06]).execute();
      const last = sql.unsafe('SELECT pg_sleep(0.1)').execute();
      // gstack-timing-ok: far less than the first statement runs, and enough for the driver to have sent it
      await Bun.sleep(10);
      const claim = sql.reserve().then(r => r.release());
      const write = sql.unsafe(`INSERT INTO ${table} VALUES ('${id}')`).execute();
      await first;
      await Promise.all([sql.unsafe('ROLLBACK'), last, claim, write]);
    });
    expect(await stored(id)).toBe(1);
  }, 30_000);

  test('on a pool of one connection, an acknowledged COMMIT keeps the row while another caller waits', async () => {
    const id = randomUUID();
    await rawTransaction(async (sql) => {
      await sql.unsafe(`INSERT INTO ${table} VALUES ('${id}')`);
      const first = sql.unsafe('SELECT pg_sleep($1::float)', [0.06]).execute();
      const last = sql.unsafe('SELECT pg_sleep(0.1)').execute();
      // gstack-timing-ok: far less than the first statement runs, and enough for the driver to have sent it
      await Bun.sleep(10);
      const claim = sql.reserve().then(r => r.release());
      const read = sql.unsafe('SELECT $1::int AS another_caller', [1]).execute();
      await first;
      await Promise.all([sql.unsafe('COMMIT'), last, claim, read]);
    });
    expect(await stored(id)).toBe(1);
  }, 30_000);
});
