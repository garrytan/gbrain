/** C1 doctor Git evidence: a refused late read is unknown, never a clean Git result. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { Check } from '../src/commands/doctor.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { capabilityMissing } from '../src/core/rust-engine/errors.ts';
import { gitConvergenceEntry } from '../src/commands/doctor/checks/git-convergence.ts';
import { gitWriterEntry } from '../src/commands/doctor/checks/git-writer.ts';
import { runRulesRegressionDoctor } from '../src/commands/doctor/checks/rules-regression.ts';
import { foreignWritersEntry } from '../src/commands/doctor/checks/foreign-writers.ts';

const root = mkdtempSync(join(tmpdir(), 'gbrain-c1-git-evidence-'));
let engine: PGLiteEngine;

function git(args: string[]) {
  return execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
}

function doctorCtx(e: BrainEngine): DoctorContext {
  return { engine: e, progress: { heartbeat() {} } } as unknown as DoctorContext;
}

/** Keep the served source read while refusing only later raw evidence. */
function withoutRawSql(target: BrainEngine, refuseRaw = false): BrainEngine {
  return new Proxy(target, {
    get(next, property, receiver) {
      if (property === 'capabilities') return new Set([...next.capabilities].filter(capability => capability !== 'raw_sql'));
      if (property === 'executeRaw' && refuseRaw) return async () => { throw capabilityMissing('raw_sql', 'late doctor Git evidence', 'unknown'); };
      const value = Reflect.get(next, property, receiver);
      return typeof value === 'function' ? value.bind(next) : value;
    },
  });
}

beforeAll(async () => {
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'test@example.invalid']);
  git(['config', 'user.name', 'Test']);
  writeFileSync(join(root, 'note.md'), 'note\n');
  git(['add', 'note.md']); git(['commit', '-qm', 'initial']);
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw("INSERT INTO sources(id,name,local_path) VALUES('git-root','git-root',$1)", [root]);
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});

test('served checkout refusal propagates unchanged without new warning routes', async () => {
  const refusal = capabilityMissing('raw_sql', 'roots_live_ordered', 'unknown');
  const refusing = new Proxy(engine, {
    get(target, property, receiver) {
      if (property === 'capabilities') return new Set([...target.capabilities].filter(capability => capability !== 'raw_sql'));
      if (property === 'readDoctorSources') return async () => { throw refusal; };
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as BrainEngine;
  await expect(gitWriterEntry.run(doctorCtx(refusing))).rejects.toBe(refusal);
});

test('ordinary served-source failures still throw instead of becoming capability warnings', async () => {
  const ordinary = new Proxy(engine, {
    get(target, property, receiver) {
      if (property === 'capabilities') return new Set([...target.capabilities].filter(capability => capability !== 'raw_sql'));
      if (property === 'readDoctorSources') return async () => { throw new Error('ordinary source read failure'); };
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as BrainEngine;
  await expect(gitWriterEntry.run(doctorCtx(ordinary))).rejects.toThrow('ordinary source read failure');
});

test('SQL engine source-root statement remains literal and unchanged', () => {
  // test-reads-source-ok[raw-bytes]: the source-root SQL is deliberately pinned as a literal contract.
  const source = readFileSync(join(import.meta.dir, '../src/commands/doctor/checks/git-convergence.ts'), 'utf8');
  expect(source).toContain("'SELECT id, local_path, config FROM sources WHERE archived IS NOT TRUE AND local_path IS NOT NULL ORDER BY id'");
});

test('git convergence late mirror evidence warns while the independent marker still runs', async () => {
  const checks = await gitConvergenceEntry.run(doctorCtx(withoutRawSql(engine, true))) as Check[];
  expect(checks.find(check => check.name === 'git_convergence')).toMatchObject({ status: 'warn', details: { reason: 'engine_capability_missing', health: 'unknown', count: 'unknown' } });
  expect(checks.find(check => check.name === 'tracked_ownership_marker')).toMatchObject({ status: 'ok' });
});

test('foreign writer pending-effect refusal cannot report no foreign writers', async () => {
  const [check] = await foreignWritersEntry.run(doctorCtx(withoutRawSql(engine, true))) as Check[];
  expect(check).toMatchObject({ name: 'foreign_writers', status: 'warn', details: { reason: 'engine_capability_missing', health: 'unknown', count: 'unknown' } });
});

test('served rule source refusal propagates unchanged without a new warning mask', async () => {
  const refusal = capabilityMissing('sources', 'listSourceRecords', 'unknown');
  const refusing = new Proxy(engine, {
    get(target, property, receiver) {
      if (property === 'capabilities') return new Set([...target.capabilities].filter(capability => capability !== 'raw_sql'));
      if (property === 'listSourceRecords') return async () => { throw refusal; };
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as BrainEngine;
  await expect(runRulesRegressionDoctor(doctorCtx(refusing))).rejects.toBe(refusal);
});
