/**
 * v0.36.1.0 (T7) — `gbrain calibration` CLI.
 *
 * Reads the latest calibration profile from the DB and prints it. Mirror of
 * the v0.29 `gbrain salience` / `gbrain anomalies` shape (pure data fn + JSON
 * formatter + human formatter + thin CLI dispatch).
 *
 * Sub-commands:
 *   gbrain calibration                              — print active profile for default holder
 *   gbrain calibration --holder <id>                — print for a specific holder
 *   gbrain calibration --json                       — machine output
 *   gbrain calibration --regenerate                 — run the calibration_profile phase now
 *   gbrain calibration --undo-wave <version>        — D18 undo command (Lane D adds the impl)
 *   gbrain calibration ab-report                    — D19 A/B harness report (Lane D adds the impl)
 *
 * MCP op: `get_calibration_profile` (scope: read) routes the same read path.
 * Source-scoping via sourceScopeOpts(ctx) on the MCP path keeps multi-source
 * brains source-isolated per the v0.34.1 discipline.
 */

import type { BrainEngine } from '../core/engine.ts';
import { runPhaseCalibrationProfile } from '../core/cycle/calibration-profile.ts';
import { sourceScopeOpts, type OperationContext } from '../core/operations.ts';
import { appliesRemoteReadPolicy } from '../core/search/private-visibility.ts';
import type { GBrainConfig } from '../core/config.ts';
import { GBrainError } from '../core/types.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { resolveOwnerHolders } from '../core/owner-holder.ts';

export interface CalibrationProfileRow {
  /** BIGSERIAL → string (postgres.js int8 wire shape; never Number() — int8
   *  exceeds 2^53). No consumer does arithmetic on it; it's audit/serialize only. */
  id: string;
  source_id: string;
  holder: string;
  wave_version: string;
  generated_at: string;
  published: boolean;
  total_resolved: number;
  brier: number | null;
  accuracy: number | null;
  partial_rate: number | null;
  grade_completion: number;
  pattern_statements: string[];
  active_bias_tags: string[];
  voice_gate_passed: boolean;
  voice_gate_attempts: number;
  model_id: string;
}

/** Source-scoped read of the latest profile row for a holder. */
export async function getLatestProfile(
  engine: BrainEngine,
  opts: { holder: string; holders?: string[]; sourceId?: string; sourceIds?: string[] },
): Promise<CalibrationProfileRow | null> {
  const useList = Boolean(opts.holders && opts.holders.length > 1);
  let sql = `SELECT id, source_id, holder, wave_version, generated_at, published,
            total_resolved, brier, accuracy, partial_rate, grade_completion,
            pattern_statements, active_bias_tags,
            voice_gate_passed, voice_gate_attempts, model_id
       FROM calibration_profiles
       WHERE ${useList ? 'holder = ANY($1::text[])' : 'holder = $1'}`;
  const params: unknown[] = [useList ? opts.holders : opts.holder];

  if (opts.sourceIds && opts.sourceIds.length > 0) {
    sql += ` AND source_id = ANY($2::text[])`;
    params.push(opts.sourceIds);
  } else if (opts.sourceId) {
    sql += ` AND source_id = $2`;
    params.push(opts.sourceId);
  }

  sql += ` ORDER BY generated_at DESC LIMIT 1`;

  const rows = await engine.executeRaw<CalibrationProfileRow>(sql, params);
  if (!rows[0]) return null;
  // `id` is BIGSERIAL → the pg driver returns it as a JS bigint, which crashes
  // JSON.stringify on the --json / MCP output paths once a row exists. Coerce to
  // string — matches the postgres.js int8 wire shape (and cli.ts's ENG-2
  // "bigint → string" contract); String() has no 2^53 ceiling, unlike Number().
  return { ...rows[0], id: String(rows[0].id) };
}

