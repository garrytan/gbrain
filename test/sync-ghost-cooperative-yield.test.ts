import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanGhostSource } from '../src/core/ghost-pages.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { GIT_HOLD_OP, gitHoldFingerprint } from '../src/core/persistence/sync-holds.ts';
import {
  countSyncGhosts, settleSyncGhostScans, syncGhostDecisions, SYNC_GHOST_CHECK_LIMIT, SYNC_GHOST_REPORT_OP,
} from '../src/core/persistence/sync-ghosts.ts';
import { envForFile } from './helpers/with-env.ts';

const dir = mkdtempSync(join(tmpdir(), 'sync-ghost-yield-'));
envForFile({ GBRAIN_HOME: join(dir, 'home') });

class ScanEngine extends PGLiteEngine {
  onRow?: (index: number) => void;
  reportWrites = 0;

  override async executeRaw<T = Record<string, unknown>>(...args: Parameters<PGLiteEngine['executeRaw']>): Promise<T[]> {
    const [sql, params] = args;
    if (sql.startsWith('UPDATE op_checkpoints') && params?.[0] === SYNC_GHOST_REPORT_OP) this.reportWrites++;
    const rows = await super.executeRaw<T>(...args);
    if (this.onRow && sql.startsWith('SELECT id, slug, source_path, source_uri, withheld_source_path FROM pages')) {
      rows.forEach((row, i) => Object.defineProperty(rows, i, { get: () => {
        this.onRow?.(i);
        return row;
      } }));
    }
    return rows;
  }
}

const engine = new ScanEngine();

beforeAll(async () => {
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(dir, { recursive: true, force: true });
});

async function source(id: string, count: number, db = engine) {
  const root = join(dir, id);
  mkdirSync(join(root, 'notes'), { recursive: true });
  await db.executeRaw('INSERT INTO sources(id,name,local_path,last_sync_at) VALUES($1,$1,$2,now())', [id, root]);
  const owner = await claimWorktree(db, id, root);
  await db.executeRaw(`INSERT INTO pages(source_id,slug,type,title)
    SELECT $1, 'notes/missing-' || i, 'note', 'Missing' FROM generate_series(1, $2::int) i ORDER BY i`, [id, count]);
  return { root, incarnation: owner.source_incarnation };
}

async function report(id: string) {
  expect(await countSyncGhosts(engine, id)).toBeNull();
  await settleSyncGhostScans(engine);
  expect(syncGhostDecisions.at(-1)).toEqual({ source_id: id, decision: 'scan_done' });
  const result = await countSyncGhosts(engine, id);
  const [row] = await engine.executeRaw('SELECT completed_keys FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
    [SYNC_GHOST_REPORT_OP, id]);
  expect(row?.completed_keys).toEqual(result ? [result] : []);
  return result;
}

test('ambiguous storage after the confirmation limit suppresses the whole notice', async () => {
  const id = 'late-ambiguity';
  const { root } = await source(id, 52);
  writeFileSync(join(root, 'notes/Late Ambig.md'), '');
  writeFileSync(join(root, 'notes/late-ambig.mdx'), '');
  await engine.executeRaw("INSERT INTO pages(source_id,slug,type,title) VALUES($1,'notes/late-ambig','note','Ambiguous')", [id]);
  const scan = await scanGhostSource(engine, id, { candidateLimit: SYNC_GHOST_CHECK_LIMIT, yieldSliceMs: 1 });
  expect(scan).toMatchObject({ status: 'unknown', reason: 'ambiguous_storage', inspected: 53, candidates: 52, truncated: true });
  expect(scan.ghosts).toHaveLength(50);
  expect(await report(id)).toBeNull();
});

const wideRows = 40;
async function wideSource(id: string, dbOnly: boolean, db = engine) {
  const { root } = await source(id, dbOnly ? 0 : SYNC_GHOST_CHECK_LIMIT, db);
  if (dbOnly) writeFileSync(join(root, 'gbrain.yml'), 'storage:\n  db_only:\n    - wide/\n');
  mkdirSync(join(root, 'wide'));
  for (let i = 0; i < 200; i++) writeFileSync(join(root, `wide/other-${i}.md`), '');
  await db.executeRaw(`INSERT INTO pages(source_id,slug,type,title)
    SELECT $1, 'wide/missing-' || i, 'note', 'Missing' FROM generate_series(1, $2::int) i ORDER BY i`, [id, wideRows]);
}

async function duringBatch<T>(
  db: ScanEngine,
  range: { start: number; count: number; stepClockMs?: number },
  run: () => Promise<T>,
  onTimer?: () => void,
) {
  const { start, count, stepClockMs } = range;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let current = -1;
  let firedAt = -1;
  const origNow = performance.now.bind(performance);
  let extraMs = 0;
  if (stepClockMs !== undefined) {
    performance.now = () => origNow() + extraMs;
  }
  db.onRow = index => {
    current = index;
    if (stepClockMs !== undefined && index >= start) extraMs += stepClockMs;
    if (index === start + 1) timer = setTimeout(() => {
      firedAt = current;
      onTimer?.();
    }, 0);
  };
  try {
    const result = await run();
    expect(firedAt).toBeGreaterThan(start);
    expect(firedAt).toBeLessThan(start + count - 1);
    if (onTimer) expect(current).toBe(firedAt);
    return result;
  } finally {
    performance.now = origNow;
    clearTimeout(timer);
    db.onRow = undefined;
  }
}

