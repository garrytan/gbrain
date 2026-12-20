/**
 * v0.32.3 — `gbrain search` CLI surface.
 *
 * Three sub-subcommands, mirroring `gbrain models` (v0.31.12) for shape
 * consistency:
 *
 *   gbrain search modes [--json]
 *     Read-only routing dashboard. Prints the three mode bundles, the
 *     active mode, the source of every resolved knob (mode default vs
 *     config override vs per-call), and a one-liner per knob.
 *
 *   gbrain search modes --reset [--mode <mode>]   (--source <mode>: deprecated alias)
 *     Clears every search.* override key (per CDX-8). --source acts as
 *     a dry-run that lists what would change without writing.
 *
 *   gbrain search stats [--days N] [--json]
 *     Observability. Reads search_telemetry rollup over the window.
 *     Shows hit rate %, intent mix, mode mix, budget pressure, avg
 *     results, avg tokens delivered.
 *
 *   gbrain search tune [--apply] [--json]
 *     Recommendation engine. Reads stats + brain size + model tier and
 *     prints structured recommendations. --apply mutates config in order
 *     and reports each change as applied, unsupported, failed,
 *     outcome_unknown or not_attempted; a failed write stops the batch,
 *     the revert commands cover only the changes that landed, and the
 *     command exits non-zero.
 *
 * The report builders live in core (src/core/search/modes-report.ts,
 * tune-recommendations.ts, telemetry.ts) and are shared with the
 * search_modes / search_stats / search_tune MCP ops. This file owns arg
 * parsing, text rendering, the --reset lane, and the --apply lane
 * (config mutation stays CLI-only per [CDX-21]).
 */

import type { BrainEngine } from '../core/engine.ts';
import {
  SEARCH_MODES,
  SEARCH_MODE_KEY,
  isSearchMode,
} from '../core/search/mode.ts';
import {
  readSearchStats,
  readGraphSignalsStats,
  telemetryCoverage,
  TELEMETRY_COVERAGE_CAVEAT,
  SEARCH_STATS_METRIC_GLOSSARY,
  type GraphSignalsStatsSection,
  type RerankGateStats,
} from '../core/search/telemetry.ts';
import { SEARCH_OUTCOME_KINDS, type SearchOutcomeStats } from '../core/search/outcome-telemetry.ts';
import {
  buildModesReport,
  formatKnobValue,
  KNOB_DESCRIPTIONS,
  type SearchModesReport,
} from '../core/search/modes-report.ts';
import {
  buildTuneRecommendations,
  TUNE_MIN_CALLS,
  type TuneRecommendation,
} from '../core/search/tune-recommendations.ts';
import { ROUTERS, SEARCH_SUBCOMMANDS, subcommandHelpRequested } from '../cli/subcommands.ts';

function formatModesText(report: SearchModesReport): string {
  const lines: string[] = [];
  lines.push('Search mode (active): ' + report.active_mode + (report.active_mode_valid ? '' : '  (unset — using balanced fallback)'));
  lines.push(`Note: ${report.per_call_note}`);
  lines.push('');
  lines.push('Resolved knobs:');
  for (const [knob, attr] of Object.entries(report.resolved)) {
    // null is a legitimate value for some knobs (expansion_variant_budget =
    // legacy weighting, reranker_top_n_out = no truncate) — never '(undefined)'.
    const value = formatKnobValue(knob, attr.value);
    lines.push(`  ${knob.padEnd(28)} = ${value.padEnd(12)} [${attr.source_detail}]`);
  }
  // v0.48.2 — one runtime line answering "is my reranker actually running?"
  const rr = report.reranker_readiness;
  if (rr) {
    lines.push('');
    if (!rr.enabled) {
      lines.push(`Reranker: off (resolved) — ${rr.model}${rr.required_key ? ` would need ${rr.required_key}` : ''}`);
    } else if (rr.ready) {
      lines.push(`Reranker: ${rr.model} (enabled) — ${rr.required_key ? `${rr.required_key} present` : 'no key required'}`);
    } else {
      lines.push(`Reranker: ${rr.model} (enabled but NOT running) — ${rr.fix ?? 'see gbrain doctor'}`);
    }
  }
  if (report.synopsis_coverage) {
    lines.push('');
    lines.push(report.synopsis_coverage.line);
  }
  lines.push('');
  lines.push('Mode bundles (frozen — set via `gbrain config set search.mode <mode>`):');
  for (const mode of SEARCH_MODES) {
    const b = report.bundles[mode];
    const active = mode === report.active_mode ? '  ← active' : '';
    lines.push(`  ${mode.padEnd(13)}${active}`);
    lines.push(`    cache=${b.cache_enabled} intentWeighting=${b.intentWeighting} keywordOrFallback=${b.keywordOrFallback}`);
    lines.push(`    tokenBudget=${b.tokenBudget ?? 'none'} searchLimit=${b.searchLimit} expansion=${b.expansion}`);
    lines.push(`    reranker=${b.reranker_enabled ? b.reranker_model : 'off'} topNIn=${b.reranker_top_n_in} autocut=${b.autocut}`);
  }
  lines.push('');
  lines.push('Knob descriptions:');
  for (const [k, desc] of Object.entries(KNOB_DESCRIPTIONS)) {
    lines.push(`  ${k.padEnd(28)} ${desc}`);
  }
  return lines.join('\n');
}

