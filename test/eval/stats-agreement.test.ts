import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import * as Redis from '../../eval/runner/batch/lme-redis-report.ts';
import { judgeGates, type Item } from '../../eval/runner/beam-no-evidence.ts';
import { cohensKappa } from '../../eval/runner/failure-causes/index.ts';
import { cohenKappa, passesKappa, weightedKappa } from '../../eval/runner/stats/agreement.ts';
import { seededRandom } from '../../eval/runner/stats/paired.ts';

const ROOT = resolve(import.meta.dir, '../..');

/** The binary formula most of the nine runners carried before they shared one module. */
function oldBinary(a: boolean[], b: boolean[]): number | null {
  const n = a.length, po = a.filter((x, i) => x === b[i]).length / n;
  const pa = a.filter(Boolean).length / n, pb = b.filter(Boolean).length / n;
  const pe = pa * pb + (1 - pa) * (1 - pb);
  return pe === 1 ? null : (po - pe) / (1 - pe);
}

/** RS1's agreement-weighted form of linear weighted kappa, before the port. */
function oldWeighted(a: number[], b: number[], cats: number[]): number | null {
  const n = a.length, k = cats.length, w = (i: number, j: number) => 1 - Math.abs(i - j) / (k - 1);
  const obs = cats.map(() => cats.map(() => 0));
  a.forEach((x, t) => { obs[cats.indexOf(x)][cats.indexOf(b[t])] += 1 / n; });
  const ra = obs.map(r => r.reduce((s, v) => s + v, 0)), cb = cats.map((_, j) => obs.reduce((s, r) => s + r[j], 0));
  let po = 0, pe = 0;
  for (let i = 0; i < k; i++) for (let j = 0; j < k; j++) { po += w(i, j) * obs[i][j]; pe += w(i, j) * ra[i] * cb[j]; }
  return pe >= 1 ? null : (po - pe) / (1 - pe);
}

describe("Cohen's kappa", () => {
  test('a known table: 0.5, its agreement, chance agreement, class counts and interval', () => {
    const k = cohenKappa([true, true, false, false], [true, false, false, false]);
    expect(k.kappa).toBeCloseTo(0.5, 12);
    expect(k.po).toBe(0.75);
    expect(k.pe).toBe(0.5);
    expect(k.counts).toEqual([{ label: true, a: 2, b: 1 }, { label: false, a: 2, b: 3 }]);
    expect(k.refusal).toBeNull();
    const se = Math.sqrt(0.75 * 0.25 / (4 * 0.25));
    expect(k.ci95![0]).toBeCloseTo(0.5 - 1.959964 * se, 12);
    expect(cohenKappa([true, true, false, false], [true, false, false, false], { z: 1.96 }).ci95![1]).toBeCloseTo(0.5 + 1.96 * se, 12);
  });

  test('matches the formula the runners carried, to floating-point error, on 500 random label sets', () => {
    const random = seededRandom(20261129);
    for (let s = 0; s < 500; s++) {
      const n = 2 + Math.floor(random() * 200), pa = random(), pb = random();
      const a = Array.from({ length: n }, () => random() < pa), b = a.map(x => (random() < 0.7 ? x : random() < pb));
      const want = oldBinary(a, b), got = cohenKappa(a, b).kappa;
      if (want === null) expect(got).toBeNull();
      else expect(got!).toBeCloseTo(want, 12);
    }
  });

  test('an always-"correct" judge against all-"correct" labels has no kappa and cannot pass a gate', () => {
    const k = cohenKappa(Array(60).fill('correct'), Array(60).fill('correct'));
    expect(k.kappa).toBeNull();
    expect(k.refusal).toBe('single_class');
    expect(k.reason).toContain('correct');
    expect(passesKappa(k, 0.6)).toBe(false);
  });

  test('a kappa exactly at the bar passes, and one just under it fails', () => {
    const table = (cells: [number, number, number, number]) => {
      const a: number[] = [], b: number[] = [];
      cells.forEach((n, i) => { for (let k = 0; k < n; k++) { a.push(i < 2 ? 1 : 0); b.push(i % 2 === 0 ? 1 : 0); } });
      return cohenKappa(a, b, { classes: [1, 0] });
    };
    const exact = table([23, 15, 3, 63]);
    expect(exact.kappa).toBeCloseTo(0.6, 12);
    expect(exact.kappa).toBeLessThan(0.6);
    expect(passesKappa(exact, 0.6)).toBe(true);
    const under = table([23, 15, 4, 62]);
    expect(under.kappa!).toBeLessThan(0.6 - 1e-6);
    expect(passesKappa(under, 0.6)).toBe(false);
  });

  test('one constant rater against a varied one is a defined kappa of 0, not a refusal', () => {
    const k = cohenKappa([true, true, true, true], [true, false, true, false]);
    expect(k.kappa).toBe(0);
    expect(k.refusal).toBeNull();
  });

  test('a declared class short of its minimum keeps the kappa for the report but fails the gate', () => {
    const labels = [...Array(20).fill(1), ...Array(4).fill(0)], judge = [...labels];
    const k = cohenKappa(labels, judge, { classes: [1, 0], minPerClass: 5 });
    expect(k.kappa).toBe(1);
    expect(k.refusal).toBe('class_below_minimum');
    expect(k.reason).toContain('0 has 4');
    expect(passesKappa(k, 0.6)).toBe(false);
    expect(passesKappa(cohenKappa(labels, judge, { classes: [1, 0], minPerClass: 4 }), 0.6)).toBe(true);
  });

  test('a declared class with no reference items fails, even when the judge disagrees with the rest', () => {
    const k = cohenKappa([1, 1, 1, 1], [1, 0, 1, 1], { classes: [1, 0], minPerClass: 1 });
    expect(k.refusal).toBe('class_below_minimum');
    expect(passesKappa(k, 0)).toBe(false);
  });

  test('empty, mismatched and undeclared labels refuse', () => {
    expect(cohenKappa([], []).refusal).toBe('empty');
    expect(cohenKappa([true], [true, false]).refusal).toBe('length_mismatch');
    const u = cohenKappa(['a', 'b'], ['a', 'c'], { classes: ['a', 'b'] });
    expect(u.refusal).toBe('unknown_label');
    expect(u.reason).toContain('unknown label "c"');
    for (const r of [cohenKappa([], []), u]) expect(passesKappa(r, -1)).toBe(false);
  });
});

