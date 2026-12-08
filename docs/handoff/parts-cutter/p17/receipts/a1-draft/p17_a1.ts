#!/usr/bin/env bun
/**
 * Independent A1 accounting for a parts-cutter plan.
 *
 * A1 is the canonical manifest metric: non-test source additions under
 * src/, rust/, scripts/, or admin/, excluding Markdown and *.generated.ts.
 * Whole files use git added lines. Hub files use the canonical unit parser and
 * a trimmed-line multiset difference per changed unit; new container shells
 * count their header. Imports deliberately have no unit contribution.
 *
 * Modes:
 *   Owner-only comparison (rejects candidate changes outside supplied moves):
 *     bun p17_a1.ts --repo /code/garrytan/gbrain --baseline p16.json \
 *       --candidate owner.json --moves owner-moves.tsv --out result.json
 *   Single-plan mapped-placement report (does not accept a placement delta):
 *     bun p17_a1.ts --repo /code/garrytan/gbrain --single-plan cut-plan.json --out result.json
 *
 * Neither mode accounts override text. It reports source-path overrides explicitly
 * as exclusions, so its totals are mapped-placement-only rather than current A1.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

type Plan = {
  master: string; merged: string; prs: string[];
  files: Record<string, string>; hubs: Record<string, Record<string, string>>;
  masterOnly: string[]; overrides: Record<string, Record<string, string | null>>;
};
type UnitApi = typeof import('/code/garrytan/gbrain/docs/handoff/parts-cutter/units.ts');
type Contribution = { path: string; key: string; cut: string; a1: number; kind: 'file' | 'unit' | 'shell' };
type Move = { path: string; key: string; old: string; next: string };

function arg(name: string) {
  const i = process.argv.indexOf(name);
  if (i < 0 || !process.argv[i + 1]) throw new Error(`missing ${name}`);
  return process.argv[i + 1];
}
function git(repo: string, args: string[], allowMissing = false): string | null {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (r.status === 0) return r.stdout;
  if (allowMissing && r.status === 128) return null;
  throw new Error(`git ${args.join(' ')} failed: ${r.stderr.trim()}`);
}
function blob(repo: string, sha: string, path: string): string | null {
  return git(repo, ['show', `${sha}:${path}`], true);
}
function sourcePath(path: string): boolean {
  return (path.startsWith('src/') || path.startsWith('rust/') || path.startsWith('scripts/') || path.startsWith('admin/'))
    && !/\/tests?\//.test(path) && !path.endsWith('.md') && !/\.generated\.ts$/.test(path);
}
function sourceOverrides(plan: Plan) {
  const entries: { cut: string; path: string; blob: string | null }[] = [];
  for (const [cut, paths] of Object.entries(plan.overrides ?? {})) for (const [path, blob] of Object.entries(paths)) {
    if (sourcePath(path)) entries.push({ cut, path, blob: blob as string | null });
  }
  return entries;
}
function changedLines(g: string, m: string): number {
  const master = new Map<string, number>();
  for (const line of m.split('\n')) {
    const key = line.trim(); master.set(key, (master.get(key) ?? 0) + 1);
  }
  let added = 0;
  for (const line of g.split('\n')) {
    const key = line.trim(), n = master.get(key) ?? 0;
    if (n) master.set(key, n - 1); else if (key) added++;
  }
  return added;
}
function lines(text: string) { return text.split('\n').length; }
function numstat(repo: string, master: string, merged: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const row of (git(repo, ['diff', '--numstat', master, merged]) ?? '').split('\n')) {
    if (!row) continue;
    const [added, , path] = row.split('\t');
    out.set(path, added === '-' ? 0 : Number(added));
  }
  return out;
}
function mapped(plan: Plan, path: string, key: string): string | undefined {
  return plan.hubs[path]?.[key] ?? plan.files[path];
}
function account(plan: Plan, repo: string, unit: UnitApi): Contribution[] {
  if (sourceOverrides(plan).length) throw new Error('account() cannot produce overall A1 while source-path overrides are excluded; use mappedPlacementAccount()');
  return mappedPlacementAccount(plan, repo, unit);
}
function mappedPlacementAccount(plan: Plan, repo: string, unit: UnitApi): Contribution[] {
  const contributions: Contribution[] = [];
  const additions = numstat(repo, plan.master, plan.merged);
  const accountedPaths = new Set<string>();
  for (const [path, cut] of Object.entries(plan.files)) {
    if (!sourcePath(path)) continue;
    if (plan.hubs[path]) throw new Error(`${path} is both file and hub`);
    contributions.push({ path, key: 'whole', cut, a1: additions.get(path) ?? 0, kind: 'file' });
    accountedPaths.add(path);
  }
  for (const [path, keys] of Object.entries(plan.hubs)) {
    if (!sourcePath(path)) continue;
    if (!/\.(ts|tsx)$/.test(path)) throw new Error(`source hub is not TypeScript: ${path}`);
    const g = blob(repo, plan.merged, path) ?? '';
    const m = blob(repo, plan.master, path) ?? '';
    const collapse = unit.collapseSet(path, g, m);
    const gt = unit.unitsOf(path, g, collapse), mt = unit.unitsOf(path, m, collapse);
    for (const [key, gUnit] of gt.units) {
      const mUnit = mt.units.get(key);
      if (mUnit && unit.norm(mUnit.node.getText()) === unit.norm(gUnit.node.getText())) continue;
      const a1 = mUnit ? changedLines(gUnit.node.getText(), mUnit.node.getText()) : lines(gUnit.node.getText());
      if (!a1) continue;
      const cut = keys[key];
      if (!cut) throw new Error(`positive unit is unmapped: ${path}#${key}`);
      contributions.push({ path, key, cut, a1, kind: 'unit' });
    }
    for (const [key, container] of gt.containers) {
      if (!key || mt.containers.has(key) || mt.units.has(key)) continue;
      const a1 = lines(container.header);
      if (!a1) continue;
      const shell = `${key} / #shell`, cut = keys[shell];
      if (!cut) throw new Error(`positive shell is unmapped: ${path}#${shell}`);
      contributions.push({ path, key: shell, cut, a1, kind: 'shell' });
    }
    accountedPaths.add(path);
  }
  // A plan may omit a changed source path only when it is deliberately masterOnly.
  for (const path of additions.keys()) {
    if (!sourcePath(path) || accountedPaths.has(path)) continue;
    if (plan.masterOnly.includes(path)) continue;
    throw new Error(`changed source path has no file/hub placement: ${path}`);
  }
  return contributions;
}
function totals(plan: Plan, cs: Contribution[]) {
  const perCut: Record<string, number> = Object.fromEntries(plan.prs.map(p => [p, 0]));
  for (const c of cs) {
    if (!(c.cut in perCut)) throw new Error(`unknown cut ${c.cut} for ${c.path}#${c.key}`);
    perCut[c.cut] += c.a1;
  }
  const groups: Record<string, string[]> = {
    'PR-A/PR-B/PR-8': ['PR-A', 'PR-B', 'PR-8'],
    '5.1a-5.1c': ['5.1a', '5.1b', '5.1c'], '5.1d-5.1f': ['5.1d', '5.1e', '5.1f'],
    '5.1g-5.3': ['5.1g', '5.1h', '5.1i', '5.2', '5.3'], '5.4-5.10': ['5.4', '5.5', '5.6', '5.7', '5.8', '5.9', '5.10'],
    '6.1-6.8': ['6.1', '6.2', '6.3', '6.4', '6.5', '6.6', '6.7', '6.8'],
    '7.1-7.6': ['7.1', '7.2', '7.3', '7.4', '7.5', '7.6'], '8.1-8.7': ['8.1', '8.2', '8.3', '8.4', '8.5', '8.6', '8.7'],
    '9.1-9.4': ['9.1', '9.2', '9.3', '9.4'],
  };
  const perGroup = Object.fromEntries(Object.entries(groups).map(([name, cuts]) => [name, cuts.reduce((n, cut) => n + (perCut[cut] ?? 0), 0)]));
  return { perCut, perGroup, total: Object.values(perCut).reduce((a, b) => a + b, 0) };
}
function movesFrom(path: string): Move[] {
  const rows = readFileSync(path, 'utf8').trim().split('\n');
  if (rows.shift() !== 'path\tkey_json\told\tnew') throw new Error('unexpected moves TSV header');
  return rows.map(row => {
    const [p, rawKey, old, next] = row.split('\t');
    return { path: p, key: JSON.parse(rawKey), old, next };
  });
}
/** Coverage only: proves every changed non-masterOnly source unit has a plan mapping, not byte identity. */
function finalPlanSourceCoverage(plan: Plan, repo: string, unit: UnitApi) {
  const missing: { path: string; key: string }[] = [];
  const additions = numstat(repo, plan.master, plan.merged);
  for (const path of additions.keys()) {
    if (!sourcePath(path) || plan.masterOnly.includes(path)) continue;
    if (plan.files[path]) continue;
    const keys = plan.hubs[path];
    if (!keys) { missing.push({ path, key: 'whole' }); continue; }
    const g = blob(repo, plan.merged, path) ?? '', m = blob(repo, plan.master, path) ?? '';
    const collapse = unit.collapseSet(path, g, m), gt = unit.unitsOf(path, g, collapse), mt = unit.unitsOf(path, m, collapse);
    for (const [key, gUnit] of gt.units) {
      const mUnit = mt.units.get(key);
      if (mUnit && unit.norm(gUnit.node.getText()) === unit.norm(mUnit.node.getText())) continue;
      if (!keys[key]) missing.push({ path, key });
    }
    for (const [key] of gt.containers) if (key && !mt.containers.has(key) && !mt.units.has(key) && !keys[`${key} / #shell`]) missing.push({ path, key: `${key} / #shell` });
  }
  return missing;
}
function validateCandidate(base: Plan, candidate: Plan, moves: Move[]) {
  const wanted = new Map(moves.map(m => [`${m.path}\0${m.key}`, m]));
  const seen = new Set<string>();
  const paths = new Set([...Object.keys(base.files), ...Object.keys(base.hubs), ...Object.keys(candidate.files), ...Object.keys(candidate.hubs)]);
  for (const path of paths) {
    const keys = new Set([...Object.keys(base.hubs[path] ?? {}), ...Object.keys(candidate.hubs[path] ?? {})]);
    if (keys.size) for (const key of keys) {
      const before = mapped(base, path, key), after = mapped(candidate, path, key), id = `${path}\0${key}`;
      if (before === after) continue;
      const want = wanted.get(id);
      if (!want || before !== want.old || after !== want.next) throw new Error(`unexpected placement change: ${path}#${key}: ${before} -> ${after}`);
      seen.add(id);
    } else {
      const before = base.files[path], after = candidate.files[path], id = `${path}\0whole`;
      if (before === after) continue;
      const want = wanted.get(id);
      if (!want || before !== want.old || after !== want.next) throw new Error(`unexpected file placement change: ${path}: ${before} -> ${after}`);
      seen.add(id);
    }
  }
  for (const id of wanted.keys()) if (!seen.has(id)) throw new Error(`owner move not present in candidate: ${id}`);
  for (const field of ['master', 'merged', 'prs', 'masterOnly', 'overrides'] as const) if (JSON.stringify(base[field]) !== JSON.stringify(candidate[field])) throw new Error(`candidate changed non-placement field ${field}`);
}