/**
 * W4.13: the dry-run mode of `search modes --reset --mode <mode>`. `--source`
 * is the deprecated spelling (it means a brain source everywhere else) and
 * prints a notice. A flag without a value, or `--mode` and `--source` naming
 * different modes, refuses with exit 2 before anything is read or deleted.
 */
async function modesDryRunMode(args: string[]): Promise<{ mode: string | null } | { refused: true }> {
  const read = (flag: string): string | null | undefined => {
    const at = args.indexOf(flag);
    if (at === -1) return null;
    const value = args[at + 1];
    return value === undefined || value.startsWith('--') ? undefined : value;
  };
  const refuse = async (message: string, why: string): Promise<{ refused: true }> => {
    const { usageError, writeCliError } = await import('../cli/cli-error.ts');
    const { setCliExitVerdict } = await import('../core/cli-force-exit.ts');
    setCliExitVerdict(writeCliError(usageError(message,
      `Preview with gbrain search modes --reset --mode <${SEARCH_MODES.join('|')}>, or clear the overrides with gbrain search modes --reset.`,
      { why, fix: { argv: ['gbrain', 'search', 'modes'], consent: [], actor: 'agent', requires_exclusive: false,
        why: 'Shows every search.* override and its value; changes nothing.' } }), 'search', { json: args.includes('--json') }));
    return { refused: true };
  };
  const mode = read('--mode');
  const source = read('--source');
  if (mode === undefined || source === undefined) {
    return refuse(`${mode === undefined ? '--mode' : '--source'} needs a search mode value; nothing was changed.`,
      'Without its value the command would reset every override instead of previewing.');
  }
  if (mode !== null && source !== null && mode !== source) {
    return refuse(`--mode ${mode} and --source ${source} name different modes; nothing was changed.`, 'Only one preview mode can run.');
  }
  if (source !== null) process.stderr.write('[search modes] --source <mode> is deprecated here (--source names a brain source everywhere else); use --mode <mode>.\n');
  return { mode: mode ?? source };
}

async function runModesSubcommand(engine: BrainEngine, args: string[]): Promise<void> {
  const json = args.includes('--json');
  const reset = args.includes('--reset');
  const parsed = await modesDryRunMode(args);
  if ('refused' in parsed) return;
  const dryRunSource = parsed.mode;

  // --reset path: clear every search.* OVERRIDE key (not search.mode itself).
  // --mode <mode> (alias --source) is a dry-run that prints what would change.
  if (reset || dryRunSource) {
    const dryRun = Boolean(dryRunSource);
    if (dryRunSource && !isSearchMode(dryRunSource)) {
      console.error(`Invalid --mode value: ${dryRunSource}. Expected one of: ${SEARCH_MODES.join(', ')}`);
      process.exit(1);
    }
    const { CHUNK_FTS_NON_MODE_CONFIG_KEYS } = await import('../core/search/chunk-fts-config.ts');
    const overrides = await engine.listConfigKeys('search.');
    const toRemove = overrides.filter((k) => k !== SEARCH_MODE_KEY && k !== 'search.mode_upgrade_notice_shown' && k !== 'search.mode_source' && !CHUNK_FTS_NON_MODE_CONFIG_KEYS.has(k));
    if (toRemove.length === 0) {
      console.log('No search.* overrides set. Mode bundle is the only voice.');
      return;
    }
    if (dryRun) {
      console.log(`--mode ${dryRunSource} (dry run). Would unset ${toRemove.length} key(s):`);
      for (const k of toRemove) console.log(`  - ${k}`);
      console.log(`No changes written. Re-run with --reset to apply.`);
      return;
    }
    let deleted = 0;
    for (const k of toRemove) {
      const n = await engine.unsetConfig(k);
      deleted += n;
    }
    console.log(`Reset complete. Unset ${deleted} key(s):`);
    for (const k of toRemove) console.log(`  - ${k}`);
    console.log(`Mode bundle is now the only voice. Verify with: gbrain search modes`);
    return;
  }

  // Default: read-only dashboard.
  const report = await buildModesReport(engine);
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatModesText(report));
  }
}

