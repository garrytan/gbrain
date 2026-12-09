import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO = resolve(import.meta.dir, '..', '..');
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const raw = (text: string) => `declare const e: any;\n${text}\n`;

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-owned-writer-'));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), text); }
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture'], { cwd: root });
  return root;
}
function manifest(root: string, owner: string, baseline: string, sources: Record<string, string>, entries: unknown[]): string {
  const path = join(root, 'owned.json');
  writeFileSync(path, JSON.stringify({ version: 1, cutSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), owner,
    baseline: { path: baseline, sha256: hash(readFileSync(join(root, baseline), 'utf8')) },
    sources: Object.entries(sources).map(([path, text]) => ({ path, sha256: hash(text) })), entries }));
  return path;
}
function run(script: string, root: string, manifestPath: string) {
  const command = join(REPO, script);
  return spawnSync(script.endsWith('.sh') ? 'bash' : 'bun', [command, '--write-owned-manifest', manifestPath], { encoding: 'utf8', env: { ...process.env, GBRAIN_GUARD_ROOT: root } });
}
function ordinary(script: string, root: string) {
  const command = join(REPO, script);
  return spawnSync(script.endsWith('.sh') ? 'bash' : 'bun', [command], { encoding: 'utf8', env: { ...process.env, GBRAIN_GUARD_ROOT: root } });
}
function expectAtomic(root: string, baseline: string, expected: string) {
  expect(readFileSync(join(root, baseline), 'utf8')).toBe(expected);
  expect(readdirSync(join(root, 'scripts')).some((name) => name.includes('.tmp') || name.endsWith('.lock'))).toBe(false);
}

function fourPhases<T>(set: (fixed: boolean) => void, runPhase: () => T, outcome: (value: T) => number) {
  const counts = [false, true, false, true].map((fixed) => { set(fixed); return outcome(runPhase()); });
  expect(counts).toEqual([1, 0, 1, 0]);
}