const repo = resolve(arg('--repo'));
const singlePlanPath = process.argv.includes('--single-plan') ? arg('--single-plan') : null;
const unit = await import(`${repo}/docs/handoff/parts-cutter/units.ts`) as UnitApi;
const delta = <T extends Record<string, number>>(a: T, b: T) => Object.fromEntries(new Set([...Object.keys(a), ...Object.keys(b)]).values().map(k => [k, (b[k] ?? 0) - (a[k] ?? 0)]));
const mappedOnly = (plan: Plan) => {
  const coverageMissing = finalPlanSourceCoverage(plan, repo, unit);
  if (coverageMissing.length) throw new Error(`plan source coverage is incomplete: ${JSON.stringify(coverageMissing.slice(0, 5))}`);
  return { totals: totals(plan, mappedPlacementAccount(plan, repo, unit)), coverageMissing, sourceOverrides: sourceOverrides(plan) };
};
let result: unknown;
if (singlePlanPath) {
  if (process.argv.includes('--baseline') || process.argv.includes('--candidate') || process.argv.includes('--moves')) throw new Error('--single-plan cannot be combined with comparison options');
  const plan = JSON.parse(readFileSync(singlePlanPath, 'utf8')) as Plan;
  const one = mappedOnly(plan);
  result = {
    mode: 'single-plan',
    accountingScope: 'mapped-placement-only; source-path overrides excluded',
    formula: 'whole-file git added lines; hub unit trimmed-line multiset diff; new container shell header; source filter src/rust/scripts/admin excluding test/tests, Markdown, and *.generated.ts',
    refs: { master: plan.master, merged: plan.merged },
    mappedPlacement: one.totals,
    exclusions: { sourcePathOverrides: one.sourceOverrides, note: 'Override text can change source A1 at its cut; these totals are not current overall A1 or an overall cap verdict.' },
    validation: { finalPlanSourceCoverageMissing: one.coverageMissing.length, note: 'Coverage checks plan mappings only. Official materialized-cut receipt separately proves byte identity.' },
    raw: 'not measured: raw requires materialized merged-PR end trees; no raw threshold conclusion is authorized by this run.',
  };
} else {
  const baseline = JSON.parse(readFileSync(arg('--baseline'), 'utf8')) as Plan;
  const candidate = JSON.parse(readFileSync(arg('--candidate'), 'utf8')) as Plan;
  const moves = movesFrom(arg('--moves'));
  if (baseline.master !== candidate.master || baseline.merged !== candidate.merged) throw new Error('plans do not share accounting refs');
  validateCandidate(baseline, candidate, moves);
  const baseOne = mappedOnly(baseline), candidateOne = mappedOnly(candidate);
  const base = baseOne.totals, next = candidateOne.totals;
  const baseContrib = mappedPlacementAccount(baseline, repo, unit), candidateContrib = mappedPlacementAccount(candidate, repo, unit);
  const hubificationResiduals = Object.keys(candidate.hubs).flatMap(path => {
    if (!(path in baseline.files) || !sourcePath(path)) return [];
    const before = baseContrib.filter(c => c.path === path).reduce((n, c) => n + c.a1, 0);
    const after = candidateContrib.filter(c => c.path === path).reduce((n, c) => n + c.a1, 0);
    return [{ path, beforeWholeFileA1: before, candidateMappedUnitA1: after, residual: before - after }];
  }).filter(row => row.residual !== 0);
  const owner = moves.map(move => {
    const found = candidateContrib.filter(c => c.path === move.path && c.key === move.key);
    if (found.length !== 1) throw new Error(`owner move must have one positive mapped contribution: ${move.path}#${move.key}; got ${found.length}`);
    const c = found[0];
    if (c.cut !== move.next) throw new Error(`candidate placement did not control contribution: ${move.path}#${move.key}`);
    return { ...move, a1: c.a1, kind: c.kind };
  });
  result = {
    mode: 'owner-only-comparison',
    accountingScope: 'mapped-placement-only; source-path overrides excluded',
    formula: 'whole-file git added lines; hub unit trimmed-line multiset diff; new container shell header; source filter src/rust/scripts/admin excluding test/tests, Markdown, and *.generated.ts',
    refs: { master: baseline.master, merged: baseline.merged },
    validation: { ownerMoves: moves.length, candidateOnlyContainsOwnerMoves: true, finalPlanSourceCoverageMissing: candidateOne.coverageMissing.length, note: 'Coverage checks plan mappings only. Official materialized-cut receipt separately proves byte identity.' },
    baselineMappedPlacement: base, candidateMappedPlacement: next,
    mappedPlacementDelta: { perCut: delta(base.perCut, next.perCut), perGroup: delta(base.perGroup, next.perGroup), total: next.total - base.total },
    exclusions: { baselineSourcePathOverrides: baseOne.sourceOverrides, candidateSourcePathOverrides: candidateOne.sourceOverrides, note: 'Override text can change source A1 at its cut; mapped-placement totals are not current overall A1 or an overall cap verdict.' },
    ownerMoves: owner,
    ownerMoveMappedA1: owner.reduce((n, x) => n + x.a1, 0),
    hubificationResiduals,
    imports: 'zero by the canonical unit metric: imports are intentionally not units; source import text remains an unmeasured raw-diff concern.',
    raw: 'not measured: raw requires materialized merged-PR end trees; no raw threshold conclusion is authorized by this run.',
  };
}
const out = arg('--out'); writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
