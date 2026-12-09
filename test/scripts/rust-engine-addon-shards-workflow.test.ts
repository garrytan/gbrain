import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { DEFAULT_WEIGHT, assignParts, parsePart, parseWeights } from '../../scripts/rust-engine-pool-split.ts';
import { whoReads } from '../../scripts/trunk/addon-job-census.ts';

// The Rust engine addon job is one cell per target part ("Addon and Bun smoke / <target>": Linux one cell, macOS two
// parallel cells, "(part 1/2)" and "(part 2/2)", each running about half of the lanes). Its
// engine tests are one pool of Bun processes, as many at once as the runner has CPUs. The job used to be
// split into two halves per target, each run in order; the macOS half went past its 45 minute cap (run
// 46392693119: build 9m58s, store tests 6m06s, parity half 26m31s, cancelled before the other steps ran).
// These checks keep the pool honest: every test file the old halves ran is a lane of the pool, each with the
// environment its own step had, and the cell keeps the required check names without any gate job.
// (The file name keeps its old "shards" name because scripts/structural-suites.tsv lists it.)
type Step = { id?: string; name?: string; if?: string; uses?: string; run?: string; env?: Record<string, string>; shell?: string; 'timeout-minutes'?: number };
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
type Cell = { target: string; runner: string; part: string };