async function runStatsSubcommand(engine: BrainEngine, args: string[]): Promise<void> {
  const json = args.includes('--json');
  const daysIdx = args.indexOf('--days');
  const days = daysIdx !== -1 ? parseInt(args[daysIdx + 1], 10) : 7;

  const stats = await readSearchStats(engine, { days: Number.isFinite(days) ? days : 7 });

  // v0.40.4 — graph_signals section (readGraphSignalsStats now lives in
  // core/search/telemetry.ts, shared with the search_stats op).
  const gsSection = await readGraphSignalsStats(engine, Number.isFinite(days) ? days : 7);

  if (json) {
    console.log(JSON.stringify({
      schema_version: 2,
      ...stats,
      coverage: telemetryCoverage(),
      graph_signals: gsSection,
      _meta: { metric_glossary: { ...SEARCH_STATS_METRIC_GLOSSARY } },
    }, null, 2));
    return;
  }

  console.log(`Search stats over the last ${stats.window_days} days:`);
  console.log(`  Coverage note: ${TELEMETRY_COVERAGE_CAVEAT}`);
  console.log('');
  console.log(`  Total searches:        ${stats.total_calls}`);
  if (stats.total_calls === 0) {
    console.log('');
    console.log('No telemetry recorded in this window. This can mean no search activity, or');
    console.log('it can reflect the coverage gap above — CLI calls flush on clean exit, but');
    console.log('hard kills and over-bound drains still drop their buffer. `gbrain serve` /');
    console.log('an MCP session records most reliably (telemetry stays best-effort either way).');
    // Still print the graph-signals section since failures are tracked
    // independently of the search_telemetry table.
    if (stats.outcomes.total_requests > 0) {
      console.log('');
      printOutcomesSection(stats.outcomes);
    }
    if (gsSection.enabled || gsSection.failures_count > 0) {
      console.log('');
      printGraphSignalsSection(gsSection);
    }
    return;
  }
  const hitRatePct = (stats.cache_hit_rate * 100).toFixed(1);
  console.log(`  Cache hit rate:        ${hitRatePct}%  (${stats.cache_hits} hit / ${stats.cache_misses} miss)`);
  console.log(`                         (fraction of searches that reused a recent answer)`);
  console.log(`  Avg results returned:  ${stats.avg_results.toFixed(1)}`);
  console.log(`  Avg tokens delivered:  ${stats.avg_tokens.toFixed(0)}  (char/4 heuristic)`);
  console.log(`  Budget drops total:    ${stats.total_budget_dropped}`);
  // T7 — rank-1 match-quality drift signal. Watch for avg drifting DOWN.
  if (stats.avg_rank1_score !== null && stats.rank1_count > 0) {
    const d = stats.rank1_distribution;
    console.log(`  Avg rank-1 score:      ${stats.avg_rank1_score.toFixed(3)}  (${stats.rank1_count} samples; <0.6:${d.lt_solid} 0.6-0.85:${d.solid} >=0.85:${d.high})`);
    console.log(`                         (top-result match quality; a downward drift = retrieval regressing)`);
  }
  console.log('');
  console.log('  Mode distribution:');
  for (const [m, c] of Object.entries(stats.mode_distribution).sort((a, b) => b[1] - a[1])) {
    const pct = ((c / stats.total_calls) * 100).toFixed(1);
    console.log(`    ${m.padEnd(14)} ${c} (${pct}%)`);
  }
  console.log('');
  console.log('  Intent distribution:');
  for (const [i, c] of Object.entries(stats.intent_distribution).sort((a, b) => b[1] - a[1])) {
    const pct = ((c / stats.total_calls) * 100).toFixed(1);
    console.log(`    ${i.padEnd(14)} ${c} (${pct}%)`);
  }
  if (stats.oldest_seen || stats.newest_seen) {
    console.log('');
    console.log(`  Window: ${stats.oldest_seen ?? '?'} → ${stats.newest_seen ?? '?'}`);
  }
  if (stats.outcomes.total_requests > 0) {
    console.log('');
    printOutcomesSection(stats.outcomes);
  }
  if (stats.rerank_gate.graded > 0 || Object.keys(stats.rerank_gate.ineligible).length > 0) {
    console.log('');
    printRerankGateSection(stats.rerank_gate);
  }
  console.log('');
  printGraphSignalsSection(gsSection);
}

