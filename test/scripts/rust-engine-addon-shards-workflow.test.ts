import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';

// The Rust engine addon job is one cell per target ("Addon and Bun smoke / <target>", macOS and Linux). Its
// engine tests are one pool of Bun processes, as many at once as the runner has CPUs. The job used to be
// split into two halves per target, each run in order; the macOS half went past its 45 minute cap (run
// 46392693119: build 9m58s, store tests 6m06s, parity half 26m31s, cancelled before the other steps ran).
// These checks keep the pool honest: every test file the old halves ran is a lane of the pool, each with the
// environment its own step had, and the cell keeps the required check names without any gate job.
// (The file name keeps its old "shards" name because scripts/structural-suites.tsv lists it.)
type Step = { name?: string; if?: string; uses?: string; run?: string; env?: Record<string, string>; shell?: string; 'timeout-minutes'?: number };
type Job = {
  name?: string;
  needs?: string | string[];
  if?: string;
  'runs-on'?: string;
  'timeout-minutes'?: number;
  strategy?: { 'fail-fast'?: boolean; matrix?: { include?: string } };
  steps?: Step[];
};
type Workflow = { name: string; jobs: Record<string, Job> };
type Cell = { target: string; runner: string };

const root = join(import.meta.dir, '../..');
const text = readFileSync(join(root, '.github/workflows/rust-engine.yml'), 'utf8');
const workflow = load(text) as Workflow;
const addon = workflow.jobs.addon!;
const steps = addon.steps ?? [];
const step = (prefix: string) => {
  const found = steps.find(s => (s.name ?? '').startsWith(prefix));
  if (!found) throw new Error(`no step ${prefix}`);
  return found;
};
const pool = step('Engine tests against the built addon');

