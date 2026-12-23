// src/commands/onboard.ts
// sourcescope:file-brain-wide — the --history surface reads
// migration_impact_log brain-wide. Per A26 lint opt-out.
//
// v0.41.18.0 (A1, T13). CLI shell for `gbrain onboard`. Thin wrapper over:
//   - T2 library: computeRemediationPlan + runRemediation
//   - T4 onboard checks: runAllOnboardChecks (extra remediations)
//   - T12 render: buildOnboardReport + renderHuman
//
// Three modes, plus --propose (src/commands/onboard-propose.ts: bring mail, calendar and agent sessions in, then rank jobs):
//   --check    (default): print plan, no submission
//   --auto:               run the plan's job steps (asks, or needs --yes or --max-usd,
//                         unless embedding is the only paid work and it stays at or
//                         below sync.cost_gate_min_usd); a
//                         manual-only step (unify-types, takes bootstrap) is
//                         never submitted and is reported with the user's
//                         own command instead
//   --history:            show recent migration_impact_log entries
//
// `--json` switches to the stable JSON envelope. No CLI mode → human render.

import type { BrainEngine } from '../core/engine.ts';
import type { CliDispatchContext } from '../cli/command-table.ts';
import { approvedRunCapUsd, computeRemediationPlan, runRemediation } from '../core/remediation/index.ts';
import { runAllOnboardChecks } from '../core/onboard/checks.ts';
import { buildOnboardReport, renderHuman } from '../core/onboard/render.ts';
import { derivedCapUsd, isConsentRefusal, parseConsentFlags, requireConsent } from '../core/consent.ts';
import { askAboveFor, askAboveReason, STOP_ASKING_HINT } from '../core/ask-above.ts';
import { formatUsdAmount } from '../core/budget/format-usd.ts';
import { isManualOnlyStep } from '../core/remediation/manual-only.ts';
import type { RemediationPlan } from '../core/remediation/types.ts';
import { embedOnlyEstimateUsd } from './doctor/remediate-consent.ts';
import { CapFlagError, mergeCapFlag, parseCapFlag, type CapFlag } from '../core/budget/cap-flag.ts';

function parseInt10(args: string[], flag: string): number | null {
  const i = args.indexOf(flag);
  if (i === -1 || i === args.length - 1) return null;
  const v = parseInt(args[i + 1] ?? '', 10);
  return isNaN(v) ? null : v;
}

