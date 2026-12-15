/**
 * C1 carry parity: the reads the upgrade migrations reach on a Rust brain, on every arm (PGLite always; Postgres with
 * DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: v0.22.4's audit (`scanBrainSources`, brain-writer.ts) walks every live source that has a local path, in
 *    id order, and leaves out archived sources and sources without a path; asked for one source id, it walks that
 *    source even when it is archived, and walks nothing for an unknown id. Each answer is the same on every arm, with
 *    a positive case and a control.
 *  - Regression: the audit read its sources through `executeRaw`, which the Rust engine refuses, so apply-migrations
 *    stopped at v0.22.4 on a Rust brain with a typed `engine_capability_missing`.
 *  - Why existing coverage misses it: test/brain-writer*.test.ts run the audit on PGLite only; no test drove it
 *    through a Rust arm.
 *  - Seam: none. Real engines, typed members, real files in a temp directory shared by every arm.
 *  - Named equivalence: a new Rust brain is database-only, like `gbrain init --pglite --db-only` (the owner ruled that
 *    `--rust` makes a brain without managed storage), so its default source has no path and the v0.22.4 audit records
 *    `skipped` / `no_sources_registered` on every arm. The pathless-default case pins that answer.
 *
 * Strict: a typed `engine_capability_missing` anywhere in a case is a failure, and the completion check below proves
 * every selected arm reached every member.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { archiveSource, createSource, parityArms, rustArmTally } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustArmRequested } from './rust-arm.ts';
import { scanBrainSources, type AuditReport } from '../../src/core/brain-writer.ts';
import { readDoctorSources } from '../../src/core/engine-sql/doctor-sources.ts';
import { __setTestEngineOverride, __testing as v0_22_4 } from '../../src/commands/migrations/v0_22_4.ts';

const { parityTest, selected, arms, resetArm } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['readDoctorSources'] as const;

/** The engine, with each member call recorded as reached on success and a typed refusal turned into a failure. */
function strict(engine: BrainEngine, backend: string): BrainEngine {
  return new Proxy(engine, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        const result = (value as (...a: unknown[]) => unknown).apply(engine, args);
        if (!(result instanceof Promise)) return result;
        return result.then(done => { reached.add(`${backend}:${prop}`); return done; }, (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${prop}: typed refusal is a parity failure`);
          throw error;
        });
      };
    },
  });
}

const ROOT = mkdtempSync(join(tmpdir(), 'gbrain-c1-migrations-'));
const NOTES = join(ROOT, 'notes');
const OLD = join(ROOT, 'old');
for (const dir of [NOTES, OLD]) mkdirSync(dir, { recursive: true });
writeFileSync(join(NOTES, 'harbor.md'), '---\ntitle: Harbor\ntype: note\n---\nThe harbor page.\n');
writeFileSync(join(NOTES, 'broken.md'), '---\ntitle: Broken\ntype: note\nThe closing fence is missing.\n');
writeFileSync(join(OLD, 'archive.md'), '---\ntitle: Archive\ntype: note\n---\nAn archived page.\n');

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
  for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true);
});

const shape = (report: AuditReport) => ({
  total: report.total,
  sources: report.per_source.map(s => ({ id: s.source_id, path: s.source_path, status: s.status, total: s.total, codes: s.errors_by_code })),
});

describe('C1 carry: migration reads', () => {
  parityTest('v0.22.4 audit walks live sources with a path, and one named source even when archived', {
    methods: ['readDoctorSources', 'getConfig'],
  }, async (raw, backend) => {
    await createSource(raw, backend, 'notes', {}, NOTES);
    await createSource(raw, backend, 'old', {}, OLD);
    await createSource(raw, backend, 'pathless', {});
    await archiveSource(raw, backend, 'old');
    const e = strict(raw, backend);
    const answers = {
      all: shape(await scanBrainSources(e)),
      archivedById: shape(await scanBrainSources(e, { sourceId: 'old' })),
      unknownId: shape(await scanBrainSources(e, { sourceId: 'no-such-source' })),
    };
    expect(answers.all.sources.map(s => s.id)).toEqual(['notes']);
    expect(answers.archivedById.sources.map(s => s.id)).toEqual(['old']);
    expect(answers.unknownId).toEqual({ total: 0, sources: [] });
    return answers;
  });

  parityTest('v0.22.4 audit on a database-only brain: the default source has no path, so the audit skips', {
    methods: ['readDoctorSources', 'getConfig'],
  }, async (raw, backend) => {
    const e = strict(raw, backend);
    const sources = await e.readDoctorSources('local_path_state');
    expect(sources).toEqual([{ id: 'default', local_path: null, archived: false }]);
    const report = await scanBrainSources(e);
    expect(report.per_source).toEqual([]);
    __setTestEngineOverride(e);
    let audit: Awaited<ReturnType<typeof v0_22_4.phaseBAudit>>;
    try {
      audit = await v0_22_4.phaseBAudit({ yes: true, dryRun: false, noAutopilotInstall: true });
    } finally {
      __setTestEngineOverride(null);
    }
    expect(audit.phase).toEqual({ name: 'audit', status: 'skipped', detail: 'no_sources_registered' });
    return { sources, report: shape(report), phase: audit.phase };
  });
});

/**
 * The audit's source order on Postgres is the order of the statements it ran before it moved to the typed read:
 * `ORDER BY id` in the database's collation, live statement first and the pre-v34 statement (no `archived` column)
 * second. On an en_US database that order is a-b, ab, a-c; byte order (COLLATE "C") would give a-b, a-c, ab. The Rust
 * store keeps byte order (docs/guides/engine-swap.md names this list among the lists that reorder on a non-C source).
 */
const OLD_LIVE = "SELECT id, local_path, config->>'kind' AS kind FROM sources WHERE local_path IS NOT NULL AND archived IS NOT TRUE ORDER BY id";
const OLD_ANY = "SELECT id, local_path, config->>'kind' AS kind FROM sources WHERE local_path IS NOT NULL ORDER BY id";

test('[postgres] the v0.22.4 audit keeps the old source order, live and pre-v34 statements both', async () => {
  const arm = arms().find(a => a.backend === 'postgres');
  if (!arm) return; // Postgres arm only: the order is the database collation's.
  await resetArm(arm);
  const engine = arm.engine;
  for (const id of ['ab', 'a-c', 'a-b', 'a-a']) await createSource(engine, 'postgres', id, {}, join(NOTES, id));
  await archiveSource(engine, 'postgres', 'a-a');
  const [{ collation }] = await engine.executeRaw<{ collation: string }>('SELECT datcollate AS collation FROM pg_database WHERE datname = current_database()');

  const oldLive = await engine.executeRaw(OLD_LIVE);
  const oldAny = await engine.executeRaw(OLD_ANY);
  const sent: string[] = [];
  const preV34 = (async (sql: string, params?: unknown[]) => {
    sent.push(sql);
    if (sent.length === 1) throw new Error('column "archived" does not exist');
    return engine.executeRaw(sql, params);
  }) as Parameters<typeof readDoctorSources>[0];

  expect(await engine.readDoctorSources('brain_writer_live')).toEqual(oldLive as never);
  expect(await readDoctorSources(preV34, 'brain_writer_live')).toEqual(oldAny as never);
  expect(sent).toEqual([OLD_LIVE, OLD_ANY]);
  expect((await scanBrainSources(engine)).per_source.map(s => s.source_id)).toEqual(oldLive.map(r => (r as { id: string }).id));
  // The pinned e2e image is en_US: there the old order is not byte order, so this case tells the two apart.
  if (/^en_US/.test(collation)) expect(oldLive.map(r => (r as { id: string }).id)).toEqual(['a-b', 'ab', 'a-c']);
});

// Every case is served by the Rust store: a typed refusal fails here, not only a missing member.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-migrations.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 0, diverged: 0 });
});
