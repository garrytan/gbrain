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

const { parityTest, selected } = parityArms(testBackends());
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
});

// Every case is served by the Rust store: a typed refusal fails here, not only a missing member.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-migrations.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 0, diverged: 0 });
});