function printOutcomesSection(o: SearchOutcomeStats): void {
  console.log('  Search outcomes:');
  console.log(`    requests:       ${o.total_requests}${o.avg_latency_ms !== null ? ` (avg ${o.avg_latency_ms} ms)` : ''}`);
  for (const kind of SEARCH_OUTCOME_KINDS) {
    const count = o.by_outcome[kind];
    if (count === 0) continue;
    const pct = ((count / o.total_requests) * 100).toFixed(1);
    console.log(`      ${kind.padEnd(18)} ${count} (${pct}%)`);
  }
  if (o.speculative_index_walk_timeouts > 0 || o.speculative_scope_scan_timeouts > 0) {
    console.log(`    speculative 2s timeouts: index_walk=${o.speculative_index_walk_timeouts}, scope_scan=${o.speculative_scope_scan_timeouts}`);
  }
  const hardErrs = Object.entries(o.hard_errors_by_code).sort((a, b) => b[1] - a[1]);
  if (hardErrs.length > 0) {
    console.log(`    hard errors:    ${hardErrs.map(([c, n]) => `${c}=${n}`).join(', ')}`);
  }
  const kwOutcomes = Object.entries(o.keyword_outcomes).flatMap(([path, outcomes]) =>
    Object.entries(outcomes ?? {}).map(([st, n]) => `${path}:${st}=${n}`),
  );
  if (kwOutcomes.length > 0) {
    console.log(`    keyword paths:  ${kwOutcomes.join(', ')}`);
  }
  if (o.outcome_causes.length > 0) {
    const topCauses = o.outcome_causes.slice(0, 5).map(
      c => `${c.outcome}/${c.contributor}/${c.kw_path}/${c.vector_fb}/${c.error_class}=${c.count}`,
    );
    console.log(`    outcome causes: ${topCauses.join(', ')}`);
  }
}

function printRerankGateSection(g: RerankGateStats): void {
  console.log('  Rerank gate:');
  console.log(`    graded:         ${g.graded} of ${g.eligible} eligible`);
  console.log(`    would skip:     ${g.would_skip} (${(g.would_skip_rate * 100).toFixed(1)}%)`);
  console.log(`    reranker calls: ${g.provider_calls}`);
  for (const [reason, count] of Object.entries(g.by_reason).sort((a, b) => b[1] - a[1])) {
    console.log(`      ${reason.padEnd(20)} ${count}`);
  }
  for (const [why, count] of Object.entries(g.ineligible).sort((a, b) => b[1] - a[1])) {
    console.log(`    not graded (${why}): ${count}`);
  }
}

function printGraphSignalsSection(gs: GraphSignalsStatsSection): void {
  console.log('  Graph signals:');
  const sourceLabel = gs.source === 'config' ? 'config override' : 'mode default';
  console.log(`    enabled:    ${gs.enabled} (${sourceLabel})`);
  if (gs.failures_count === 0) {
    console.log('    failures:   0 (fail-open events in window)');
  } else {
    console.log(`    failures:   ${gs.failures_count} fail-open event(s)`);
    const top = Object.entries(gs.failures_by_reason)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3);
    for (const [reason, count] of top) {
      console.log(`      ${reason.padEnd(20)} ${count}`);
    }
  }
  if (!gs.enabled && gs.failures_count > 0) {
    console.log(`    note:       failures observed but graph_signals currently off — historical events`);
  }
}