/** Human format the profile for terminal output. */
export function formatProfileText(profile: CalibrationProfileRow | null, holder: string): string {
  if (!profile) {
    return (
      `No calibration profile yet for holder "${holder}".\n` +
      `Build one by resolving 5+ takes then running:\n` +
      `  gbrain dream --phase calibration_profile\n` +
      `Or wait for the next autopilot cycle.`
    );
  }
  const lines: string[] = [];
  const generatedLocal = new Date(profile.generated_at).toLocaleString();
  lines.push(`Calibration profile — holder: ${profile.holder}, source: ${profile.source_id}`);
  lines.push(`Generated: ${generatedLocal}  ${profile.published ? '(published to mounts)' : ''}`);
  if (profile.grade_completion < 0.9) {
    lines.push(`Note: built on ${(profile.grade_completion * 100).toFixed(0)}% graded — partial completion this cycle.`);
  }
  if (!profile.voice_gate_passed) {
    lines.push(`Note: voice gate fell back to template (${profile.voice_gate_attempts} attempts).`);
  }
  lines.push('');
  lines.push(`Resolved: ${profile.total_resolved} takes`);
  if (profile.brier !== null) lines.push(`Brier:    ${profile.brier.toFixed(3)} (lower is better)`);
  if (profile.accuracy !== null) lines.push(`Accuracy: ${(profile.accuracy * 100).toFixed(1)}%`);
  if (profile.partial_rate !== null) lines.push(`Partial:  ${(profile.partial_rate * 100).toFixed(1)}%`);
  lines.push('');
  lines.push('Pattern statements:');
  for (const p of profile.pattern_statements) {
    lines.push(`  • ${p}`);
  }
  if (profile.active_bias_tags.length > 0) {
    lines.push('');
    lines.push(`Active bias tags: ${profile.active_bias_tags.join(', ')}`);
  }
  return lines.join('\n');
}

/** Build an OperationContext shape suitable for the cycle phase from a CLI engine. */
function ctxFromCli(engine: BrainEngine, config: GBrainConfig, sourceId: string): OperationContext {
  return {
    engine,
    config,
    logger: { info() {}, warn() {}, error() {} } as never,
    dryRun: false,
    remote: false,
    sourceId,
  };
}

export interface RunCalibrationArgs {
  holder?: string;
  json?: boolean;
  regenerate?: boolean;
  undoWave?: string;
  abReport?: boolean;
  source?: string;
}

function parseArgs(args: string[]): { sub?: string; opts: RunCalibrationArgs } {
  const opts: RunCalibrationArgs = {};
  let sub: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === 'ab-report') {
      opts.abReport = true;
      continue;
    }
    if (!a?.startsWith('--') && !sub) {
      sub = a;
      continue;
    }
    if (a === '--holder') opts.holder = args[++i];
    else if (a === '--json') opts.json = true;
    else if (a === '--regenerate') opts.regenerate = true;
    else if (a === '--undo-wave') opts.undoWave = args[++i];
    else if (a === '--source') opts.source = args[++i];
  }
  return { sub, opts };
}

/**
 * CLI entry point. The `config` param is forwarded so the calibration_profile
 * phase has access to the budget cap config key.
 */