test('timers run during consecutive pre-cap confirmations without resetting the slice clock on confirm()', async () => {
  const id = 'timer-pre-cap-confirm';
  const { root } = await source(id, 0);
  mkdirSync(join(root, 'wide'));
  for (let i = 0; i < 60; i++) writeFileSync(join(root, `wide/other-${i}.md`), '');
  await engine.executeRaw(`INSERT INTO pages(source_id,slug,type,title)
    SELECT $1, 'wide/missing-' || i, 'note', 'Missing' FROM generate_series(1, 25) i ORDER BY i`, [id]);
  const scan = await duringBatch(engine, { start: 0, count: 25, stepClockMs: 2 }, () => scanGhostSource(engine, id,
    { candidateLimit: SYNC_GHOST_CHECK_LIMIT, yieldSliceMs: 10 }));
  expect(scan).toMatchObject({ status: 'known', inspected: 25, candidates: 25, truncated: false });
  expect(scan.ghosts).toHaveLength(25);
});

for (const dbOnly of [false, true]) {
  const kind = dbOnly ? 'db-only' : 'post-cap';
  const start = dbOnly ? 0 : SYNC_GHOST_CHECK_LIMIT;
  test(`timers run inside a single ${kind} batch for direct and background scans`, async () => {
    const id = `timer-${kind}`;
    await wideSource(id, dbOnly);
    const scan = await duringBatch(engine, { start, count: wideRows }, () => scanGhostSource(engine, id,
      { candidateLimit: SYNC_GHOST_CHECK_LIMIT, yieldSliceMs: 1 }));
    const total = wideRows + (dbOnly ? 0 : SYNC_GHOST_CHECK_LIMIT);
    expect(scan).toMatchObject({ status: 'known', inspected: total, candidates: dbOnly ? 0 : total, truncated: !dbOnly });
    const saved = await duringBatch(engine, { start, count: wideRows, stepClockMs: 2 }, () => report(id));
    if (dbOnly) expect(saved).toBeNull();
    else expect(saved).toMatchObject({ count: 50, truncated: true });
  });

  test(`a timer can cancel a ${kind} batch with the original reason`, async () => {
    const id = `abort-${kind}`;
    await wideSource(id, dbOnly);
    const controller = new AbortController();
    const reason = new Error('cancel scan');
    await duringBatch(engine, { start, count: wideRows }, async () => {
      await expect(scanGhostSource(engine, id, { candidateLimit: SYNC_GHOST_CHECK_LIMIT, yieldSliceMs: 1, signal: controller.signal }))
        .rejects.toBe(reason);
    }, () => controller.abort(reason));
  });
}

test('even without yielding, an aborted signal stops the next row before confirmation', async () => {
  const id = 'abort-no-yield';
  await source(id, 3);
  const controller = new AbortController();
  const reason = new Error('stop between rows');
  let visited = 0;
  engine.onRow = index => {
    visited++;
    if (index === 1) controller.abort(reason);
  };
  try {
    await expect(scanGhostSource(engine, id, { candidateLimit: 0, signal: controller.signal })).rejects.toBe(reason);
    expect(visited).toBe(2);
  } finally {
    engine.onRow = undefined;
  }
});

test('a disconnect during the background row loop aborts without writing a partial report', async () => {
  const db = new ScanEngine();
  const id = 'disconnect';
  await db.connect({});
  try {
    await db.initSchema();
    await wideSource(id, false, db);
    let disconnect: Promise<void> | undefined;
    await duringBatch(db, { start: SYNC_GHOST_CHECK_LIMIT, count: wideRows, stepClockMs: 2 }, async () => {
      await countSyncGhosts(db, id);
      await settleSyncGhostScans(db);
      await disconnect;
    }, () => { disconnect = db.disconnect(); });
    expect(syncGhostDecisions.at(-1)).toEqual({ source_id: id, decision: 'scan_aborted' });
    expect(db.reportWrites).toBe(0);
  } finally {
    await db.disconnect();
  }
}, 120_000);

for (const count of [0, 50, 51]) {
  test(`background notice at ${count} candidates`, async () => {
    const id = `boundary-${count}`;
    await source(id, count);
    const saved = await report(id);
    if (!count) expect(saved).toBeNull();
    else expect(saved).toMatchObject({ count: 50, truncated: count === 51 });
  });
}

for (const count of [50, 51]) {
  test(`all confirmed ghosts held with ${count} candidates`, async () => {
    const id = `held-${count}`;
    const { incarnation } = await source(id, count);
    const paths = Array.from({ length: 50 }, (_, i) => `notes/missing-${i + 1}.md`);
    await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint, completed_keys, updated_at)
      SELECT $1, fingerprint, jsonb_build_array(jsonb_build_object('path', path)), now()
      FROM unnest($2::text[], $3::text[]) AS holds(fingerprint, path)`,
    [GIT_HOLD_OP, paths.map(path => gitHoldFingerprint(id, incarnation, path)), paths]);
    const saved = await report(id);
    if (count === 50) expect(saved).toBeNull();
    else expect(saved).toMatchObject({ count: 0, truncated: true, samples: [] });
  });
}

test('yielding preserves the complete audit and repair scan', async () => {
  const id = 'full-audit';
  const { root } = await source(id, 52);
  writeFileSync(join(root, 'notes/missing-1.md'), '');
  const full = await scanGhostSource(engine, id);
  expect(full).toMatchObject({ status: 'known', inspected: 52, file_backed: 52, candidates: 51, truncated: false });
  expect(full.ghosts).toHaveLength(51);
  expect(await scanGhostSource(engine, id, { yieldSliceMs: 1 })).toEqual(full);
});