async function runTuneSubcommand(engine: BrainEngine, args: string[]): Promise<void> {
  const json = args.includes('--json');
  const apply = args.includes('--apply');

  const report = await buildTuneRecommendations(engine);
  const recs = report.recommendations;

  // Recommendation gate: low call volume → no data yet.
  if (report.status === 'insufficient_data') {
    if (json) {
      console.log(JSON.stringify({
        schema_version: 2,
        status: 'insufficient_data',
        total_calls: report.total_calls,
        coverage: report.coverage,
        recommendations: [],
        message: 'Not enough search activity in the last 7 days to tune. Run `gbrain search stats` after some real usage.',
      }, null, 2));
      return;
    }
    console.log('Not enough search activity in the last 7 days to tune.');
    console.log(`Total searches: ${report.total_calls} (need >= ${TUNE_MIN_CALLS} for confident recommendations).`);
    console.log(`(${TELEMETRY_COVERAGE_CAVEAT} Low counts can reflect this gap, not just low usage.)`);
    console.log('Use `gbrain serve` or an MCP session for a while, then re-run `gbrain search tune`.');
    return;
  }

  if (json) {
    const outcomes = apply ? await applyRecommendations(engine, recs) : [];
    const landed = outcomes.filter(o => o.status === 'applied').map(o => o.rec);
    const failure = outcomes.find(o => o.error !== undefined && o.status !== 'applied');
    console.log(JSON.stringify({
      schema_version: 2,
      status: report.status,
      total_calls: report.total_calls,
      cache_hit_rate: report.cache_hit_rate,
      active_mode: report.active_mode,
      coverage: report.coverage,
      recommendations: recs,
      applied: landed.map(r => r.apply_command),
      ...(apply ? {
        not_applied: outcomes.filter(o => o.status !== 'applied').map(o => o.rec.apply_command),
        results: outcomes.map(o => ({
          command: o.rec.apply_command,
          status: o.status,
          ...(o.status === 'applied' ? { revert_command: buildRevertCommand(o.rec) } : {}),
          ...(o.error !== undefined && o.status !== 'applied' ? { message: errorMessage(o.error) } : {}),
        })),
        revert_commands: landed.map(buildRevertCommand),
        ...(failure ? { apply_error: { command: failure.rec.apply_command, message: errorMessage(failure.error) } } : {}),
      } : {}),
      _meta: {
        metric_glossary: {
          cache_hit_rate: 'cache_hits / (cache_hits + cache_misses)',
          total_calls: 'total searches recorded in the last 7 days',
        },
      },
    }, null, 2));
    if (failure) throw failure.error;
    return;
  }

  console.log(`Search tune (last 7 days, active mode: ${report.active_mode}):`);
  console.log(`(${TELEMETRY_COVERAGE_CAVEAT})`);
  console.log('');

  if (recs.length === 0) {
    console.log('  No recommendations. Your search config looks well-tuned.');
    return;
  }

  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    console.log(`  ${i + 1}. ${r.knob}: ${String(r.current)} → ${String(r.suggested)}`);
    console.log(`     ${r.reason}`);
    console.log(`     Apply: ${r.apply_command}`);
    console.log('');
  }

  if (apply) {
    console.log('Applying recommendations:');
    const outcomes = await applyRecommendations(engine, recs);
    for (const o of outcomes) {
      if (o.status === 'applied') console.log(`  ✓ ${o.rec.apply_command}`);
      else if (o.status === 'failed') console.log(`  ✗ ${o.rec.apply_command}  (failed, not written: ${errorMessage(o.error)})`);
      else if (o.status === 'outcome_unknown') console.log(`  ? ${o.rec.apply_command}  (outcome unknown: the write failed and re-reading the key failed too; check it with gbrain config get)`);
      else if (o.status === 'unsupported') console.log(`  ✗ ${o.rec.apply_command}  (not applied: unrecognized command shape)`);
      else console.log(`  - ${o.rec.apply_command}  (not attempted: an earlier change failed)`);
    }
    const reverts = outcomes.filter(o => o.status === 'applied').map(o => buildRevertCommand(o.rec));
    if (reverts.length > 0) {
      console.log('');
      console.log('To revert these changes:');
      for (const cmd of reverts) console.log(`  ${cmd}`);
    }
    const failure = outcomes.find(o => o.error !== undefined && o.status !== 'applied');
    if (failure) throw failure.error;
  } else {
    console.log('Run `gbrain search tune --apply` to apply these changes automatically.');
  }
}

interface ApplyOutcome {
  rec: TuneRecommendation;
  status: 'applied' | 'unsupported' | 'failed' | 'outcome_unknown' | 'not_attempted';
  error?: unknown;
}

