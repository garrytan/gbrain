/**
 * #14819: a worktree on this host that no source writes to any more (its source moved, or it was retired) whose folder is
 * gone is no reason to warn on every doctor run. A folder a source still writes to, or that a source or sync names, still is.
 * Runs on PGLite and, when DATABASE_URL is set, on real PostgreSQL. Reported by @Kkkkkuro.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { hostIdFor } from '../src/core/persistence/identity.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { foreignWritersEntry } from '../src/commands/doctor/checks/foreign-writers.ts';
import type { Check } from '../src/commands/doctor.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const kind of testBackends()) describe(`#14819 idle worktrees (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-fw-14819-'));

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      const pglite = new PGLiteEngine();
      await pglite.connect({});
      await pglite.initSchema();
      engine = pglite;
      close = () => pglite.disconnect();
    }
  }, 120_000);
  afterAll(async () => { await close(); rmSync(dir, { recursive: true, force: true }); }, 60_000);

  const check = async (): Promise<Check> => (await foreignWritersEntry.run({ engine, progress: { heartbeat() {} } } as unknown as DoctorContext) as Check[])[0]!;
  const reasons = (c: Check): string => ((c.details as { partial_reasons?: string[] } | undefined)?.partial_reasons ?? []).join('\n');
  async function worktree(path: string, source: string | null): Promise<string> {
    const id = randomUUID();
    await engine.executeRaw('INSERT INTO persistence_worktrees(id,owner_host_id) VALUES($1::uuid,$2::uuid)', [id, hostIdFor(engine)]);
    await engine.executeRaw('INSERT INTO persistence_host_bindings(worktree_id,host_id,local_path,coordination_path) VALUES($1::uuid,$2::uuid,$3,$3)', [id, hostIdFor(engine), path]);
    if (source) {
      await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [source, path]);
      await engine.executeRaw(`INSERT INTO persistence_source_bindings(source_id,source_incarnation,worktree_id)
        SELECT id, incarnation, $2::uuid FROM sources WHERE id=$1`, [source, id]);
    }
    return id;
  }

  test('only a missing folder something still writes to warns', async () => {
    const live = join(dir, 'live'), idle = join(dir, 'idle-gone'), retired = join(dir, 'retired-gone'), used = join(dir, 'used-gone');
    mkdirSync(live);
    await worktree(live, 'live-src');
    await worktree(idle, null);
    const retiredId = await worktree(retired, null);
    await engine.executeRaw("UPDATE persistence_worktrees SET state='retired' WHERE id=$1::uuid", [retiredId]);
    expect(reasons(await check())).toBe('');

    await worktree(used, 'used-src');
    const missing = await check();
    expect(missing.status).toBe('warn');
    expect(reasons(missing)).toContain(used);
    expect(reasons(missing)).not.toContain(idle);
    expect(reasons(missing)).not.toContain(retired);

    await engine.setConfig('sync.repo_path', idle);
    expect(reasons(await check())).toContain(idle);
  }, 60_000);
});