export async function runOnboard(engine: BrainEngine, args: string[], dispatch: Pick<CliDispatchContext, 'makeContext'> = {}): Promise<void> {
  if (args.includes('--propose')) {
    const { runOnboardPropose } = await import('./onboard-propose.ts');
    await runOnboardPropose(engine, args, dispatch);
    return;
  }
  const check = args.includes('--check') || (!args.includes('--auto') && !args.includes('--history'));
  const auto = args.includes('--auto');
  const history = args.includes('--history');
  const jsonOutput = args.includes('--json');
  // v0.42 (T16): --explain extends --check with per-cluster narrative
  // for the pack_upgrade_available recommendation (D5 trust UX delta).
  // No-op without a pack_upgrade_available finding.
  const explain = args.includes('--explain');
  const targetScore = parseInt10(args, '--target-score') ?? 90;
  // v0.42.42.0 (#2139): `--max-usd off`/`unlimited`/`none` → run uncapped. maxUsd
  // stays undefined, which runRemediation already treats as no ceiling (skips the
  // est-cost refusal + BudgetTracker runs uncapped); `maxUsdOff` lifts the
  // missing-cap refusal below. Spend is still ledgered.
  // D19 shared parser: a malformed, 0 or conflicting --max-usd is refused
  // before any plan or paid call instead of silently dropping the cap.
  let cap: CapFlag | undefined;
  try {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--max-usd') cap = mergeCapFlag(cap, parseCapFlag('--max-usd', args[i + 1]));
    }
  } catch (e) {
    if (!(e instanceof CapFlagError)) throw e;
    process.stderr.write(`gbrain onboard: ${e.message}\n`);
    process.exit(2);
  }
  const maxUsdOff = cap?.usd === null;
  let maxUsd = cap?.usd ?? undefined;

  // --history shows the impact log directly; no plan computation.
  if (history) {
    const rows = await engine.executeRaw<{
      remediation_id: string;
      metric_name: string;
      metric_before: number | null;
      metric_after: number | null;
      applied_at: string;
    }>(
      `SELECT remediation_id, metric_name, metric_before, metric_after, applied_at
         FROM migration_impact_log
        ORDER BY applied_at DESC
        LIMIT 50`,
    );
    const historyEntries = rows.map((r) => ({
      remediation_id: r.remediation_id,
      metric_name: r.metric_name,
      metric_before: r.metric_before === null ? null : Number(r.metric_before),
      metric_after: r.metric_after === null ? null : Number(r.metric_after),
      delta: (r.metric_before === null || r.metric_after === null)
        ? null
        : Number(r.metric_after) - Number(r.metric_before),
      applied_at: new Date(r.applied_at).toISOString(),
    }));
    if (jsonOutput) {
      process.stdout.write(JSON.stringify({
        schema_version: 1,
        history: historyEntries,
      }, null, 2) + '\n');
      return;
    }
    process.stdout.write(`Onboard history (last ${historyEntries.length}):\n`);
    for (const h of historyEntries) {
      const delta = h.delta !== null ? (h.delta > 0 ? `+${h.delta}` : String(h.delta)) : '?';
      process.stdout.write(
        `  ${h.applied_at}  ${h.remediation_id}  ${h.metric_name}: ` +
        `${h.metric_before ?? '?'} → ${h.metric_after ?? '?'} (${delta})\n`,
      );
    }
    return;
  }

  // --auto needs --yes or --max-usd (cron-safety per A12 + A20) unless approveOnboardRun below finds nothing to ask.
  // v0.42.42.0 (#2139, D15A): spend.posture=tokenmax lifts the refusal —
  // --auto runs UNCAPPED (maxUsd stays undefined), spend still ledgered by the
  // remediation budget tracker. An explicit --max-usd always wins.
  let needsApproval = false;
  if (auto && maxUsd === undefined) {
    const { resolveSpendPosture } = await import('../core/spend-posture.ts');
    const tokenmax = (await resolveSpendPosture(engine)) === 'tokenmax';
    if (maxUsdOff || tokenmax) {
      process.stderr.write(`${maxUsdOff ? '--max-usd off' : 'spend.posture=tokenmax'}: onboard --auto running uncapped, spend ledgered. docs: docs/operations/spend-controls.md\n`);
    } else {
      needsApproval = true;
    }
  }

  // Build the plan: T4 checks supply extra remediations on top of T3's
  // generalized planner.
  const onboardCheckResults = await runAllOnboardChecks(engine);
  const extraRemediations = onboardCheckResults.flatMap((r) => r.remediations);

  if (check && !auto) {
    const plan = await computeRemediationPlan(engine, { targetScore, extraRemediations });
    const report = buildOnboardReport(plan);
    const { mutedFirstRunDecisionsNotice } = await import('../core/onboard/mcp-onboarding.ts');
    const muted = await mutedFirstRunDecisionsNotice(engine).catch(() => null);
    if (jsonOutput) {
      const { cliRenderContext, renderNotice } = await import('../core/agent-output.ts');
      process.stdout.write(JSON.stringify(muted ? { ...report, notices: [renderNotice(muted, cliRenderContext())] } : report, null, 2) + '\n');
      return;
    }
    process.stdout.write(renderHuman(report) + '\n');
    if (muted) (await import('../core/interop-notices.ts')).writeCliNotices([muted]);
    // v0.42 (T16): --explain extension. Per-cluster narrative for the
    // pack_upgrade_available recommendation. Runs unify-types in dry-run
    // mode and renders the per-rule diff. No-op when no pack upgrade
    // is available.
    if (explain) {
      await renderPackUpgradeExplain(engine, extraRemediations);
    }
    return;
  }

  if (needsApproval) {
    maxUsd = await approveOnboardRun(engine, args, await computeRemediationPlan(engine, { targetScore, extraRemediations }));
    process.stderr.write(`[onboard] ${parseConsentFlags(args).yes ? '--yes: ' : ''}running the plan. This process stops once it has spent $${maxUsd.toFixed(2)} (1.5 times the plan's estimate, at least $0.25); a step that a separate worker runs isn't counted. Set your own amount with --max-usd N.\n`);
  }

  // --auto path: runs through the T2 library orchestrator. Hooks emit CLI
  // progress to stderr; the final result lands as JSON on stdout (or human
  // summary). extraRemediations (gathered above from runAllOnboardChecks)
  // is threaded into the runner so the onboard-check remediations
  // (extract-ner, extract-timeline-from-meetings, etc.) reach the planner
  // — the same wiring the --check path uses above. The runner never submits
  // a manual-only step; it returns them as `manual_only_skipped`.
  const result = await runRemediation(
    engine,
    { targetScore, maxUsd, extraRemediations, inlineJobs: true },
    {
      onTargetUnreachable: (target, ceiling) => {
        process.stderr.write(
          `[onboard] target ${target}/100 unreachable; max autonomous = ${ceiling}/100. ` +
          `Configure missing prereqs (run gbrain doctor --remediation-plan) or lower --target-score.\n`,
        );
      },
      onNothingToDo: (score, target) => {
        (jsonOutput ? process.stderr : process.stdout).write(
          `Brain at score ${score}/100, target ${target}/100. Nothing to do.\n`,
        );
      },
      onBudgetRefused: (estCost, cap) => {
        process.stderr.write(
          `[onboard] est cost $${estCost.toFixed(2)} exceeds --max-usd $${cap.toFixed(2)}. Aborting.\n`,
        );
      },
      onStepStart: (step, total, rec) => {
        process.stderr.write(`[onboard] [${step}/${total}] ${rec.job} (${rec.severity})...\n`);
      },
      onStepEnd: (sr) => {
        process.stderr.write(`[onboard]    → ${sr.status}\n`);
      },
      onBudgetExhausted: (planHash, snapshot) => {
        process.stderr.write(
          `\n[onboard] BudgetExhausted (${snapshot.reason}): spent $${snapshot.spent.toFixed(4)} > cap $${snapshot.cap.toFixed(2)}.\n` +
          `Checkpoint saved. Resume with:\n  gbrain doctor --remediate --resume ${planHash}\n`,
        );
      },
    },
  );

  if (jsonOutput) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    if (result.submitted.length > 0) {
      process.stdout.write(
        `\nBrain score: ${result.brain_score_initial} → ${result.brain_score_final} (target ${targetScore})\n` +
        `Submitted: ${result.submitted.length} job(s), ${result.aborted_count} aborted/failed\n`,
      );
    }
    const manual = result.manual_only_skipped ?? [];
    if (manual.length > 0) {
      process.stdout.write(`\nNot run: ${manual.length} manual-only step(s). Review them with gbrain onboard --check, then run the ones you want yourself:\n`);
      for (const m of manual) {
        process.stdout.write(`  - ${m.job}${(m.est_usd_cost ?? 0) > 0 ? ` (~$${(m.est_usd_cost ?? 0).toFixed(2)})` : ''}: ${m.fix.command}\n`);
        for (const q of m.queued_jobs ?? []) {
          process.stdout.write(`    job #${q.id} (${q.status}) was queued by an earlier run and still runs; cancel it with gbrain jobs cancel ${q.id}\n`);
        }
      }
    }
  }

  if (result.target_unreachable) process.exit(2);

  const anyFailed = result.submitted.some(
    (s) => s.status !== 'completed' && s.status !== 'submitted' && s.status !== 'dry_run',
  );
  if (result.budget_exhausted || anyFailed) process.exit(1);
}