const root = join(import.meta.dir, '../..');
// The Rust-arm variable rides along only while a file reads it (scripts/trunk/addon-job-census.ts, rule 4).
const ARM = whoReads(root, ['GBRAIN_TEST_RUST_ARM']).size ? 'GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RUST_ARM=1' : 'GBRAIN_TEST_RUST_ADDON_REQUIRED=1';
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
const darwinAddon = workflow.jobs['darwin-addon']!;
const linuxAddon = workflow.jobs['linux-addon']!;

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
// <id>.name and <id>.cmd in the pool directory, in the order of order.txt (this part's lanes; part "1/1" runs all).
function poolRun(part = '1/1'): { lanes: { name: string; cmd: string }[]; receipts: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'pool-'));
  try {
    const bin = join(dir, 'bin');
    Bun.spawnSync(['mkdir', '-p', bin, join(dir, 'tmp')]);
    writeFileSync(join(bin, 'xargs'), '#!/bin/bash\nexit 0\n');
    chmodSync(join(bin, 'xargs'), 0o755);
    Bun.spawnSync(['bash', '-c', pool.run!], {
      cwd: root,
      env: { PATH: `${bin}:${process.env.PATH ?? ''}`, RUNNER_TEMP: join(dir, 'tmp'), GBRAIN_TEST_REQUIRE_RUST_ADDON: '1', POOL_PART: part, GITHUB_OUTPUT: join(dir, 'output.txt') },
    });
    const poolDir = join(dir, 'tmp', 'test-pool');
    // Ids are numbered over the whole list, so a lane keeps its id in every part; the .cmd of a shared-parity lane names
    // its JUnit file under this run's own directory, which differs per call.
    const lanes = readFileSync(join(poolDir, 'order.txt'), 'utf8').split('\n').filter(Boolean).map(id => ({
      name: readFileSync(join(poolDir, `${id}.name`), 'utf8').trim(),
      // A shared parity lane's JUnit file sits under this call's own temp directory; hide it so calls compare equal.
      cmd: readFileSync(join(poolDir, `${id}.cmd`), 'utf8').trim().split(dir).join('<tmp>'),
    }));
    const line = readFileSync(join(dir, 'output.txt'), 'utf8').split('\n').find(l => l.startsWith('receipts='));
    return { lanes, receipts: line!.slice('receipts='.length).split(/\s+/).filter(Boolean) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const poolLanes = (part = '1/1') => poolRun(part).lanes;

describe('Rust engine addon job: one cell per target part, one pool of test lanes', () => {
  test('keeps the workflow name and the check name "Addon and Bun smoke / <target>", one cell per target', () => {
    expect(workflow.name).toBe('Rust engine');
    // Linux keeps its check name; a macOS cell shows its part.
    expect(addon.name).toBe("Addon and Bun smoke / ${{ matrix.part == '1/1' && matrix.target || format('{0} (part {1})', matrix.target, matrix.part) }}");
    expect(scopeTargets()).toEqual([
      { target: 'linux-x64-glibc', runner: 'ubuntu-latest', part: '1/1' },
      { target: 'darwin-arm64', runner: 'macos-26', part: '1/2' },
      { target: 'darwin-arm64', runner: 'macos-26', part: '2/2' },
    ]);
  });

  test('has no halves and no gate jobs: the cell itself is the required check', () => {
    expect(Object.keys(workflow.jobs).filter(j => j.startsWith('addon-'))).toEqual([]);
    expect(Object.values(workflow.jobs).filter(j => (j.name ?? '').startsWith('Addon and Bun smoke'))).toEqual([addon]);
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
    // The key and the reuse cache are the macOS build job's now (the Linux cell's are linux-addon's).
    const darwin = (name: string) => (darwinAddon.steps ?? []).find(s => (s.name ?? '').startsWith(name))!;
    expect(darwin('Name the built addon').run).toContain('git rev-parse HEAD:rust');
    expect(darwin('Reuse the addon').uses).toContain('actions/cache/restore@');
    const logs = step('Keep the engine test logs');
    expect(logs.if).toBe('failure() || cancelled()');
    expect(logs.uses).toContain('actions/upload-artifact@');
  });

  test('the pool step makes a missing addon an error for the receipt lanes, and takes its part from the matrix', () => {
    expect(pool.env).toEqual({ GBRAIN_TEST_REQUIRE_RUST_ADDON: '1', POOL_PART: '${{ matrix.part }}' });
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
    ['engine-swap-run-1of3', 'test/engine-swap-run.serial.test.ts', 120000, 'rust-store engine-swap-run-1of3', true],
    ['engine-swap-run-2of3', 'test/engine-swap-run.serial.test.ts', 120000, 'rust-store engine-swap-run-2of3', true],
    ['engine-swap-run-3of3', 'test/engine-swap-run.serial.test.ts', 120000, 'rust-store engine-swap-run-3of3', true],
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
  // A special lane is expected once its test file is in the tree.
  const landed = (name: string) => {
    const row = SPECIAL.find(r => r[0] === name);
    if (name === 'managed-holds') return existsSync(join(root, 'test/rust-managed-hold.test.ts'));
    return !row || existsSync(join(root, row[1]));
  };

  test('every test the halves ran is a lane of the pool, with its own test timeout, receipt and snapshot setting', () => {
    const lanes = poolLanes();
    for (const [name, file, timeout, receipt, noSnapshot] of SPECIAL.filter(r => landed(r[0]))) {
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
    for (const name of ['engine-swap-kill', 'engine-swap-run-1of3', 'engine-swap-run-2of3', 'engine-swap-run-3of3', 'managed-holds', 'store'].filter(landed)) {
      expect(lanes.find(l => l.name === name)!.cmd).toContain(ARM);
    }
    for (const name of ['token-member-parity', 'mcp-receipts', 'addon-install'].filter(landed)) {
      expect(lanes.find(l => l.name === name)!.cmd).toContain('GBRAIN_TEST_RUST_ADDON_REQUIRED=1');
    }
    const store = lanes.find(l => l.name === 'store')!.cmd;
    for (const file of ['rust-engine-store', 'rust-engine-shell', 'rust-engine-differential', 'rust-engine-store-snapshot']) {
      expect(store).toContain(`test/${file}.test.ts`);
    }
    if (landed('managed-holds')) {
      const holds = lanes.find(l => l.name === 'managed-holds')!.cmd;
      for (const file of ['rust-managed-hold', 'rust-managed-recovery-hold', 'rust-skill-activation-serialized']) {
        expect(holds).toContain(`test/${file}.test.ts`);
      }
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
      expect(lane.cmd).toContain(ARM);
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
    for (const name of ['parity-reads-privacy', 'parity-snapshot-body-generation'].filter(n => existsSync(join(root, `test/engine-parity/${n.slice('parity-'.length)}.test.ts`)))) {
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

// ---- the macOS pool runs as two parallel cells that share one addon build ----
const MAC_PARTS = ['1/2', '2/2'];
const RECEIPT_TAGS = ['rust-cli', 'rust-private-reads', 'rust-store'];
const key = (l: { name: string; cmd: string }) => `${l.name}\t${l.cmd}`;

describe('Rust engine addon job: the macOS pool is two parallel cells', () => {
  test('the two macOS parts are disjoint, their union is the whole lane list, and part 1/1 is that list in its order', () => {
    const whole = poolLanes('1/1');
    const [one, two] = MAC_PARTS.map(p => poolLanes(p));
    expect(one!.length).toBeGreaterThan(0);
    expect(two!.length).toBeGreaterThan(0);
    const inOne = new Set(one!.map(key));
    expect(two!.filter(l => inOne.has(key(l)))).toEqual([]);
    expect([...one!, ...two!].map(key).sort()).toEqual(whole.map(key).sort());
    // Each part keeps the order of the whole list, which is the order xargs starts the lanes in.
    for (const part of [one!, two!]) expect(part.map(key)).toEqual(whole.map(key).filter(k => part.map(key).includes(k)));
    expect(new Set(whole.map(l => l.name)).size).toBe(whole.length);
  });

  test('every test file runs in a macOS part exactly as often as on Linux, so no file is dropped', () => {
    const files = (lanes: { cmd: string }[]) => lanes.flatMap(l => l.cmd.match(/test\/[A-Za-z0-9_./-]+\.test\.ts/g) ?? []).sort();
    const whole = files(poolLanes('1/1'));
    expect(new Set(whole).size).toBeGreaterThan(100);
    expect(files(MAC_PARTS.flatMap(p => poolLanes(p)))).toEqual(whole);
  });

  test('the parts are balanced on the lane weights: within 2 percent of each other, and no lane is missing a weight', () => {
    const weights = parseWeights(readFileSync(join(root, 'scripts/rust-engine-pool-weights.tsv'), 'utf8'));
    const names = poolLanes('1/1').map(l => l.name);
    expect(names.filter(n => !weights.has(n))).toEqual([]);
    const sums = MAC_PARTS.map(p => poolLanes(p).reduce((a, l) => a + weights.get(l.name)!, 0));
    expect(Math.abs(sums[0]! - sums[1]!) / (sums[0]! + sums[1]!)).toBeLessThan(0.02);
    // The lane that sets the longest run of a part is much shorter than half of the pool's work.
    for (const p of MAC_PARTS) expect(Math.max(...poolLanes(p).map(l => weights.get(l.name)!))).toBeLessThan(sums[0]! / 3);
  });

  test('part 1/1 runs every lane; a malformed part fails the pool step', () => {
    expect(poolLanes('1/1').length).toBeGreaterThan(poolLanes('1/2').length);
    const dir = mkdtempSync(join(tmpdir(), 'pool-bad-'));
    try {
      const bin = join(dir, 'bin');
      Bun.spawnSync(['mkdir', '-p', bin, join(dir, 'tmp')]);
      writeFileSync(join(bin, 'xargs'), '#!/bin/bash\nexit 0\n');
      chmodSync(join(bin, 'xargs'), 0o755);
      const run = (part: string, script = pool.run!) => Bun.spawnSync(['bash', '-c', script], {
        cwd: root,
        env: { PATH: `${bin}:${process.env.PATH ?? ''}`, RUNNER_TEMP: join(dir, 'tmp'), GBRAIN_TEST_REQUIRE_RUST_ADDON: '1', POOL_PART: part, GITHUB_OUTPUT: join(dir, 'output.txt') },
      });
      // The stand-in xargs runs no lane, so a good run ends non-zero at its "did not finish" report; what these checks
      // read is whether the step got as far as the pool (it prints "pool wall time" only after the split and the checks).
      const text = (part: string, script?: string) => { const r = run(part, script); return `${r.stdout}${r.stderr}`; };
      for (const part of ['', '0/2', '3/2', '1/0', 'a/b']) {
        expect(run(part).exitCode).not.toBe(0);
        expect(text(part)).not.toContain('pool wall time');
      }
      // A lane taken out of the list would leave its no-test-ran check skipped in every part, so the pool step refuses it.
      const without = pool.run!.split('\n').filter(l => !l.trimStart().startsWith('lane private-reads ')).join('\n');
      expect(without).not.toBe(pool.run!);
      expect(text('1/2', without)).toContain('::error::No lane of the pool holds a rust-private-reads receipt');
      expect(text('1/2', without)).not.toContain('pool wall time');
      expect(text('1/2')).toContain('pool wall time');
      expect(text('1/2')).not.toContain('No lane of the pool');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a no-test-ran check runs only in a part whose lanes hold its receipt, and every receipt is checked in some part', () => {
    const checks: [string, string][] = [
      ['Fail the withdrawn-lead lane when no test ran', 'rust-store'],
      ['Fail the private-reads lane when no test ran', 'rust-private-reads'],
      ['Fail the CLI parity lane when no test ran', 'rust-cli'],
    ];
    expect(pool.id).toBe('pool');
    for (const [name, tag] of checks) {
      const check = step(name);
      expect(check.if).toBe(`contains(format(' {0} ', steps.pool.outputs.receipts), ' ${tag} ')`);
      expect(check.run).toContain(`"$RUNNER_TEMP/receipts" ${tag}`);
    }
    for (const part of ['1/1', ...MAC_PARTS]) {
      const run = poolRun(part);
      const own = new Set(run.lanes.map(l => /run-with-receipt\.sh (\S+)/.exec(l.cmd)?.[1]).filter((t): t is string => !!t));
      expect(run.receipts.sort()).toEqual([...own].sort());
    }
    expect(new Set(MAC_PARTS.flatMap(p => poolRun(p).receipts))).toEqual(new Set(RECEIPT_TAGS));
    expect(poolRun('1/1').receipts.sort()).toEqual(RECEIPT_TAGS);
  });

  test('the macOS addon is built once by darwin-addon and handed to both cells; the cells do not build', () => {
    expect(darwinAddon['runs-on']).toBe('macos-26');
    expect(darwinAddon.needs).toBe('scope');
    expect(darwinAddon.if).toContain('github.event_name != \'schedule\'');
    expect(darwinAddon.if).toContain("contains(needs.scope.outputs.targets, 'darwin-arm64')");
    expect(darwinAddon.strategy).toBeUndefined();
    const build = (darwinAddon.steps ?? []).filter(s => (s.run ?? '').includes('bun run rust:build'));
    expect(build.length).toBe(1);
    expect(build[0]!.if).toBe("steps.addoncache.outputs.cache-hit != 'true'");
    const hand = (darwinAddon.steps ?? []).filter(s => (s.uses ?? '').startsWith('actions/upload-artifact@'));
    expect(hand.length).toBe(1);
    expect(hand[0]!.name).toBe("Hand the addon to this run's macOS jobs");
    expect(JSON.stringify(hand[0])).toContain('gbrain-engine-addon-build-darwin-arm64');
    expect(JSON.stringify(hand[0])).toContain('"overwrite":true');
    // The reuse cache entry is saved by a cell after its smoke test, never by the build job.
    expect(darwinAddon.steps!.filter(s => (s.uses ?? '').startsWith('actions/cache/save@')).map(s => JSON.stringify(s)).join('')).not.toContain('steps.addonkey');
    // The cells take it as linux-addon's does, and never install Rust or build.
    expect(addon.needs).toEqual(['scope', 'linux-addon', 'darwin-addon']);
    expect(JSON.stringify(steps.find(s => (s.uses ?? '').startsWith('actions/download-artifact@')))).toContain('gbrain-engine-addon-build-${{ matrix.target }}');
    expect(steps.some(s => (s.run ?? '').includes('rust:build') || (s.run ?? '').includes('rustup'))).toBe(false);
    expect(linuxAddon.steps!.some(s => (s.run ?? '').includes('bun run rust:build'))).toBe(true);
    // A job re-run after the handoff artifact expired takes the same addon from the cache.
    const fallback = step('Take the same addon from the cache');
    expect(fallback.if).toBe("steps.handoff.outcome == 'failure'");
  });

  test('per-cell names do not collide: logs carry the part, the addon is uploaded and cached by the first part only', () => {
    const logs = step('Keep the engine test logs');
    expect(JSON.stringify(logs)).toContain('engine-test-logs-${{ matrix.target }}-${{ steps.cell.outputs.slug }}');
    expect(step('Name this cell').run).toContain('echo "slug=${BASH_REMATCH[1]}of${BASH_REMATCH[2]}"');
    const uploads = steps.filter(s => (s.uses ?? '').startsWith('actions/upload-artifact@'));
    expect(uploads.map(s => s.name)).toEqual(['Keep the engine test logs when the pool fails or times out', 'Keep the addon as an artifact']);
    const addonUpload = uploads.find(s => s.name === 'Keep the addon as an artifact')!;
    expect(addonUpload.if).toBe("startsWith(matrix.part, '1/')");
    expect(JSON.stringify(addonUpload)).toContain('gbrain-engine-addon-${{ matrix.target }}');
    const saves = steps.filter(s => (s.uses ?? '').startsWith('actions/cache/save@'));
    expect(saves.length).toBe(1);
    expect(saves[0]!.name).toBe('Keep the addon for runs with the same rust/ tree');
    expect(saves[0]!.if).toBe("steps.cell.outputs.reused != 'true' && startsWith(matrix.part, '1/')");
    // Saved only after the smoke test, which every cell runs.
    const index = (name: string) => steps.findIndex(s => (s.name ?? '').startsWith(name));
    expect(index('Smoke test under Bun')).toBeGreaterThan(-1);
    expect(index('Keep the addon for runs')).toBeGreaterThan(index('Smoke test under Bun'));
    // Every cell of the matrix has a distinct (target, part), so these names are distinct per cell.
    const cells = scopeTargets().map(c => `${c.target}/${c.part}`);
    expect(new Set(cells).size).toBe(cells.length);
  });
});

describe('scripts/rust-engine-pool-split.ts', () => {
  const lane = (name: string, i: number) => ({ id: String(i + 1).padStart(3, '0'), name });
  test('puts every lane in exactly one part, longest first onto the lighter part, and is deterministic', () => {
    const lanes = ['a', 'b', 'c', 'd', 'e'].map(lane);
    const weights = parseWeights('a\t100\nb\t60\nc\t50\nd\t40\ne\t10\n');
    const parts = assignParts(lanes, weights, 2);
    expect(parts).toEqual([0, 1, 1, 0, 1]);
    expect(assignParts(lanes, weights, 2)).toEqual(parts);
    expect(assignParts(lanes, weights, 1)).toEqual([0, 0, 0, 0, 0]);
  });

  test('a lane with no weight gets the default weight and is still assigned', () => {
    const lanes = ['heavy', 'new-1', 'new-2'].map(lane);
    const parts = assignParts(lanes, parseWeights('heavy\t' + (DEFAULT_WEIGHT * 2) + '\n'), 2);
    expect(parts).toEqual([0, 1, 1]);
    expect(parts.every(p => p === 0 || p === 1)).toBe(true);
  });

  test('refuses a malformed part, weight table, empty lane name or repeated lane name', () => {
    for (const part of ['', '0/2', '3/2', '1/0', '1', '1/2/3', 'a/b']) expect(() => parsePart(part)).toThrow();
    expect(parsePart('2/2')).toEqual({ k: 2, n: 2 });
    expect(() => parseWeights('a 10\n')).toThrow();
    expect(() => parseWeights('a\t10\na\t20\n')).toThrow();
    expect(() => assignParts([lane('x', 0), lane('x', 1)], new Map(), 2)).toThrow();
    expect(() => assignParts([lane('', 0)], new Map(), 2)).toThrow();
  });
});
