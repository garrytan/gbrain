/**
 * #12854: foreign_writers must record missing/inaccessible configured writer roots in skipped[]
 * so the check warns with partial=true instead of reporting ok / not_applicable.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { foreignWritersEntry } from '../src/commands/doctor/checks/foreign-writers.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gbrain-fw-12854-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

test('missing configured writer root marks foreign_writers warn with partial=true while no-root stays ok', async () => {
  const runFor = (repoPath: string | null) =>
    foreignWritersEntry.run({
      engine: {
        executeRaw: async () => [],
        getConfig: async (key: string) => (key === 'sync.repo_path' ? repoPath : null),
      },
      progress: { heartbeat() {} },
    } as unknown as DoctorContext);

  const noRootRes = await runFor(null);
  expect(Array.isArray(noRootRes)).toBe(true);
  const [noRoot] = Array.isArray(noRootRes) ? noRootRes : [];
  expect(noRoot).toMatchObject({ name: 'foreign_writers', status: 'ok' });

  const missingPath = join(dir, 'does-not-exist');
  const missingRes = await runFor(missingPath);
  expect(Array.isArray(missingRes)).toBe(true);
  const [missing] = Array.isArray(missingRes) ? missingRes : [];
  expect(missing).toMatchObject({
    name: 'foreign_writers',
    status: 'warn',
    details: { partial: true },
  });
  const reasons = (missing?.details as { partial_reasons?: string[] })?.partial_reasons ?? [];
  expect(reasons.some((r) => r.includes(missingPath) && r.includes('missing or inaccessible'))).toBe(true);
});

test('multi-host managed brain skips another host missing root while still warning when this host bound root is missing', async () => {
  const { PGLiteEngine } = await import('../src/core/pglite-engine.ts');
  const { hostIdFor } = await import('../src/core/persistence/identity.ts');
  const { randomUUID } = await import('node:crypto');
  const engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  try {
    const thisHost = hostIdFor(engine);
    const otherHost = randomUUID();
    const otherWorktree = randomUUID();
    const ownWorktree = randomUUID();
    const foreignMissing = join(dir, 'other-host-only');
    const ownMissing = join(dir, 'this-host-missing');

    await engine.executeRaw("INSERT INTO sources(id,name,local_path) VALUES('remote-src','remote-src',$1)", [foreignMissing]);
    await engine.executeRaw(
      "INSERT INTO persistence_worktrees(id,owner_host_id) VALUES($1::uuid,$2::uuid)",
      [otherWorktree, otherHost],
    );
    await engine.executeRaw(
      "INSERT INTO persistence_host_bindings(worktree_id,host_id,local_path,coordination_path) VALUES($1::uuid,$2::uuid,$3,$3)",
      [otherWorktree, otherHost, foreignMissing],
    );

    const otherHostRes = await foreignWritersEntry.run({ engine, progress: { heartbeat() {} } } as unknown as DoctorContext);
    const [otherCheck] = Array.isArray(otherHostRes) ? otherHostRes : [];
    expect(otherCheck).toMatchObject({ name: 'foreign_writers', status: 'ok', readiness_state: 'not_applicable' });

    await engine.executeRaw(
      "INSERT INTO persistence_worktrees(id,owner_host_id) VALUES($1::uuid,$2::uuid)",
      [ownWorktree, thisHost],
    );
    await engine.executeRaw(
      "INSERT INTO persistence_host_bindings(worktree_id,host_id,local_path,coordination_path) VALUES($1::uuid,$2::uuid,$3,$3)",
      [ownWorktree, thisHost, ownMissing],
    );

    const ownHostRes = await foreignWritersEntry.run({ engine, progress: { heartbeat() {} } } as unknown as DoctorContext);
    const [ownCheck] = Array.isArray(ownHostRes) ? ownHostRes : [];
    expect(ownCheck).toMatchObject({ name: 'foreign_writers', status: 'warn', details: { partial: true } });
    const reasons = (ownCheck?.details as { partial_reasons?: string[] })?.partial_reasons ?? [];
    expect(reasons.some((r) => r.includes(ownMissing))).toBe(true);
    expect(reasons.some((r) => r.includes(foreignMissing))).toBe(false);
  } finally {
    await engine.disconnect();
  }
});