/**
 * The amount `--auto` may spend when no cap was given. Exits 2 without an approval. No question when embedding is the
 * plan's only paid work and its estimate is at or below `sync.cost_gate_min_usd`.
 */
async function approveOnboardRun(engine: BrainEngine, args: string[], plan: RemediationPlan): Promise<number> {
  const planCap = approvedRunCapUsd(plan);
  if (parseConsentFlags(args).yes) return planCap;
  const embedOnly = await embedOnlyEstimateUsd(engine, plan);
  const askAbove = embedOnly === undefined ? undefined : await askAboveFor(engine);
  const est = embedOnly !== undefined ? embedOnly : plan.plan.reduce((sum, step) => sum + (isManualOnlyStep(step) ? 0 : step.est_usd_cost ?? 0), 0);
  const cost = est === null ? 'at an unknown price' : `for about ${formatUsdAmount(est)}`;
  try {
    const auth = await requireConsent({
      command: 'onboard --auto', effects: ['paid'], actor: 'agent', what: 'Improve this brain',
      why: 'Its steps can send text to the configured model providers and cost money.', risk: 'Spends money with the configured providers.',
      user_message: `Run the plan's steps ${cost}? See them first with gbrain onboard --check.`,
      argv: ['gbrain', 'onboard', ...args], est_usd: est, args,
    }, { preapprovals: {}, configuredCapUsd: est === null ? planCap : Math.max(planCap, derivedCapUsd(est)), ...(askAbove ? { askAbove } : {}) });
    return auth.cap_usd ?? planCap;
  } catch (e) {
    if (!isConsentRefusal(e)) throw e;
    process.stderr.write(
      `gbrain onboard --auto needs --yes or --max-usd N, because its steps can spend money (${est === null ? 'unknown price' : `estimated at ${formatUsdAmount(est)}`}). Nothing ran.\n` +
      (askAbove ? `${askAboveReason(askAbove.usd)}\n` : '') +
      `See the plan and its estimate first: gbrain onboard --check\n` +
      `Then run it for that estimate: gbrain onboard --auto --yes\n` +
      `Or set the amount yourself: gbrain onboard --auto --max-usd 5\n` +
      `Or pass --max-usd off / set spend.posture=tokenmax to run uncapped. docs: docs/operations/spend-controls.md\n` +
      (askAbove ? `${STOP_ASKING_HINT}\n` : ''),
    );
    process.exit(2);
  }
}