describe('scoped owning writers', () => {
  test('raw writer has actual red/green/reversal/restored-green, binds hashes, and preserves held rows', () => {
    const baseline = 'scripts/engine-raw-sql-baseline.tsv'; const before = '# baseline\nsrc/core/a.ts\texecute_raw\t2\nsrc/core/held.ts\texecute_raw\t1\n';
    const old = raw('export const a = () => { e.executeRaw("SELECT 1"); e.executeRaw("SELECT 2"); };');
    const fixed = raw('export const a = () => e.executeRaw("SELECT 1");'); const held = raw('export const held = () => e.executeRaw("SELECT 3");');
    const root = fixture({ [baseline]: before, 'src/core/a.ts': fixed, 'src/core/held.ts': held });
    const file = manifest(root, 'check-engine-raw-sql-ratchet', baseline, { 'src/core/a.ts': fixed }, [{ key: 'src/core/a.ts\texecute_raw', oldRow: 'src/core/a.ts\texecute_raw\t2', occurrence: 1, before: 2, target: 1, observedActual: 1, ownedDelta: 1, heldCount: 0, operation: 'replace', reason: 'fixture owned delta' }]);
    expect(ordinary('scripts/check-engine-raw-sql-ratchet.ts', root).status).toBe(1);
    expectAtomic(root, baseline, before); // no opt-in leaves the ordinary check path at DIFF0
    fourPhases((isFixed) => { writeFileSync(join(root, baseline), before); writeFileSync(join(root, 'src/core/a.ts'), isFixed ? fixed : old); }, () => run('scripts/check-engine-raw-sql-ratchet.ts', root, file), (result) => result.status!);
    expectAtomic(root, baseline, '# baseline\nsrc/core/a.ts\texecute_raw\t1\nsrc/core/held.ts\texecute_raw\t1\n');
    expect(readFileSync(join(root, 'src/core/held.ts'), 'utf8')).toBe(held);
    writeFileSync(join(root, baseline), before + '# changed\n');
    expect(run('scripts/check-engine-raw-sql-ratchet.ts', root, file).status).toBe(1);
    expectAtomic(root, baseline, before + '# changed\n');
    writeFileSync(join(root, baseline), before); writeFileSync(join(root, 'src/core/a.ts'), old);
    expect(run('scripts/check-engine-raw-sql-ratchet.ts', root, file).status).toBe(1);
    expectAtomic(root, baseline, before);
  });

  test('count writer applies the approved mixed target, not the full observed global prune', () => {
    const baseline = 'scripts/engine-raw-sql-baseline.tsv'; const before = 'src/core/mixed.ts\texecute_raw\t8\n';
    const source = raw('export const mixed = () => e.executeRaw("SELECT 1");');
    const root = fixture({ [baseline]: before, 'src/core/mixed.ts': source });
    const file = manifest(root, 'check-engine-raw-sql-ratchet', baseline, { 'src/core/mixed.ts': source }, [{ key: 'src/core/mixed.ts\texecute_raw', oldRow: before.trimEnd(), occurrence: 1, before: 8, target: 7, observedActual: 1, ownedDelta: 1, heldCount: 6, operation: 'replace', reason: 'mixed approved unit only' }]);
    expect(run('scripts/check-engine-raw-sql-ratchet.ts', root, file).status).toBe(0);
    expectAtomic(root, baseline, 'src/core/mixed.ts\texecute_raw\t7\n');
  });

  test('later replacements retain their original baseline positions after an earlier delete', () => {
    const baseline = 'scripts/engine-raw-sql-baseline.tsv'; const before = 'src/core/a.ts\texecute_raw\t1\nsrc/core/b.ts\texecute_raw\t8\n';
    const a = raw('export const a = 1;'); const b = raw('export const b = () => e.executeRaw("SELECT 1");');
    const root = fixture({ [baseline]: before, 'src/core/a.ts': a, 'src/core/b.ts': b });
    const file = manifest(root, 'check-engine-raw-sql-ratchet', baseline, { 'src/core/a.ts': a, 'src/core/b.ts': b }, [
      { key: 'src/core/a.ts\texecute_raw', oldRow: 'src/core/a.ts\texecute_raw\t1', occurrence: 1, before: 1, target: 0, observedActual: 0, ownedDelta: 1, heldCount: 0, operation: 'delete', reason: 'owned delete' },
      { key: 'src/core/b.ts\texecute_raw', oldRow: 'src/core/b.ts\texecute_raw\t8', occurrence: 1, before: 8, target: 7, observedActual: 1, ownedDelta: 1, heldCount: 6, operation: 'replace', reason: 'mixed replacement' },
    ]);
    expect(run('scripts/check-engine-raw-sql-ratchet.ts', root, file).status).toBe(0);
    expectAtomic(root, baseline, 'src/core/b.ts\texecute_raw\t7\n');
  });

  test('page writer changes only fully owned reviewed rows through four actual phases', () => {
    const baseline = 'scripts/page-body-readers-baseline.tsv'; const before = '# baseline\n\nsrc/core/gone.ts\told\tfield\tINLINE\tstale\nsrc/core/held.ts\thold\tfield\tINLINE\theld\n';
    const fixed = 'export const read = (p: { compiled_truth: string }) => p.compiled_truth;\n'; const held = 'export const hold = (p: { timeline: string }) => p.timeline;\n';
    const root = fixture({ [baseline]: before, 'src/core/reader.ts': fixed, 'src/core/held.ts': held });
    fourPhases((isFixed) => { writeFileSync(join(root, baseline), before); writeFileSync(join(root, 'src/core/reader.ts'), isFixed ? fixed : 'export const unrelated = 1;\n'); }, () => {
      const current = readFileSync(join(root, 'src/core/reader.ts'), 'utf8');
      return run('scripts/check-page-body-readers.ts', root, manifest(root, 'check-page-body-readers', baseline, { 'src/core/reader.ts': current }, [
        { operation: 'delete', key: 'src/core/gone.ts\told\tfield', oldRow: 'src/core/gone.ts\told\tfield\tINLINE\tstale', occurrence: 1, sourceMove: 'owned source move', reason: 'fixture stale row' },
        { operation: 'insert', key: 'src/core/reader.ts\tread\tfield', newRow: 'src/core/reader.ts\tread\tfield\tINLINE\towned', occurrence: 1, sourceMove: 'owned source move', reason: 'fixture restored row' },
      ]));
    }, (result) => result.status!);
    expectAtomic(root, baseline, '# baseline\n\nsrc/core/held.ts\thold\tfield\tINLINE\theld\nsrc/core/reader.ts\tread\tfield\tINLINE\towned\n');
    expect(readFileSync(join(root, 'src/core/held.ts'), 'utf8')).toBe(held);
  });

  test('page writer refuses deletion of a live unique reader', () => {
    const baseline = 'scripts/page-body-readers-baseline.tsv'; const row = 'src/core/live.ts\tlive\tfield\tINLINE\tlive\n'; const source = 'export const live = (p: { compiled_truth: string }) => p.compiled_truth;\n';
    const root = fixture({ [baseline]: row, 'src/core/live.ts': source });
    const file = manifest(root, 'check-page-body-readers', baseline, { 'src/core/live.ts': source }, [{ operation: 'delete', key: 'src/core/live.ts\tlive\tfield', oldRow: row.trimEnd(), occurrence: 1, sourceMove: 'not stale', reason: 'must refuse live reader' }]);
    expect(run('scripts/check-page-body-readers.ts', root, file).status).toBe(1); expectAtomic(root, baseline, row);
  });

  test('page writer deletes only an explicit duplicate-key row while its live sibling stays', () => {
    const baseline = 'scripts/page-body-readers-baseline.tsv'; const first = 'src/core/live.ts\tlive\tfield\tINLINE\tkept\n'; const second = 'src/core/live.ts\tlive\tfield\tMETA\tduplicate\n'; const source = 'export const live = (p: { compiled_truth: string }) => p.compiled_truth;\n';
    const root = fixture({ [baseline]: first + second, 'src/core/live.ts': source });
    const file = manifest(root, 'check-page-body-readers', baseline, { 'src/core/live.ts': source }, [{ operation: 'delete', key: 'src/core/live.ts\tlive\tfield', oldRow: second.trimEnd(), occurrence: 1, duplicate: true, sourceMove: 'approved duplicate removal', reason: 'remove duplicate only' }]);
    expect(run('scripts/check-page-body-readers.ts', root, file).status).toBe(0); expectAtomic(root, baseline, first);
  });

  test('silent-catch duplicate selection deletes its second exact row only', () => {
    const baseline = 'scripts/silent-read-catches-baseline.tsv'; const row = 'src/core/empty.ts#missing\tcatch_empty\t1\n'; const source = 'export const noCatch = 1;\n';
    const live = 'declare const e: { getPage(): Promise<string> };\nexport const missing = async () => { try { return await e.getPage(); } catch { return []; } };\n';
    const root = fixture({ [baseline]: row + row, 'src/core/empty.ts': live });
    const file = manifest(root, 'check-silent-read-catches', baseline, { 'src/core/empty.ts': live }, [{ key: 'src/core/empty.ts#missing\tcatch_empty', oldRow: row.trimEnd(), occurrence: 2, before: 1, target: 0, observedActual: 1, ownedDelta: 1, heldCount: 1, duplicate: true, operation: 'delete', reason: 'owned duplicate only' }]);
    expect(run('scripts/check-silent-read-catches.ts', root, file).status).toBe(0); expectAtomic(root, baseline, row);
  });

  test('module writer lowers only the approved row and refuses a stale source hash', () => {
    const baseline = 'scripts/module-size-limits.tsv'; const before = 'src/small.ts\t20\tratchet\towned\nsrc/held.ts\t20\tratchet\theld\n';
    const fixed = 'x\n'.repeat(10); const old = 'x\n'.repeat(11); const held = 'x\n'.repeat(10);
    const root = fixture({ [baseline]: before, 'src/small.ts': fixed, 'src/held.ts': held });
    const file = manifest(root, 'check-module-size', baseline, { 'src/small.ts': fixed }, [{ path: 'src/small.ts', oldRow: 'src/small.ts\t20\tratchet\towned', before: 20, after: 10, sourceMove: 'owned helper move', reason: 'fixture shrink' }]);
    fourPhases((isFixed) => { writeFileSync(join(root, baseline), before); writeFileSync(join(root, 'src/small.ts'), isFixed ? fixed : old); }, () => {
      const current = readFileSync(join(root, 'src/small.ts'), 'utf8');
      return run('scripts/check-module-size.sh', root, manifest(root, 'check-module-size', baseline, { 'src/small.ts': current }, [{ path: 'src/small.ts', oldRow: 'src/small.ts\t20\tratchet\towned', before: 20, after: 10, sourceMove: 'owned helper move', reason: 'fixture shrink' }]));
    }, (result) => result.status!);
    expectAtomic(root, baseline, 'src/small.ts\t10\tratchet\towned\nsrc/held.ts\t20\tratchet\theld\n');
    expect(readFileSync(join(root, 'src/held.ts'), 'utf8')).toBe(held);
  });

  test('kind remains refused and leaves its check path at diff zero', () => {
    const baseline = 'scripts/engine-kind-branches-baseline.tsv'; const source = raw('export const k = () => e.executeRaw("SELECT 1");');
    const root = fixture({ [baseline]: '# baseline\n', 'src/core/a.ts': source });
    const file = manifest(root, 'check-engine-kind-branches', baseline, { 'src/core/a.ts': source }, [{ key: 'src/core/a.ts\tkind_case' }]);
    const before = readFileSync(join(root, baseline), 'utf8'); const result = run('scripts/check-engine-kind-branches.ts', root, file);
    expect(result.status).toBe(1); expect(result.stderr).toContain('does not opt into scoped writes'); expectAtomic(root, baseline, before);
  });
});