// Run the scope job's own script (a push event reads no pull request) and return its matrix.
function scopeTargets(): Cell[] {
  const dir = mkdtempSync(join(tmpdir(), 'scope-'));
  try {
    const out = join(dir, 'out.txt');
    writeFileSync(out, '');
    const run = Bun.spawnSync(['bash', '-c', workflow.jobs.scope!.steps![0]!.run!], {
      env: { PATH: process.env.PATH ?? '', GITHUB_OUTPUT: out, EVENT: 'push' },
    });
    expect(run.exitCode).toBe(0);
    const line = readFileSync(out, 'utf8').split('\n').find(l => l.startsWith('targets='));
    return JSON.parse(line!.slice('targets='.length)) as Cell[];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Run the pool step with a stand-in for xargs that runs no lane, then read back the lanes it built:
// <id>.name and <id>.cmd in the pool directory, in the order of order.txt.
function poolLanes(): { name: string; cmd: string }[] {
  const dir = mkdtempSync(join(tmpdir(), 'pool-'));
  try {
    const bin = join(dir, 'bin');
    Bun.spawnSync(['mkdir', '-p', bin, join(dir, 'tmp')]);
    writeFileSync(join(bin, 'xargs'), '#!/bin/bash\nexit 0\n');
    chmodSync(join(bin, 'xargs'), 0o755);
    Bun.spawnSync(['bash', '-c', pool.run!], {
      cwd: root,
      env: { PATH: `${bin}:${process.env.PATH ?? ''}`, RUNNER_TEMP: join(dir, 'tmp'), GBRAIN_TEST_REQUIRE_RUST_ADDON: '1' },
    });
    const poolDir = join(dir, 'tmp', 'test-pool');
    return readFileSync(join(poolDir, 'order.txt'), 'utf8').split('\n').filter(Boolean).map(id => ({
      name: readFileSync(join(poolDir, `${id}.name`), 'utf8').trim(),
      cmd: readFileSync(join(poolDir, `${id}.cmd`), 'utf8').trim(),
    }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Rust engine addon job: one cell per target, one pool of test lanes', () => {
  test('keeps the workflow name and the check name "Addon and Bun smoke / <target>", one cell per target', () => {
    expect(workflow.name).toBe('Rust engine');
    expect(addon.name).toBe('Addon and Bun smoke / ${{ matrix.target }}');
    expect(scopeTargets()).toEqual([
      { target: 'linux-x64-glibc', runner: 'ubuntu-latest' },
      { target: 'darwin-arm64', runner: 'macos-26' },
    ]);
  });

  test('has no halves and no gate jobs: the cell itself is the required check', () => {
    expect(Object.keys(workflow.jobs).filter(j => j.startsWith('addon-'))).toEqual([]);
    expect(Object.values(workflow.jobs).filter(j => j.name === addon.name)).toEqual([addon]);
    expect(text).not.toContain('matrix.shard');
    expect(text).not.toContain('matrix.label');
  });

  test('the cell has the 55 minute cap, the pool step has 40, and one failing cell does not cancel the other', () => {
    expect(addon['timeout-minutes']).toBe(55);
    expect(pool['timeout-minutes']).toBe(40);
    expect(addon.strategy?.['fail-fast']).toBe(false);
    expect(addon.strategy?.matrix?.include).toBe('${{ fromJSON(needs.scope.outputs.targets) }}');
  });

  test('reuses the addon built from the same rust/ tree, and keeps the pool logs when the pool fails or is cancelled', () => {
    expect(step('Name the built addon').run).toContain('git rev-parse HEAD:rust');
    expect(step('Reuse the addon').uses).toContain('actions/cache/restore@');
    const logs = step('Keep the engine test logs');
    expect(logs.if).toBe('failure() || cancelled()');
    expect(logs.uses).toContain('actions/upload-artifact@');
  });

  test('the pool step makes a missing addon an error for the receipt lanes and keeps one upload of the addon', () => {
    expect(pool.env).toEqual({ GBRAIN_TEST_REQUIRE_RUST_ADDON: '1' });
    expect(steps.filter(s => (s.uses ?? '').startsWith('actions/upload-artifact@') && s.if === undefined).length).toBe(1);
  });

  // [lane name, test file, test timeout, receipt tag (or null), lane runs with no PGLite schema snapshot]
  const SPECIAL: [string, string, number, string | null, boolean][] = [
    ['owner-client-writes', 'test/rust-owner-client-writes.serial.test.ts', 900000, 'rust-store owner-client-writes', true],
    ['owner-notsent-rerun', 'test/rust-owner-notsent-rerun.serial.test.ts', 900000, 'rust-store owner-notsent-rerun', true],
    ['apply-migrations-rust-owner', 'test/apply-migrations-rust-owner.serial.test.ts', 900000, 'rust-store apply-migrations-rust-owner', true],
    ['apply-migrations-rust-swap', 'test/apply-migrations-rust-swap.serial.test.ts', 900000, 'rust-store apply-migrations-rust-swap', true],
    ['apply-migrations-rust-client-conflict', 'test/apply-migrations-rust-client-conflict.serial.test.ts', 900000, 'rust-store apply-migrations-rust-client-conflict', true],
    ['apply-migrations-rust-skill-adoption', 'test/apply-migrations-rust-skill-adoption.serial.test.ts', 900000, 'rust-store apply-migrations-rust-skill-adoption', true],
    ['engine-swap-kill', 'test/engine-swap-kill.serial.test.ts', 300000, null, true],
    ['engine-swap-run', 'test/engine-swap-run.serial.test.ts', 120000, null, true],
    ['token-member-parity', 'test/token-member-cli-parity.serial.test.ts', 60000, null, true],
    ['mcp-receipts', 'test/rust-mcp-receipts.serial.test.ts', 150000, null, true],
    ['write-compare', 'test/shadow-write-compare.test.ts', 60000, 'rust-store write-compare', false],
    ['cli-parity', 'test/rust-cli-parity.serial.test.ts', 60000, 'rust-cli parity', false],
    ['source-target', 'test/rust-cli-source-target.test.ts', 60000, 'rust-cli source-target', false],
    ['private-reads', 'test/rust-engine-private-reads.test.ts', 60000, 'rust-private-reads private-reads', false],
    ['transaction-gate', 'test/rust-engine-transaction-gate.test.ts', 60000, 'rust-store transaction-gate', false],
    ['transaction-lifetime', 'test/rust-engine-transaction-lifetime.test.ts', 60000, 'rust-store transaction-lifetime', false],
    ['write-drain', 'test/rust-engine-write-drain.test.ts', 60000, 'rust-store write-drain', false],
    ['drill-addon', 'test/shadow-drill-addon.test.ts', 60000, 'rust-store drill-addon', false],
    ['writer-seed', 'test/shadow-writer-seed.test.ts', 60000, 'rust-store writer-seed', false],
    ['withdrawn-lead', 'test/rust-engine-withdrawn-lead.test.ts', 60000, 'rust-store withdrawn-lead', false],
    ['addon-install', 'test/rust-engine-addon-install.test.ts', 60000, null, false],
  ];

  test('every test the halves ran is a lane of the pool, with its own test timeout, receipt and snapshot setting', () => {
    const lanes = poolLanes();
    for (const [name, file, timeout, receipt, noSnapshot] of SPECIAL) {
      const lane = lanes.filter(l => l.name === name);
      expect(lane.length).toBe(1);
      const cmd = lane[0]!.cmd;
      expect(cmd).toContain(`--timeout=${timeout} ${file}`);
      if (receipt) expect(cmd).toContain(`bash scripts/run-with-receipt.sh ${receipt} -- bun test`);
      else expect(cmd).not.toContain('run-with-receipt.sh');
      expect(cmd.includes('GBRAIN_NO_SNAPSHOT=1')).toBe(noSnapshot);
      // The step's own environment comes along: a receipt lane gets its receipt directory, and the lanes
      // that need the addon get it required.
      if (receipt) expect(cmd).toContain('GBRAIN_TEST_RECEIPT_DIR=');
    }
    for (const name of ['engine-swap-kill', 'engine-swap-run', 'managed-holds', 'store']) {
      expect(lanes.find(l => l.name === name)!.cmd).toContain('GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RUST_ARM=1');
    }
    for (const name of ['token-member-parity', 'mcp-receipts', 'addon-install']) {
      expect(lanes.find(l => l.name === name)!.cmd).toContain('GBRAIN_TEST_RUST_ADDON_REQUIRED=1');
    }
    const store = lanes.find(l => l.name === 'store')!.cmd;
    for (const file of ['rust-engine-store', 'rust-engine-shell', 'rust-engine-differential', 'rust-engine-store-snapshot']) {
      expect(store).toContain(`test/${file}.test.ts`);
    }
    const holds = lanes.find(l => l.name === 'managed-holds')!.cmd;
    for (const file of ['rust-managed-hold', 'rust-managed-recovery-hold', 'rust-skill-activation-serialized']) {
      expect(holds).toContain(`test/${file}.test.ts`);
    }
  });

  // The small parity files share a Bun process (about eleven to a lane); a few keep a lane of their own. Whatever the
  // grouping, each parity file runs exactly once, with the Rust arm, and only the lifecycle file runs cold.
  test('every parity file runs in exactly one lane, and only the lifecycle file runs with a cold PGLite init', () => {
    const all = readdirSync(join(root, 'test/engine-parity')).filter(f => f.endsWith('.test.ts')).sort();
    const parity = poolLanes().filter(l => l.name.startsWith('parity-'));
    const ran = parity.flatMap(l => l.cmd.split(/\s+/).filter(w => /^test\/engine-parity\/[^/]+\.test\.ts$/.test(w)).map(w => w.slice('test/engine-parity/'.length)));
    expect([...ran].sort()).toEqual(all);
    for (const lane of parity) {
      expect(lane.cmd).toContain('GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RUST_ARM=1');
      expect(lane.cmd.includes('GBRAIN_NO_SNAPSHOT=1')).toBe(lane.name === 'parity-lifecycle');
    }
    expect(parity.find(l => l.name === 'parity-lifecycle')!.cmd).toContain('test/engine-parity/lifecycle.test.ts');
    expect(parity.find(l => l.name === 'parity-lifecycle')!.cmd.match(/test\/engine-parity\//g)!.length).toBe(1);
  });

  test('the parity lanes are few, none holds more than a dozen files, and a shared lane writes a JUnit report that names each file', () => {
    const parity = poolLanes().filter(l => l.name.startsWith('parity-'));
    const files = (l: { cmd: string }) => l.cmd.split(/\s+/).filter(w => w.startsWith('test/engine-parity/'));
    const shared = parity.filter(l => l.name.startsWith('parity-group-'));
    expect(shared.length).toBeGreaterThan(0);
    expect(parity.length).toBeLessThanOrEqual(70);
    for (const lane of parity) expect(files(lane).length).toBeLessThanOrEqual(12);
    for (const lane of shared) expect(lane.cmd).toMatch(new RegExp(`--reporter=junit --reporter-outfile=\\S*/${lane.name}\\.junit\\.xml `));
    // The slowest parity files keep a lane each and start before the shared lanes.
    const order = poolLanes().map(l => l.name);
    for (const name of ['parity-reads-privacy', 'parity-snapshot-body-generation']) {
      expect(order.indexOf(name)).toBeGreaterThan(-1);
      expect(order.indexOf(name)).toBeLessThan(order.indexOf(shared[0]!.name));
    }
  });

  test('every lane passes an explicit test timeout, and no lane name repeats', () => {
    const lanes = poolLanes();
    expect(new Set(lanes.map(l => l.name)).size).toBe(lanes.length);
    for (const lane of lanes) expect(lane.cmd).toMatch(/bun test --timeout=\d+/);
  });

  test('each receipt lane is read by a require-executed-tests step, so a lane that ran no test fails the job', () => {
    const read = steps.map(s => s.run ?? '').filter(r => r.includes('scripts/require-executed-tests.ts')).map(r => r.trim().split(/\s+/).pop());
    expect(read.sort()).toEqual(['rust-cli', 'rust-private-reads', 'rust-store']);
    const used = new Set(poolLanes().map(l => /run-with-receipt\.sh (\S+)/.exec(l.cmd)?.[1]).filter(Boolean));
    expect([...used].sort()).toEqual(['rust-cli', 'rust-private-reads', 'rust-store']);
  });
});