/**
 * v0.42 (T16): per-cluster narrative renderer for `gbrain onboard --check --explain`.
 *
 * Finds the pack_upgrade_available recommendation in the extras, runs
 * the unify-types handler in dry-run mode, and renders a human-readable
 * breakdown:
 *   - Cluster name (heuristic: group rules by to_type)
 *   - Source page counts per from_type that would be retyped
 *   - Total alias rows that would be created
 *   - Total page-to-link conversions
 *   - Sample slugs per cluster (capped at 3)
 *
 * No-op when no pack_upgrade_available recommendation is in the plan
 * (the brain is already on the latest pack).
 */
async function renderPackUpgradeExplain(
  engine: BrainEngine,
  extras: Array<{ id: string; job: string; params: Record<string, unknown> }>,
): Promise<void> {
  const packUpgrade = extras.find((e) => e.id.startsWith('onboard.pack_upgrade_'));
  if (!packUpgrade) {
    process.stdout.write(
      '\n(--explain: no pack_upgrade_available recommendation; brain is on the latest pack)\n',
    );
    return;
  }
  const targetPack = packUpgrade.params.target_pack;
  if (typeof targetPack !== 'string') return;
  process.stdout.write(`\n--- Pack upgrade plan: → ${targetPack} ---\n`);
  try {
    const { runUnifyTypes } = await import('../core/schema-pack/unify-types-handler.ts');
    const result = await runUnifyTypes(
      { engine, cfg: null, remote: false } as unknown as import('../core/operations.ts').OperationContext,
      { target_pack: targetPack, apply: false },
    );
    process.stdout.write(
      `Pre-state: ${result.stats_before.total_pages} pages, ${result.stats_before.distinct_types} distinct types\n` +
      `\nWould apply (dry-run):\n` +
      `  Explicit retypes:    ${result.per_phase.retype_explicit.would_apply} pages across ${result.per_phase.retype_explicit.rules} rules\n` +
      `  Catch-all retypes:   ${result.per_phase.retype_catch_all.would_apply} pages across ${result.per_phase.retype_catch_all.synthesized_rules} synthesized rules\n` +
      `  Page-to-link:        ${result.per_phase.page_to_link.would_convert} edges across ${result.per_phase.page_to_link.rules} rules\n` +
      `  Page-to-alias:       ${result.per_phase.page_to_alias.would_alias} aliases across ${result.per_phase.page_to_alias.rules} rules\n` +
      `\nRun the migration with:\n` +
      `  gbrain jobs submit unify-types --params '${JSON.stringify({ target_pack: targetPack, apply: true })}'\n`,
    );
    if (result.warnings.length > 0) {
      process.stdout.write(`\nWarnings:\n`);
      for (const w of result.warnings) process.stdout.write(`  - ${w}\n`);
    }
  } catch (e) {
    process.stdout.write(`(--explain: dry-run failed: ${(e as Error).message})\n`);
  }
}