/**
 * Applies in order and stops at the first write that did not land. A thrown
 * write is reconciled by re-reading its key: the target value means it
 * committed (applied), the old state means failed, and an unreadable key is
 * outcome_unknown. Landed writes stay in place (no rollback).
 */
async function applyRecommendations(engine: BrainEngine, recs: TuneRecommendation[]): Promise<ApplyOutcome[]> {
  const outcomes: ApplyOutcome[] = [];
  let stopped = false;
  for (const rec of recs) {
    if (stopped) {
      outcomes.push({ rec, status: 'not_attempted' });
      continue;
    }
    try {
      const wrote = await maybeApplyRecommendation(engine, rec);
      outcomes.push({ rec, status: wrote ? 'applied' : 'unsupported' });
    } catch (error) {
      const parts = rec.apply_command.split(/\s+/);
      const target = parts[2] === 'set' ? parts[4] : null;
      let status: ApplyOutcome['status'];
      try {
        status = (await engine.getConfig(parts[3])) === target ? 'applied' : 'failed';
      } catch {
        status = 'outcome_unknown';
      }
      outcomes.push({ rec, status, error });
      if (status !== 'applied') stopped = true;
    }
  }
  return outcomes;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Returns true when a config write ran; false for an unrecognized command shape. */
async function maybeApplyRecommendation(engine: BrainEngine, r: TuneRecommendation): Promise<boolean> {
  // The apply command is the canonical paste-ready string; here we
  // re-parse it to call setConfig / unsetConfig directly so the call
  // happens in-process.
  const parts = r.apply_command.split(/\s+/);
  if (parts[0] !== 'gbrain' || parts[1] !== 'config') return false;
  if (parts[2] === 'set' && parts.length === 5) {
    await engine.setConfig(parts[3], parts[4]);
    return true;
  }
  if (parts[2] === 'unset' && parts.length === 4) {
    await engine.unsetConfig(parts[3]);
    return true;
  }
  return false;
}

function buildRevertCommand(r: TuneRecommendation): string {
  const parts = r.apply_command.split(/\s+/);
  if (parts[2] === 'set') {
    return `gbrain config set ${parts[3]} ${String(r.current)}`;
  } else if (parts[2] === 'unset') {
    return `gbrain config set ${parts[3]} ${String(r.current)}`;
  }
  return r.apply_command;
}

const USAGE = `Usage: gbrain search <modes|stats|tune|diagnose> [flags]
       gbrain search "<query>"     (free-text search; see gbrain search --help)

Subcommands:
  modes [--json]              Show active mode, bundles, and per-knob source.
  modes --reset               Clear all search.* overrides (mode bundle wins).
  modes --reset --mode <mode> Dry-run: list what --reset would change
                              (--source <mode> is a deprecated alias).
  stats [--days N] [--json]   Cache hit rate, intent mix, budget pressure.
  tune [--apply] [--json]     Print recommendations; --apply mutates config in order,
                              stops at the first failed write, reports each change
                              (applied / failed / outcome_unknown / not_attempted)
                              and lists reverts only for changes that landed.
  diagnose "<query>" --target <slug> [--json] [--source <id>]
                              Trace where a target page surfaces across retrieval layers.

Examples:
  gbrain search modes
  gbrain search modes --reset
  gbrain search stats --days 30 --json
  gbrain search tune
  gbrain search tune --apply
`;

export { SEARCH_SUBCOMMANDS as SUBCOMMANDS } from '../cli/subcommands.ts';

export function printUsage(): void {
  console.log(USAGE);
}

export async function runSearch(engine: BrainEngine, args: string[]): Promise<void> {
  const sub = args[0] as Exclude<(typeof SEARCH_SUBCOMMANDS)[number], 'diagnose'> | undefined;
  const rest = args.slice(1);

  if (!sub || subcommandHelpRequested(args, ROUTERS.search)) {
    printUsage();
    return;
  }

  switch (sub) {
    case 'modes':
      await runModesSubcommand(engine, rest);
      return;
    case 'stats':
      await runStatsSubcommand(engine, rest);
      return;
    case 'tune':
      await runTuneSubcommand(engine, rest);
      return;
    default:
      console.error(`Unknown subcommand: ${sub}`);
      console.error(USAGE);
      process.exit(1);
  }
}

export const _exports_for_test = {
  buildModesReport,
  formatModesText,
  maybeApplyRecommendation,
  buildRevertCommand,
};