export async function runCalibration(
  engine: BrainEngine,
  args: string[],
  config: GBrainConfig,
): Promise<void> {
  const { opts } = parseArgs(args);
  const resolvedOwner = await resolveOwnerHolders(engine, {
    override: opts.holder,
    configValue: await engine.getConfig('emotional_weight.user_holder'),
    remote: false,
  });
  const holder = resolvedOwner.canonical;
  // Resolve --source / GBRAIN_SOURCE / .gbrain-source so the (now reachable, #2035)
  // calibration command targets the right source in a multi-source brain instead
  // of always reading `default`. No signal → 'default' (prior behavior).
  const { resolveSourceId } = await import('../core/source-resolver.ts');
  const sourceId = await resolveSourceId(engine, opts.source ?? null);

  if (opts.undoWave) {
    // T17 / D18 CDX-3 — reverse the wave's mutations on canonical state.
    const { undoWave } = await import('../core/calibration/undo-wave.ts');
    const scrubGstack = args.includes('--scrub-gstack');
    const dryRun = args.includes('--dry-run');
    process.stderr.write(
      `[calibration] ${dryRun ? '[dry-run] ' : ''}reversing wave ${opts.undoWave}...\n`,
    );
    const result = await undoWave(engine, {
      waveVersion: opts.undoWave,
      dryRun,
      scrubGstack,
    });
    if (result.resolutions_kept) setCliExitVerdict(1);
    if (opts.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } else {
      const verb = dryRun ? 'would revert' : 'reverted';
      process.stdout.write(
        `${verb}:\n` +
          `  ${result.resolutions_reverted} take resolutions\n` +
          (result.resolutions_kept ? `  ${result.resolutions_kept} take resolution(s) not reverted\n` : '') +
          `  ${result.profiles_deleted} calibration profile(s)\n` +
          `  ${result.nudges_purged} nudge log row(s)\n` +
          `  ${result.grade_cache_unapplied} grade-cache rows marked unapplied\n`,
      );
      if (result.resolutions_kept) {
        process.stderr.write(result.warnings.slice(0, result.resolutions_kept).map(w => `[calibration] ${w}\n`).join(''));
      }
      if (result.gstack_scrub_attempted) {
        if (result.warnings.length > result.resolutions_kept) {
          process.stdout.write(`  gstack scrub: failed (${result.warnings.slice(result.resolutions_kept).join('; ')})\n`);
        } else {
          process.stdout.write(`  gstack scrub: ok\n`);
        }
      }
    }
    return;
  }

  if (opts.abReport) {
    // T18 / D19 — A/B harness report.
    const { buildAbReport, formatAbReport } = await import('../core/calibration/think-ab.ts');
    const daysArg = args[args.indexOf('--days') + 1];
    const days = daysArg ? Math.max(1, parseInt(daysArg, 10) || 30) : 30;
    const report = await buildAbReport(engine, { days });
    if (opts.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    } else {
      process.stdout.write(formatAbReport(report, days) + '\n');
    }
    return;
  }

  if (opts.regenerate) {
    process.stderr.write(`[calibration] regenerating profile for holder=${holder}...\n`);
    const ctx = ctxFromCli(engine, config, sourceId);
    const result = await runPhaseCalibrationProfile(ctx, { holder: opts.holder });
    if (result.status === 'fail') {
      process.stderr.write(`[calibration] regenerate failed: ${result.error?.message ?? 'unknown'}\n`);
      process.exit(1);
    }
    process.stderr.write(`[calibration] ${result.summary}\n`);
  }

  const profile = await getLatestProfile(engine, { holder, holders: resolvedOwner.holders, sourceId });

  if (opts.json) {
    process.stdout.write(JSON.stringify(profile, null, 2) + '\n');
    return;
  }

  process.stdout.write(formatProfileText(profile, holder) + '\n');
}

/**
 * Op-handler entry point for `get_calibration_profile` MCP op. Source-scoped
 * via sourceScopeOpts(ctx). scope: 'read' on the op definition; this handler
 * is the implementation.
 */
export async function getCalibrationProfileOp(
  ctx: OperationContext,
  params: { holder?: string | null },
): Promise<CalibrationProfileRow | null> {
  if (params.holder !== undefined && params.holder !== null && (typeof params.holder !== 'string' || params.holder.trim().length === 0)) {
    throw new GBrainError(
      'INVALID_HOLDER',
      'get_calibration_profile.holder must be a non-empty string',
      'pass holder="<slug>" or omit to default to the owner holder (config emotional_weight.user_holder, else "self")',
    );
  }
  const resolvedOwner = await resolveOwnerHolders(ctx.engine, {
    override: params.holder ?? undefined,
    configValue: await ctx.engine.getConfig('emotional_weight.user_holder'),
    remote: appliesRemoteReadPolicy(ctx.remote),
  });
  const scope = sourceScopeOpts(ctx);
  return getLatestProfile(ctx.engine, { holder: resolvedOwner.canonical, holders: resolvedOwner.holders, ...scope });
}

export const __testing = {
  parseArgs,
  formatProfileText,
};
