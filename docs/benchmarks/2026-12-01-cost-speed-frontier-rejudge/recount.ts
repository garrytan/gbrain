#!/usr/bin/env bun
/**
 * Rebuilds every frontier-judged cost-and-speed table, accuracy breakdown, paired comparison,
 * withdrawn-fact slice, bulk-vs-held-back F6 split and scaled extraction $/Mtok sensitivity from
 * docs/benchmarks/2026-11-24-cost-speed/records.tar.gz, records/f6-extract.tar.gz,
 * records/verdicts.ndjson and records/verdicts-f6.ndjson. Reads only local files: no network, no keys.
 *
 * Usage:
 *   GBRAIN_EVALS_BG1_WORLD_END=2026-11-22 bun docs/benchmarks/2026-12-01-cost-speed-frontier-rejudge/recount.ts [--units-dir <dir>] [--f6-units-dir <dir>] [--write]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  CS1_DRAWS, CS1_PROFILES, CS1_READERS, CS1_SEED, cs1Aggregate, cs1Draws, cs1Hosting,
  cs1IdleUsdPerMonth, cs1MonthlyLines, renderCs1Table, type Cs1PriceLadder, type Cs1Profile,
} from '../../../eval/runner/cost-speed.ts';
import { cs1CellSystem, cs1Load, loadCs1Verdicts, type Cs1Unit } from '../../../eval/runner/cs1-load.ts';
import { collectCs1Answers, type Cs1VerdictRow } from '../../../eval/runner/cs1-rejudge.ts';
import { matchAnswer, type MatchClass } from '../../../eval/runner/bg1/match.ts';
import { loadCorpus } from '../../../eval/runner/memory-qa/corpus.ts';
import type { UsageLine } from '../../../eval/runner/metering-proxy.ts';
import { readerFitTokenizer, readerMaxTokens } from '../../../eval/runner/q1/cell.ts';
import { CS1_PRICE_LADDERS, cs1FullContextFit, loadCS1Manifest } from '../../../eval/runner/q1/cells/cs1.ts';

const HERE = dirname(resolve(import.meta.filename));
const ROOT = resolve(HERE, '../../..');
const NOV24_ARCHIVE = join(ROOT, 'docs/benchmarks/2026-11-24-cost-speed/records.tar.gz');
const F6_ARCHIVE = join(HERE, 'records/f6-extract.tar.gz');
const ROWS_JSON = join(ROOT, 'docs/benchmarks/2026-11-24-cost-speed/rows.json');
const VERDICTS_NOV24_PATH = join(HERE, 'records/verdicts.ndjson');
const VERDICTS_F6_PATH = join(HERE, 'records/verdicts-f6.ndjson');
const F6_CELL_ID = 'cs1.gbrain-defaults.f6-extract';
const F6_SYSTEM = 'gbrain-defaults-f6';

const readerName = (id: string) => id.slice(id.indexOf(':') + 1);
const lines = <T>(p: string): T[] => existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as T) : [];

function quantileAt(sorted: readonly number[], p: number): number {
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function exactMcNemarP(b: number, c: number): number {
  const n = b + c;
  if (n === 0) return 1;
  const k = Math.min(b, c);
  let tail = 0;
  let comb = 1;
  for (let i = 0; i <= k; i++) {
    if (i > 0) comb = (comb * (n - i + 1)) / i;
    tail += comb;
  }
  return Math.min(1, (2 * tail) / 2 ** n);
}

function fmtUsd(x: number | null): string {
  if (x === null || !Number.isFinite(x)) return 'n/a';
  if (x >= 100) return `$${Math.round(x)}`;
  if (x >= 0.1) return `$${x.toFixed(2)}`;
  if (x >= 0.01) return `$${x.toFixed(3)}`;
  return `$${x.toFixed(4)}`;
}

function fmtCi(val: number | null, ci: [number, number] | null, fmt: (x: number) => string): string {
  if (val === null) return 'no correct answers';
  if (!ci) return `${fmt(val)} (interval not defined)`;
  return `${fmt(val)} (${fmt(ci[0])} to ${fmt(ci[1])})`;
}

function collectUnits(unitsRoot: string): Cs1Unit[] {
  const out: Cs1Unit[] = [];
  for (const u of readdirSync(unitsRoot, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort()) {
    for (const a of readdirSync(join(unitsRoot, u), { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort()) {
      const dir = join(unitsRoot, u, a);
      const usagePath = join(dir, 'usage.ndjson');
      if (existsSync(usagePath) && existsSync(join(dir, 'runs'))) {
        out.push({ dir, usage: lines<UsageLine>(usagePath) });
      }
    }
  }
  return out;
}

const argv = process.argv.slice(2);
const one = (f: string) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
const shouldWrite = argv.includes('--write');

const tempDirs: string[] = [];
const extractIfNeeded = (override: string | undefined, archive: string, prefix: string): string => {
  if (override) return override;
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  const r = spawnSync('tar', ['-xzf', archive, '-C', d], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`failed to extract ${archive}`);
  return d;
};

try {
  const nov24Root = extractIfNeeded(one('--units-dir'), NOV24_ARCHIVE, 'cs1-recount-nov24-');
  const f6Root = extractIfNeeded(one('--f6-units-dir'), F6_ARCHIVE, 'cs1-recount-f6-');

  const nov24Units = collectUnits(nov24Root);
  const f6Units = collectUnits(f6Root);
  const allUnits = [...nov24Units, ...f6Units];

  const manifest = loadCS1Manifest();
  const defs = [...manifest.cells, ...(manifest.smoke_cells ?? []), ...(manifest.addon_cells ?? [])];
  const cells = new Map(defs.map(c => [c.id, cs1CellSystem(c)]));
  const stacks: Record<string, string> = {};
  for (const c of defs) {
    if (c.runner !== 'shim') continue;
    const sysKey = cs1CellSystem(c);
    if (stacks[sysKey]) continue;
    const base = [join(ROOT, 'eval/systems', c.system), join(ROOT, 'docs/comparison-systems', c.system)].find(d => existsSync(join(d, 'docker-compose.yml')));
    if (!base) continue;
    const cfg = c.launch?.config;
    const file = cfg && existsSync(join(base, cfg, 'docker-compose.yml')) ? join(base, cfg, 'docker-compose.yml') : join(base, 'docker-compose.yml');
    const name = /^name:\s*(\S+)/m.exec(readFileSync(file, 'utf8'))?.[1];
    if (name) stacks[sysKey] = name;
  }

  const nov24Collected = collectCs1Answers(nov24Root);
  const f6Collected = collectCs1Answers(f6Root);
  const worlds = new Set([...nov24Collected.worlds, ...f6Collected.worlds]);
  const targets = [
    ...nov24Collected.targets,
    ...f6Collected.targets.map(t => ({ ...t, system: F6_SYSTEM })),
  ];

  const corpus = loadCorpus('bg1-dev', undefined, worlds);
  const questions = new Map(corpus.questions.map(q => [q.id, q]));

  const fullContextFit: Record<string, Record<Cs1Profile, { fits: boolean; prompt_tokens?: number }>> = {};
  const conv0 = corpus.conversations[0];
  const q0 = conv0 && corpus.questions.find(x => x.conversation === conv0.id);
  if (conv0 && q0) {
    for (const reader of manifest.readers) {
      fullContextFit[readerName(reader)] = Object.fromEntries((['heavy', 'light'] as const).map(p => {
        const f = cs1FullContextFit(conv0, q0, p, reader, { tokenizer: readerFitTokenizer(reader), outputTokens: readerMaxTokens(reader) });
        return [p, { fits: f.fits, prompt_tokens: f.prompt_tokens }];
      })) as Record<Cs1Profile, { fits: boolean; prompt_tokens?: number }>;
    }
  }

  const baseRowsMeta = JSON.parse(readFileSync(ROWS_JSON, 'utf8')) as Record<string, { build: string; date: string; not_run?: string }>;
  const rowsMeta: Record<string, { build: string; date: string; not_run?: string }> = {
    [F6_SYSTEM]: {
      build: 'gbrain v0.60.791.0 (13e70cb42), GBRAIN_F6=1 Arm P',
      date: '2026-12-01',
    },
    ...baseRowsMeta,
  };

  const verdictsNov24Map = loadCs1Verdicts(VERDICTS_NOV24_PATH);
  const verdictsF6Map = loadCs1Verdicts(VERDICTS_F6_PATH);
  const verdictsMap = new Map(verdictsNov24Map);
  for (const [id, entry] of verdictsF6Map) {
    if (verdictsMap.has(id)) throw new Error(`duplicate answer_id across Nov 24 and F6 verdicts: ${id}`);
    verdictsMap.set(id, entry);
  }
  const verdictRowsNov24 = lines<Cs1VerdictRow>(VERDICTS_NOV24_PATH);
  const verdictRowsF6 = lines<Cs1VerdictRow>(VERDICTS_F6_PATH).map(v => ({ ...v, system: F6_SYSTEM }));
  const allVerdictRows = [...verdictRowsNov24, ...verdictRowsF6];
  const verdictByAnswerId = new Map(allVerdictRows.map(v => [v.answer_id, v]));

  const systemOrder = [
    F6_SYSTEM,
    'gbrain-defaults',
    'ext-extract-first',
    'ext-memory-bank',
    'ext-verbatim-session',
    'baseline-hybrid',
    'baseline-file-agent',
    'baseline-none',
    'baseline-full-context',
  ];
  const order = (s: string) => {
    const idx = systemOrder.indexOf(s);
    return idx >= 0 ? idx : 999;
  };
  const notRun = Object.entries(rowsMeta).flatMap(([system, r]) => r.not_run ? [{ system, reason: r.not_run }] : []);

  const runLadder = (which: 'primary' | 'sensitivity') => {
    const ladder = CS1_PRICE_LADDERS[which];
    const loaded = cs1Load(allUnits, { cells, questions, ladder, stacks, fullContextFit, verdicts: verdictsMap });
    if (loaded.failed_triggers.length || loaded.missing_idle.length || loaded.unhosted.length || loaded.missing_verdicts.length) {
      throw new Error(`cs1Load(${which}) refused: ${JSON.stringify({ failed_triggers: loaded.failed_triggers, missing_idle: loaded.missing_idle, unhosted: loaded.unhosted, missing_verdicts: loaded.missing_verdicts.slice(0, 5) })}`);
    }
    const result = cs1Aggregate({
      ...loaded.input,
      systems: [...loaded.input.systems].sort((a, b) => order(a.system) - order(b.system)),
      not_run: notRun,
    });
    return { loaded, ladder, result };
  };

  const primary = runLadder('primary');
  const sensitivity = runLadder('sensitivity');
  const f6OnlyCheck = cs1Load(f6Units, { cells, questions, ladder: CS1_PRICE_LADDERS.primary, stacks, verdicts: verdictsF6Map });
  if (f6OnlyCheck.problems.length) {
    throw new Error(`F6-only cs1Load problems: ${JSON.stringify(f6OnlyCheck.problems)}`);
  }

  const keyMatchPrimary = (() => {
    const loaded = cs1Load(allUnits, { cells, questions, ladder: CS1_PRICE_LADDERS.primary, stacks, fullContextFit });
    return cs1Aggregate({
      ...loaded.input,
      systems: [...loaded.input.systems].sort((a, b) => order(a.system) - order(b.system)),
      not_run: notRun,
    });
  })();

  const sortedWorlds = [...worlds].sort();
  const draws = cs1Draws(sortedWorlds.length, CS1_SEED, CS1_DRAWS);
  const allIdx = sortedWorlds.map((_, i) => i);
  const readersList = [...CS1_READERS];
  const strataList = ['s1_updated', 's2_corrected', 's3_repeated_stale', 's4_conflicting', 's5_withdrawn', 's6_as_of', 's7_as_known', 's8_history'];

  const confusion: Record<string, Record<MatchClass, { total: number; judge_pass: number; judge_fail: number }>> = {};
  const bySysReaderWorld = new Map<string, Array<{ question_id: string; stratum: string; verdict: 0 | 1; match: MatchClass }>>();
  for (const t of targets) {
    const v = verdictByAnswerId.get(t.answer_id);
    if (!v) throw new Error(`missing verdict row for ${t.answer_id}`);
    const q = questions.get(t.question_id)!;
    const mc = matchAnswer(q, t.text);
    const rName = readerName(t.reader);
    const ck = `${t.system}|${rName}`;
    if (!confusion[ck]) {
      confusion[ck] = {
        correct: { total: 0, judge_pass: 0, judge_fail: 0 },
        stale: { total: 0, judge_pass: 0, judge_fail: 0 },
        decoy: { total: 0, judge_pass: 0, judge_fail: 0 },
        other: { total: 0, judge_pass: 0, judge_fail: 0 },
        unclear: { total: 0, judge_pass: 0, judge_fail: 0 },
      };
    }
    confusion[ck][mc].total++;
    if (v.verdict === 1) confusion[ck][mc].judge_pass++;
    else confusion[ck][mc].judge_fail++;
    const key = `${t.system}|${rName}|${t.world}`;
    const arr = bySysReaderWorld.get(key) ?? [];
    arr.push({ question_id: t.question_id, stratum: t.stratum, verdict: v.verdict, match: mc });
    bySysReaderWorld.set(key, arr);
  }

  const bootInterval = (fn: (idx: readonly number[]) => number | null): [number, number] | null => {
    const xs: number[] = [];
    for (const d of draws) {
      const val = fn(d);
      if (val === null || !Number.isFinite(val)) return null;
      xs.push(val);
    }
    xs.sort((a, b) => a - b);
    return [quantileAt(xs, 0.025), quantileAt(xs, 0.975)];
  };

  const monthlyBySys = new Map<string, Array<{ total_with: Record<string, number>; total_without: Record<string, number> }>>();
  for (const s of primary.loaded.input.systems) {
    const ws = sortedWorlds.map(w => s.worlds.find(x => x.world === w)!);
    const idle = cs1IdleUsdPerMonth(ws) ?? 0;
    const hosting = cs1Hosting(s.hosting, CS1_PRICE_LADDERS.primary, 'heavy').usd;
    monthlyBySys.set(s.system, ws.map(w => {
      const l = cs1MonthlyLines(w, 'heavy', { idle_usd: idle, hosting_usd: hosting });
      return {
        total_with: Object.fromEntries(readersList.map(r => [r, l.readers[r].total])),
        total_without: Object.fromEntries(readersList.map(r => [r, l.readers[r].total_without_hosting])),
      };
    }));
  }

  const accuracySummary: Record<string, any> = {};
  for (const sys of systemOrder) {
    accuracySummary[sys] = {};
    for (const r of readersList) {
      const perWorldAll = sortedWorlds.map(w => bySysReaderWorld.get(`${sys}|${r}|${w}`) ?? []);
      const perWorldNoS5 = perWorldAll.map(rows => rows.filter(x => x.stratum !== 's5_withdrawn'));
      const perWorldS5 = perWorldAll.map(rows => rows.filter(x => x.stratum === 's5_withdrawn'));

      const accFn = (pw: typeof perWorldAll) => (idx: readonly number[]) => {
        let c = 0, n = 0;
        for (const i of idx) { for (const x of pw[i]) { n++; c += x.verdict; } }
        return n ? c / n : null;
      };
      const allAcc = accFn(perWorldAll);
      const noS5Acc = accFn(perWorldNoS5);
      const s5Acc = accFn(perWorldS5);

      const kmCount = perWorldAll.flat().filter(x => x.match === 'correct').length;
      const kmUnclear = perWorldAll.flat().filter(x => x.match === 'unclear').length;
      const frCount = perWorldAll.flat().filter(x => x.verdict === 1).length;
      const noS5Count = perWorldNoS5.flat().filter(x => x.verdict === 1).length;
      const noS5Total = perWorldNoS5.flat().length;
      const s5Count = perWorldS5.flat().filter(x => x.verdict === 1).length;
      const s5Total = perWorldS5.flat().length;

      const byStratum = Object.fromEntries(strataList.map(st => {
        const rows = perWorldAll.flat().filter(x => x.stratum === st);
        const c = rows.reduce((a, x) => a + x.verdict, 0);
        return [st, { correct: c, total: rows.length, rate: rows.length ? c / rows.length : null }];
      }));

      const mRows = monthlyBySys.get(sys);
      const cpcFor = (mode: 'total_with' | 'total_without', accStat: (idx: readonly number[]) => number | null) => {
        if (!mRows) return null;
        const fn = (idx: readonly number[]) => {
          const avgTotal = idx.reduce((s, i) => s + mRows[i][mode][r], 0) / idx.length;
          const acc = accStat(idx);
          return acc && acc > 0 ? avgTotal / (CS1_PROFILES.heavy.questions * acc) : null;
        };
        return { usd: fn(allIdx), ci95: bootInterval(fn) };
      };

      const totalQuestions = perWorldAll.flat().length;
      if (totalQuestions !== 200) {
        throw new Error(`expected 200 judged questions for ${sys} / ${r}, got ${totalQuestions}`);
      }
      accuracySummary[sys][r] = {
        questions: totalQuestions,
        key_match_correct: kmCount,
        key_match_unclear: kmUnclear,
        frontier_correct: frCount,
        frontier_rate: allAcc(allIdx),
        frontier_ci95: bootInterval(allAcc),
        excl_withdrawn_correct: noS5Count,
        excl_withdrawn_total: noS5Total,
        excl_withdrawn_rate: noS5Acc(allIdx),
        excl_withdrawn_ci95: bootInterval(noS5Acc),
        withdrawn_correct: s5Count,
        withdrawn_total: s5Total,
        withdrawn_rate: s5Acc(allIdx),
        heavy_cpc_with_hosting: cpcFor('total_with', allAcc),
        heavy_cpc_without_hosting: cpcFor('total_without', allAcc),
        heavy_cpc_with_hosting_excl_withdrawn: cpcFor('total_with', noS5Acc),
        heavy_cpc_without_hosting_excl_withdrawn: cpcFor('total_without', noS5Acc),
        by_stratum: byStratum,
        confusion_vs_key_match: confusion[`${sys}|${r}`],
      };
    }
  }

  const comparePair = (
    refSys: string,
    otherSys: string,
    r: string,
    filterFn: (x: { question_id: string; stratum: string; verdict: 0 | 1 }) => boolean,
  ) => {
    const refWorlds = sortedWorlds.map(w => (bySysReaderWorld.get(`${refSys}|${r}|${w}`) ?? []).filter(filterFn));
    const otWorlds = sortedWorlds.map(w => (bySysReaderWorld.get(`${otherSys}|${r}|${w}`) ?? []).filter(filterFn));
    let refOnly = 0, otOnly = 0, both = 0, neither = 0;
    for (let wi = 0; wi < sortedWorlds.length; wi++) {
      if (refWorlds[wi].length !== otWorlds[wi].length) {
        throw new Error(`paired question count mismatch in ${sortedWorlds[wi]} for ${refSys} (${refWorlds[wi].length}) vs ${otherSys} (${otWorlds[wi].length}) on ${r}`);
      }
      const om = new Map(otWorlds[wi].map(x => [x.question_id, x.verdict]));
      for (const g of refWorlds[wi]) {
        const o = om.get(g.question_id);
        if (o === undefined) {
          throw new Error(`missing paired answer for ${g.question_id} in ${otherSys} on ${r}`);
        }
        if (g.verdict === 1 && o === 1) both++;
        else if (g.verdict === 1 && o === 0) refOnly++;
        else if (g.verdict === 0 && o === 1) otOnly++;
        else neither++;
      }
    }
    const diffFn = (idx: readonly number[]) => {
      let gc = 0, oc = 0, n = 0;
      for (const i of idx) {
        for (const x of refWorlds[i]) { gc += x.verdict; n++; }
        for (const x of otWorlds[i]) { oc += x.verdict; }
      }
      return n ? (gc - oc) / n : null;
    };
    return {
      diff_pp: Math.round((diffFn(allIdx) ?? 0) * 1000) / 10,
      ci95_pp: (bootInterval(diffFn) ?? [0, 0]).map(x => Math.round(x * 1000) / 10),
      ref_only: refOnly,
      other_only: otOnly,
      both_correct: both,
      neither_correct: neither,
      mcnemar_p: Number(exactMcNemarP(refOnly, otOnly).toPrecision(4)),
    };
  };

  const pairedVsGbrain: Record<string, any> = {};
  const pairedVsGbrainF6: Record<string, any> = {};
  for (const sys of systemOrder) {
    if (sys !== 'gbrain-defaults') {
      pairedVsGbrain[sys] = Object.fromEntries(readersList.map(r => [r, {
        all_200: comparePair('gbrain-defaults', sys, r, () => true),
        excl_withdrawn_180: comparePair('gbrain-defaults', sys, r, x => x.stratum !== 's5_withdrawn'),
      }]));
    }
    if (sys !== F6_SYSTEM) {
      pairedVsGbrainF6[sys] = Object.fromEntries(readersList.map(r => [r, {
        all_200: comparePair(F6_SYSTEM, sys, r, () => true),
        excl_withdrawn_180: comparePair(F6_SYSTEM, sys, r, x => x.stratum !== 's5_withdrawn'),
      }]));
    }
  }

  const pairedReaders: Record<string, any> = {};
  for (const sys of systemOrder) {
    const opusWorlds = sortedWorlds.map(w => bySysReaderWorld.get(`${sys}|claude-opus-5-5|${w}`) ?? []);
    const partWorlds = sortedWorlds.map(w => bySysReaderWorld.get(`${sys}|particle-1|${w}`) ?? []);
    let opusOnly = 0, partOnly = 0, both = 0, neither = 0;
    for (let wi = 0; wi < sortedWorlds.length; wi++) {
      if (opusWorlds[wi].length !== partWorlds[wi].length) {
        throw new Error(`reader paired question count mismatch in ${sortedWorlds[wi]} for ${sys}: opus=${opusWorlds[wi].length} particle=${partWorlds[wi].length}`);
      }
      const pm = new Map(partWorlds[wi].map(x => [x.question_id, x.verdict]));
      for (const o of opusWorlds[wi]) {
        const p = pm.get(o.question_id);
        if (p === undefined) {
          throw new Error(`missing particle-1 paired answer for ${o.question_id} in ${sys}`);
        }
        if (o.verdict === 1 && p === 1) both++;
        else if (o.verdict === 1 && p === 0) opusOnly++;
        else if (o.verdict === 0 && p === 1) partOnly++;
        else neither++;
      }
    }
    const diffFn = (idx: readonly number[]) => {
      let oc = 0, pc = 0, n = 0;
      for (const i of idx) {
        for (const x of opusWorlds[i]) { oc += x.verdict; n++; }
        for (const x of partWorlds[i]) { pc += x.verdict; }
      }
      return n ? (oc - pc) / n : null;
    };
    pairedReaders[sys] = {
      opus_minus_particle_pp: Math.round((diffFn(allIdx) ?? 0) * 1000) / 10,
      ci95_pp: (bootInterval(diffFn) ?? [0, 0]).map(x => Math.round(x * 1000) / 10),
      opus_only: opusOnly,
      particle_only: partOnly,
      both_correct: both,
      neither_correct: neither,
      mcnemar_p: Number(exactMcNemarP(opusOnly, partOnly).toPrecision(4)),
    };
  }

  // F6 bulk-extracted (177q) vs held-back post-bulk (23q) split + scaled extraction $/Mtok sensitivity
  const bulkWriteCounts = new Map<string, number>();
  const worldBulkTokens = new Map<string, number>();
  const worldTotalTokens = new Map<string, number>();
  const worldF6BgUsd = new Map<string, number>();
  let totalFactsInserted = 0;
  let totalBulkSessions = 0;
  let totalHeldSessions = 0;
  for (const u of f6Units) {
    const runDir = join(u.dir, 'runs', F6_CELL_ID);
    const nsToConv = new Map<string, string>();
    for (const e of lines<{
      event: string; conversation: string; realization_id: string; ns?: string;
      ingest?: { content_tokens?: number; finish?: { f6_build?: { totals?: { facts_inserted?: number } } } };
      write_probes?: Array<{ kind?: string }>;
    }>(join(runDir, 'realizations.ndjson'))) {
      if (e.event !== 'ingested') continue;
      if (e.ns) nsToConv.set(e.ns, e.conversation);
      const writes = lines<{ content_tokens?: number }>(join(runDir, 'r', e.realization_id, 'writes.ndjson'));
      const heldCount = (e.write_probes ?? []).filter(p => p.kind === 'held-back').length;
      bulkWriteCounts.set(e.conversation, writes.length);
      worldBulkTokens.set(e.conversation, writes.reduce((n, w) => n + (w.content_tokens ?? 0), 0));
      worldTotalTokens.set(e.conversation, e.ingest?.content_tokens ?? 0);
      totalFactsInserted += e.ingest?.finish?.f6_build?.totals?.facts_inserted ?? 0;
      totalBulkSessions += writes.length;
      totalHeldSessions += heldCount;
    }
    for (const l of u.usage) {
      const m = l.key.match(/^ingest:([^#]+)$/);
      if (!m || l.phase === 'commit' || l.phase === 'probe') continue;
      const conv = nsToConv.get(m[1]);
      if (!conv) continue;
      worldF6BgUsd.set(conv, (worldF6BgUsd.get(conv) ?? 0) + (l.actual_usd ?? 0));
    }
  }

  const heldSessionIds = new Map<string, Set<string>>();
  for (const conv of corpus.conversations) {
    const bc = bulkWriteCounts.get(conv.id);
    if (bc === undefined) throw new Error(`missing bulk write count for ${conv.id}`);
    const held = conv.sessions.slice(bc);
    if (held.length !== 21) throw new Error(`expected 21 held-back sessions for ${conv.id}, got ${held.length}`);
    heldSessionIds.set(conv.id, new Set(held.map(s => s.id)));
  }

  const answeredQuestionIds = [...new Set(verdictRowsF6.map(v => v.question_id))].sort();
  const heldQuestionIds = new Set(answeredQuestionIds.filter(qid => {
    const q = questions.get(qid)!;
    const hs = heldSessionIds.get(q.conversation)!;
    return (q.gold ?? []).some(sid => hs.has(sid));
  }));
  const bulkQuestionIds = new Set(answeredQuestionIds.filter(qid => !heldQuestionIds.has(qid)));

  const splitSystems = [F6_SYSTEM, 'gbrain-defaults', 'ext-extract-first', 'ext-memory-bank', 'baseline-file-agent'];
  const bulkVsHeldBySystem: Record<string, any> = {};
  for (const sys of splitSystems) {
    bulkVsHeldBySystem[sys] = {};
    for (const r of readersList) {
      const subsetStats = (set: ReadonlySet<string>) => {
        const pw = sortedWorlds.map(w => (bySysReaderWorld.get(`${sys}|${r}|${w}`) ?? []).filter(x => set.has(x.question_id)));
        const flat = pw.flat();
        const c = flat.reduce((a, x) => a + x.verdict, 0);
        const fn = (idx: readonly number[]) => {
          let cc = 0, nn = 0;
          for (const i of idx) for (const x of pw[i]) { nn++; cc += x.verdict; }
          return nn ? cc / nn : null;
        };
        return { correct: c, total: flat.length, rate: flat.length ? c / flat.length : null, ci95: bootInterval(fn) };
      };
      bulkVsHeldBySystem[sys][r] = {
        bulk_extracted: subsetStats(bulkQuestionIds),
        held_back_unextracted: subsetStats(heldQuestionIds),
      };
    }
  }

  const bulkVsHeldPaired: Record<string, any> = {};
  for (const other of ['gbrain-defaults', 'ext-extract-first', 'ext-memory-bank', 'baseline-file-agent']) {
    bulkVsHeldPaired[other] = Object.fromEntries(readersList.map(r => [r, {
      bulk_extracted: comparePair(F6_SYSTEM, other, r, x => bulkQuestionIds.has(x.question_id)),
      held_back_unextracted: comparePair(F6_SYSTEM, other, r, x => heldQuestionIds.has(x.question_id)),
    }]));
  }

  // Scaled extraction $/Mtok sensitivity (scaling bulk-only f6_build rate to 100% of monthly write tokens)
  const bulkTokensTotal = [...worldBulkTokens.values()].reduce((a, b) => a + b, 0);
  const allTokensTotal = [...worldTotalTokens.values()].reduce((a, b) => a + b, 0);
  const f6BgUsdTotal = [...worldF6BgUsd.values()].reduce((a, b) => a + b, 0);
  const bulkTokenShare = bulkTokensTotal / allTokensTotal;
  const f6RateOnBulkPerMtok = (f6BgUsdTotal / bulkTokensTotal) * 1e6;
  const f6RateOnAllPerMtok = (f6BgUsdTotal / allTokensTotal) * 1e6;

  const scaleF6ForLadder = (ladderName: 'primary' | 'sensitivity', ladder: Cs1PriceLadder) => {
    const f6Sys = primary.loaded.input.systems.find(s => s.system === F6_SYSTEM)!;
    const scaledSys = {
      ...f6Sys,
      worlds: f6Sys.worlds.map(w => {
        const bt = worldBulkTokens.get(w.world)!;
        const tt = worldTotalTokens.get(w.world)!;
        const f6Bg = worldF6BgUsd.get(w.world) ?? 0;
        const nonF6Bg = Math.max(0, w.usd.background - f6Bg);
        const scaledBg = nonF6Bg + f6Bg * (tt / bt);
        return { ...w, usd: { ...w.usd, background: scaledBg } };
      }),
    };
    const agg = cs1Aggregate({ systems: [scaledSys], ladder, readers: readersList });
    const row = agg.systems[0];
    return {
      ladder: ladderName,
      heavy: {
        write_background_usd: row.profiles.heavy.lines.write_background,
        system_usd: row.profiles.heavy.system.usd,
        system_without_hosting_usd: row.profiles.heavy.system_without_hosting.usd,
        opus_total_usd: row.profiles.heavy.readers['claude-opus-5-5'].total.usd,
        opus_cpc_with_hosting: row.profiles.heavy.readers['claude-opus-5-5'].cost_per_correct,
        opus_cpc_without_hosting: {
          usd: row.profiles.heavy.readers['claude-opus-5-5'].total_without_hosting.usd / (CS1_PROFILES.heavy.questions * (row.accuracy['claude-opus-5-5'].correct / row.accuracy['claude-opus-5-5'].questions)),
        },
        particle_total_usd: row.profiles.heavy.readers['particle-1'].total.usd,
        particle_cpc_with_hosting: row.profiles.heavy.readers['particle-1'].cost_per_correct,
        particle_cpc_without_hosting: {
          usd: row.profiles.heavy.readers['particle-1'].total_without_hosting.usd / (CS1_PROFILES.heavy.questions * (row.accuracy['particle-1'].correct / row.accuracy['particle-1'].questions)),
        },
      },
      light: {
        write_background_usd: row.profiles.light.lines.write_background,
        system_usd: row.profiles.light.system.usd,
        system_without_hosting_usd: row.profiles.light.system_without_hosting.usd,
        opus_total_usd: row.profiles.light.readers['claude-opus-5-5'].total.usd,
        opus_cpc_with_hosting: row.profiles.light.readers['claude-opus-5-5'].cost_per_correct,
        particle_total_usd: row.profiles.light.readers['particle-1'].total.usd,
        particle_cpc_with_hosting: row.profiles.light.readers['particle-1'].cost_per_correct,
      },
    };
  };

  const f6PrimaryRow = primary.result.systems.find(s => s.system === F6_SYSTEM)!;

  const outSummary = {
    schema: 'gbrain-evals/cs1-frontier-rejudge-summary/v2',
    judge: {
      model: 'gemini:gemini-4-neon',
      thinking_level: 'low',
      temperature: 0,
      instrument: 'bg1-dev',
      verdicts_nov24: verdictRowsNov24.length,
      verdicts_f6: verdictRowsF6.length,
      verdicts_total: allVerdictRows.length,
      all_stop: allVerdictRows.every(v => v.finish === 'STOP'),
    },
    sum_back: {
      combined_unattributed_usd: primary.loaded.checks.sum_back.unattributed_usd,
      combined_difference_usd: primary.loaded.checks.sum_back.difference_usd,
      f6_unattributed_usd: f6OnlyCheck.checks.sum_back.unattributed_usd,
      f6_difference_usd: f6OnlyCheck.checks.sum_back.difference_usd,
    },
    accuracy: accuracySummary,
    paired_vs_gbrain: pairedVsGbrain,
    paired_vs_gbrain_f6: pairedVsGbrainF6,
    paired_readers: pairedReaders,
    f6_bulk_vs_held_back: {
      bulk_questions: bulkQuestionIds.size,
      held_back_questions: heldQuestionIds.size,
      bulk_sessions: totalBulkSessions,
      held_back_sessions: totalHeldSessions,
      facts_inserted: totalFactsInserted,
      by_system: bulkVsHeldBySystem,
      paired_f6_minus_other: bulkVsHeldPaired,
    },
    f6_extraction_sensitivity: {
      bulk_content_tokens: bulkTokensTotal,
      all_content_tokens: allTokensTotal,
      bulk_token_share: bulkTokenShare,
      extraction_usd_per_mtok_on_bulk: f6RateOnBulkPerMtok,
      extraction_usd_per_mtok_on_all: f6RateOnAllPerMtok,
      scaled_100pct_extraction: {
        primary: scaleF6ForLadder('primary', CS1_PRICE_LADDERS.primary),
        sensitivity: scaleF6ForLadder('sensitivity', CS1_PRICE_LADDERS.sensitivity),
      },
      history_growth_diagnostic: f6PrimaryRow.growth,
    },
    key_match_heavy_cpc: Object.fromEntries(keyMatchPrimary.systems.map(s => [
      s.system,
      Object.fromEntries(readersList.map(r => [r, s.profiles.heavy.readers[r].cost_per_correct])),
    ])),
  };

  if (shouldWrite) {
    mkdirSync(HERE, { recursive: true });
    writeFileSync(join(HERE, 'load-primary.json'), JSON.stringify({ checks: primary.loaded.checks, problems: primary.loaded.problems, ladder: primary.ladder, result: primary.result }, null, 2) + '\n');
    writeFileSync(join(HERE, 'load-sensitivity.json'), JSON.stringify({ checks: sensitivity.loaded.checks, problems: sensitivity.loaded.problems, ladder: sensitivity.ladder, result: sensitivity.result }, null, 2) + '\n');
    writeFileSync(join(HERE, 'table-primary-heavy.md'), renderCs1Table(primary.result, rowsMeta, 'heavy'));
    writeFileSync(join(HERE, 'table-primary-light.md'), renderCs1Table(primary.result, rowsMeta, 'light'));
    writeFileSync(join(HERE, 'table-sensitivity-heavy.md'), renderCs1Table(sensitivity.result, rowsMeta, 'heavy'));
    writeFileSync(join(HERE, 'table-sensitivity-light.md'), renderCs1Table(sensitivity.result, rowsMeta, 'light'));
    writeFileSync(join(HERE, 'summary.json'), JSON.stringify(outSummary, null, 2) + '\n');
  }

  console.log('=== PRIMARY HEAVY (FRONTIER NEON + GBRAIN_F6=1) ===');
  console.log(renderCs1Table(primary.result, rowsMeta, 'heavy'));
  console.log('=== ACCURACY & COST PER CORRECT ===');
  for (const sys of systemOrder) {
    const o = accuracySummary[sys]['claude-opus-5-5'];
    const p = accuracySummary[sys]['particle-1'];
    console.log(
      `${sys.padEnd(23)} | Opus: Neon ${String(o.frontier_correct).padStart(3)}/200 (${(o.frontier_rate * 100).toFixed(1)}%) [no-s5: ${o.excl_withdrawn_correct}/180 (${(o.excl_withdrawn_rate * 100).toFixed(1)}%), s5: ${o.withdrawn_correct}/20] | cpc(with): ${o.heavy_cpc_with_hosting ? fmtCi(o.heavy_cpc_with_hosting.usd, o.heavy_cpc_with_hosting.ci95, fmtUsd) : 'n/a'} | cpc(no-host): ${o.heavy_cpc_without_hosting ? fmtCi(o.heavy_cpc_without_hosting.usd, o.heavy_cpc_without_hosting.ci95, fmtUsd) : 'n/a'}`,
    );
    console.log(
      `${''.padEnd(23)} | Part: Neon ${String(p.frontier_correct).padStart(3)}/200 (${(p.frontier_rate * 100).toFixed(1)}%) [no-s5: ${p.excl_withdrawn_correct}/180 (${(p.excl_withdrawn_rate * 100).toFixed(1)}%), s5: ${p.withdrawn_correct}/20] | cpc(with): ${p.heavy_cpc_with_hosting ? fmtCi(p.heavy_cpc_with_hosting.usd, p.heavy_cpc_with_hosting.ci95, fmtUsd) : 'n/a'} | cpc(no-host): ${p.heavy_cpc_without_hosting ? fmtCi(p.heavy_cpc_without_hosting.usd, p.heavy_cpc_without_hosting.ci95, fmtUsd) : 'n/a'}`,
    );
  }
  console.log('=== F6 BULK (177) vs HELD-BACK (23) ===');
  console.log(JSON.stringify(outSummary.f6_bulk_vs_held_back, null, 2));
  console.log('=== F6 EXTRACTION SENSITIVITY ===');
  console.log(JSON.stringify(outSummary.f6_extraction_sensitivity, null, 2));
  console.log('=== PAIRED VS GBRAIN-DEFAULTS-F6 ===');
  console.log(JSON.stringify(outSummary.paired_vs_gbrain_f6, null, 2));
  console.log('=== PAIRED READERS ===');
  console.log(JSON.stringify(outSummary.paired_readers, null, 2));
} finally {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
}