describe('weighted kappa', () => {
  test('the hand-computed 3x3 case is 0.25, with weighted agreement beside it', () => {
    const k = weightedKappa(['F', 'F', 'P', 'P', 'A', 'A'], ['F', 'P', 'P', 'A', 'A', 'F'], ['F', 'P', 'A']);
    expect(k.kappa).toBeCloseTo(0.25, 12);
    expect(k.po).toBeCloseTo(1 - (2 / 3) / 2, 12);
    expect(k.ci95).toBeNull();
  });

  test("matches RS1's agreement-weighted form on 300 random sets", () => {
    const random = seededRandom(7), cats = [0, 0.5, 1];
    for (let s = 0; s < 300; s++) {
      const n = 3 + Math.floor(random() * 80);
      const a = Array.from({ length: n }, () => cats[Math.floor(random() * 3)]);
      const b = a.map(x => (random() < 0.6 ? x : cats[Math.floor(random() * 3)]));
      const want = oldWeighted(a, b, cats), got = weightedKappa(a, b, cats).kappa;
      if (want === null) expect(got).toBeNull();
      else expect(got!).toBeCloseTo(want, 12);
    }
  });

  test('both raters on one point of the scale refuse; an unknown point refuses', () => {
    expect(weightedKappa([1, 1], [1, 1], [0, 0.5, 1]).refusal).toBe('single_class');
    expect(weightedKappa([1, 2], [1, 1], [0, 0.5, 1]).refusal).toBe('unknown_label');
  });
});

describe('the gates that passed a degenerate judge', () => {
  test("the LongMemEval Redis judge check's published tables give the same kappas and verdicts", () => {
    const published = JSON.parse(readFileSync(join(ROOT, 'docs/benchmarks/2026-11-20-longmemeval-redis-harness/judge-check.json'), 'utf8')) as Record<string, Record<'controls' | 'real', { kappa: number; agreement: number; matrix: { yy: number; yn: number; ny: number; nn: number } }>>;
    for (const judge of Object.values(published)) for (const set of [judge.controls, judge.real]) {
      const m = set.matrix;
      const pairs = [...Array(m.yy).fill([1, 1]), ...Array(m.yn).fill([1, 0]), ...Array(m.ny).fill([0, 1]), ...Array(m.nn).fill([0, 0])] as [0 | 1, 0 | 1][];
      const k = Redis.kappa(pairs);
      expect(k.kappa!).toBeCloseTo(set.kappa, 12);
      expect(k.agreement!).toBeCloseTo(set.agreement, 12);
      expect(passesKappa(k, 0.6)).toBe(true);
    }
  });

  test('the LongMemEval Redis gate refuses an always-yes judge on all-yes labels, which it used to pass with kappa 1', () => {
    const k = Redis.kappa(Array(200).fill([1, 1]));
    expect(k.kappa).toBeNull();
    expect(k.refusal).toBe('single_class');
    expect(passesKappa(k, 0.6)).toBe(false);
    expect(Redis.kappa([...Array(199).fill([1, 1]), [1, 0]]).refusal).toBe('class_below_minimum');
  });

  test('the BEAM no-evidence gates fail a judge that agrees with single-class construction labels', () => {
    const items: Item[] = Array.from({ length: 30 }, (_, i) => ({ id: `r${i}`, qid: `q${i}`, instrument: 'rubric', text: 't', label: 'good' }));
    const gates = judgeGates('judge', items, new Map(items.map(i => [i.id, 'good'])), ['good', 'bad'], 15);
    expect(gates.find(g => g.gate === 'kappa >= 0.6')!.pass).toBe(false);
    expect(gates.find(g => g.gate === 'graded in class bad >= 15')).toMatchObject({ value: 0, pass: false });
    expect(gates.find(g => g.gate === 'graded in class good >= 15')!.pass).toBe(true);
  });

  test('the failure-cause gate has no kappa when the held-out rows and the labeller name one cause throughout', () => {
    expect(cohensKappa(Array(40).fill(['retrieval_miss', 'retrieval_miss']))).toBeNull();
  });
});

test('no runner computes kappa outside eval/runner/stats/agreement.ts', () => {
  const formula = /\((?:po|observed|raw|agree \/ n) - (?:pe|expected|chance)\) \/ \(1 - (?:pe|expected|chance)\)|1 - observed \/ expected/;
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (name === 'node_modules' || name.startsWith('.')) continue;
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name) && formula.test(readFileSync(path, 'utf8'))) hits.push(relative(ROOT, path));
    }
  };
  walk(join(ROOT, 'eval'));
  walk(join(ROOT, 'scripts'));
  expect(hits).toEqual(['eval/runner/stats/agreement.ts']);
});
