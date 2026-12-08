// bun test ./docs/handoff/parts-cutter/boundedlist.test.ts   (from a repository clone with node_modules; round p16.2)
// Fail-first cases of the bounded-list check (boundedlist.ts, cut.ts --bounded-check).
// BOUNDEDLIST_IMPL=<a module whose check() returns []> runs the same cases without the check: every "flags" case fails.
import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const impl = process.env.BOUNDEDLIST_IMPL ?? './boundedlist.ts';
const { check, parseBoundedSets, BOUNDED_FILE } = await import(impl) as typeof import('./boundedlist.ts');
const HERE = dirname(new URL(import.meta.url).pathname);
const REPO = process.env.BOUNDEDLIST_REPO ?? join(HERE, '../../..');

const listText = (typed: string[], view?: string[]) =>
  `export const TYPED_PREPARATION_READS: ReadonlySet<string> = new Set([${typed.map(n => `'${n}'`).join(', ')},\n  // a comment 'notAName'\n]);\n`
  + (view ? `export const VIEW_BOUND_STORES: ReadonlySet<string> = new Set([${view.map(n => `'${n}'`).join(', ')}]);\n` : '');
const files = (bounded: string, callers: Record<string, string>) => new Map<string, string | null>([[BOUNDED_FILE, bounded], ...Object.entries(callers)]);

describe('bounded-list check on fixtures', () => {
  const ref = listText(['getSource', 'sweepJournalChunk', 'readJournalCeiling'], ['groupPublishStore']);
  const master = files(listText(['getSource']), { 'src/a.ts': 'await engine.getSource(id);' });

  test('parses every bounded set and skips comments', () => {
    const s = parseBoundedSets(ref);
    expect([...s.keys()]).toEqual(['TYPED_PREPARATION_READS', 'VIEW_BOUND_STORES']);
    expect(s.get('TYPED_PREPARATION_READS')!.has('notAName')).toBe(false);
  });
  test('flags a typed member the cut calls and its list lacks (the p16.1 5.1c shape)', () => {
    const cut = files(listText(['getSource']), { 'src/core/persistence/intent-redaction.ts': 'await tx.sweepJournalChunk(q); await tx.readJournalCeiling(s);' });
    expect(check(cut, master, ref).map(f => f.name)).toEqual(['readJournalCeiling', 'sweepJournalChunk']);
  });
  test('flags a view-bound store the cut calls when its file has no VIEW_BOUND_STORES (the p16 5.1c shape)', () => {
    const cut = files(listText(['getSource']), { 'src/core/trust/channel.ts': 'const store = engine.groupPublishStore();' });
    expect(check(cut, master, ref)).toEqual([{ set: 'VIEW_BOUND_STORES', name: 'groupPublishStore', file: 'src/core/trust/channel.ts' }]);
  });
  test('passes when the list names the member, for implementation files, and for pairs master has too', () => {
    const listed = files(listText(['getSource', 'sweepJournalChunk', 'readJournalCeiling'], ['groupPublishStore']), { 'src/x.ts': 'tx.sweepJournalChunk(q); e.groupPublishStore();' });
    expect(check(listed, master, ref)).toEqual([]);
    const impl = files(listText(['getSource']), { 'src/core/postgres-engine.ts': 'this.sweepJournalChunk(q);', 'src/core/engine-sql/j.ts': 'x.readJournalCeiling(1);' });
    expect(check(impl, master, ref)).toEqual([]);
    const m2 = files(listText(['getSource']), { 'src/old.ts': 'e.readJournalCeiling(1);' });
    expect(check(files(listText(['getSource']), { 'src/old.ts': 'e.readJournalCeiling(1);' }), m2, ref)).toEqual([]);
  });
});

// Real plans: p16 (728c2ed414) and p16.1 (9f0d2591de) fail at 5.1c; the plan next to this file passes on every cut.
function runCut(planRev: string | null, cut: string): { code: number; out: string } {
  let plan = join(HERE, 'cut-plan.json');
  if (planRev) {
    const r = Bun.spawnSync(['git', '-C', REPO, 'show', `${planRev}:docs/handoff/parts-cutter/cut-plan.json`], { stdout: 'pipe' });
    if (r.exitCode) throw new Error(`plan ${planRev} not in ${REPO}`);
    plan = `/var/tmp/boundedlist-test/plan-${planRev}.json`; mkdirSync(dirname(plan), { recursive: true }); writeFileSync(plan, r.stdout);
  }
  const r = Bun.spawnSync(['bun', join(HERE, 'cut.ts'), cut, '--bounded-check', '--plan', plan, '--repo', REPO], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, CUT_TYPESCRIPT: process.env.CUT_TYPESCRIPT ?? join(REPO, 'node_modules/typescript/lib/typescript.js') } });
  return { code: r.exitCode ?? -1, out: r.stdout.toString() + r.stderr.toString() };
}
describe('bounded-list check on real plans', () => {
  test('flags p16 5.1c: groupPublishStore and publicationJournalStore are not view-bound', () => {
    const r = runCut('728c2ed414066bf29a87b5fcfc801d3a2bcdcdac', '5.1c');
    expect(r.code).toBe(6);
    expect(r.out).toContain('bounded\t5.1c\tVIEW_BOUND_STORES\tgroupPublishStore\tsrc/core/trust/channel.ts');
    expect(r.out).toContain('bounded\t5.1c\tVIEW_BOUND_STORES\tpublicationJournalStore\tsrc/core/persistence/coordinator.ts');
  }, 120_000);
  test('flags p16.1 5.1c: sweepJournalChunk and readJournalCeiling', () => {
    const r = runCut('9f0d2591dec7e66792b3682af7fa3d883e72af28', '5.1c');
    expect(r.code).toBe(6);
    expect(r.out).toContain('bounded\t5.1c\tTYPED_PREPARATION_READS\tsweepJournalChunk\tsrc/core/persistence/intent-redaction.ts');
    expect(r.out).toContain('bounded\t5.1c\tTYPED_PREPARATION_READS\treadJournalCeiling\tsrc/core/persistence/intent-redaction.ts');
    expect(r.out).not.toContain('VIEW_BOUND_STORES\tgroupPublishStore\tsrc/core/trust/channel.ts');
  }, 120_000);
  test('the current plan passes on every cut', () => {
    const r = runCut(null, 'all');
    expect(r.out).not.toMatch(/^bounded\t/m);
    expect(r.code).toBe(0);
  }, 240_000);
});
