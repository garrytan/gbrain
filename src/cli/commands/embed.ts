/**
 * `gbrain embed`: post-connect dispatch, run by handleCliOnly with the
 * engine connectEngine() opened. Moved verbatim from the src/cli.ts
 * handleCliOnly switch (refactor wave 1, W4 cli); the record lives in
 * src/cli/command-table.ts.
 */
import { formatUsdAmount } from '../../core/budget/format-usd.ts';
import { writeCliError } from '../cli-error.ts';
import { type EmbedBackfillPlan } from '../../core/embed-consent.ts';
import { jsonRequested, setCliExitVerdict, writeStdoutFinal } from '../../core/cli-force-exit.ts';
import { getCliOptions, lastBackgroundJob } from '../../core/cli-options.ts';
import { withEmbedRunBreaker } from '../../core/embed-run-breaker.ts';
import { BUDGET_STOP_EXIT_CODE } from '../../core/exit-codes.ts';
import type { BrainEngine } from '../../core/engine.ts';
import type { Authorization } from '../../core/consent.ts';
import { opError } from '../../core/ops/contract.ts';
import type { CliDispatchContext } from '../command-table.ts';

export async function run(engine: BrainEngine, args: string[], ctx: CliDispatchContext): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(EMBED_USAGE);
    return;
  }
  const { SELECTED_CONFIG_BY_ENGINE } = ctx;
  const afterEnd = args.includes('--') ? args.slice(args.indexOf('--') + 1).find(a => a.startsWith('--') && a !== '--start-over') : undefined;
  if (afterEnd) {
    throw opError('invalid_params', `gbrain embed takes only a page name after --, not ${afterEnd}. Nothing ran.`, `Put ${afterEnd} before the --.`);
  }
  // GST-2767: a single-page run's arguments are read before consent, so an unknown flag is refused before any spend prompt.
  const { checkEmbedAllFlags, embedSlugTarget } = await import('../../commands/embed-slug-args.ts');
  checkEmbedAllFlags(args);
  if (!args.some(a => ['--all', '--stale', '--slugs', '--held', '--facts', '--images'].includes(a))) embedSlugTarget(args);
  // A4: an explicit backfill is paid work; consent first, on the probe-only engine (startup: 'observational').
  // Hydrate read-only DB-plane config (models + multimodal/OCR flags) before quoting on host brains (mounts keep the host gateway untouched).
  await ctx.hydrateDbPlaneConfig?.(engine);
  let consent = await authorizeEmbed(engine, args);
  if (!consent) return;
  await ctx.completeStartup?.(engine);
  const { runEmbed } = await import('../../commands/embed.ts');
  // #3037: mirror the `import` case above — the CLI was discarding the
  // result, so a run where every chunk failed to embed still exited 0
  // and cron/CI/health gates read total silence as success. Surface
  // non-zero on failures > 0. (undefined = backgrounded via --background.)
  const embed = (approved: typeof consent) => withEmbedRunBreaker(() => runEmbed(engine, args, SELECTED_CONFIG_BY_ENGINE.get(engine) ?? null, approved));
  let embedResult = await embed(consent);
  while (embedResult && 'reason' in embedResult && embedResult.reason === 'ask_first') {
    process.stderr.write('[embed] More text needs embedding than first counted, so nothing was sent yet.\n');
    consent = await authorizeEmbed(engine, args);
    if (!consent) return;
    embedResult = await embed(consent);
  }
  // #6803: large pages waiting for embedding approval left the stale queue; say so (informational, never a failure).
  if (embedResult && args.includes('--stale') && !args.some(a => a === '--images' || a === '--facts' || a === '--held')) {
    await (await import('../../core/held-embedding.ts')).noteBudgetLimited(engine, args, embedResult, getCliOptions().quiet);
  }
  // D2: under --json the result is the one document (a budget stop carries
  // remaining_stale + resume_command and exits 11; --background names its job).
  if (jsonRequested(args)) {
    const job = lastBackgroundJob();
    if (embedResult && args.includes('--dry-run') && consent.plan) Object.assign(embedResult, { est_usd: consent.plan.est_usd, work: consent.plan.work });
    await writeStdoutFinal(`${JSON.stringify(embedResult ?? { status: 'backgrounded', ...(job !== null ? { job_id: job } : {}) }, null, 2)}\n`);
  }
  if (embedResult && 'reason' in embedResult && embedResult.reason === 'cost_cap') {
    // Fix wave 13 P1.18: a stop at the approved cap is a budget stop, not a failure, even when earlier pages failed.
    setCliExitVerdict(BUDGET_STOP_EXIT_CODE);
  } else if (embedResult && embedResult.failures > 0) {
    setCliExitVerdict(1);
  } else if (embedResult && 'reason' in embedResult && embedResult.reason === 'time_budget') {
    setCliExitVerdict(BUDGET_STOP_EXIT_CODE);
  }
}

/**
 * Null when consent refused (exit 3 already reported); otherwise the approval
 * the run spends under (`authorization` null when the run cannot spend).
 * `--dry-run` and `--help` spend nothing.
 * Consent flags (read by requireConsent): --yes, --max-usd, --max-cost, --max-cost-usd.
 */
async function authorizeEmbed(engine: BrainEngine, args: string[]): Promise<{ authorization: Authorization | null; plan?: EmbedBackfillPlan; startOnlyIf?: () => Promise<boolean> } | null> {
  const end = args.indexOf('--');
  const opts = end >= 0 ? args.slice(0, end) : args;
  const { requireEmbedBackfillConsent, planEmbedBackfill, previewCap, stillBelowAskAmount } = await import('../../core/embed-consent.ts');
  const { isConsentRefusal, printConsentRefusal } = await import('../../core/consent.ts');
  const sourceAt = opts.indexOf('--source');
  const estimable = opts.includes('--stale') || opts.includes('--all');
  const continueAt = opts.indexOf('--continue-run');
  try {
    const queuedTextOnly = opts.includes('--background') && engine.capabilities.has('minion_queue') && !engine.capabilities.has('single_owner');
    const scope = {
      all: opts.includes('--all'), startOver: opts.includes('--start-over'), ...(continueAt >= 0 && { continueRun: opts[continueAt + 1] }),
      sourceId: sourceAt >= 0 ? opts[sourceAt + 1] : undefined,
      unestimated: !estimable || opts.includes('--slugs') || opts.includes('--facts'),
      images: opts.includes('--images'), noImages: opts.includes('--no-images') || queuedTextOnly, held: opts.includes('--held'), includeNullSignature: opts.includes('--include-null-signature'),
    };
    const priced = await planEmbedBackfill(engine, scope);
    // An approval for the rest of a run names that run, so the approved command can't start another one (#13396).
    const plan = { ...priced, ...(priced.continue_run !== null && continueAt < 0 && { continue_argv: ['--continue-run', priced.continue_run, ...args] }) };
    const argv = ['gbrain', 'embed', ...(plan.continue_argv ?? args).filter(a => a !== '--yes')];
    if (opts.includes('--held')) await quoteHeldPages(engine, opts, plan);
    if (opts.includes('--dry-run')) {
      if (estimable && !scope.unestimated && !jsonRequested(args)) {
        console.log(`[dry-run] ${plan.work}; ${plan.est_usd === null ? 'cost unknown' : formatUsdAmount(plan.est_usd)}, ${previewCap(args)}`);
      }
      return { authorization: null, plan };
    }
    const previewArgv = [
      ...argv.filter(a => a !== '--background'),
      ...(queuedTextOnly && !opts.includes('--images') && !opts.includes('--no-images') ? ['--no-images'] : []),
      '--dry-run',
    ];
    const authorization = await requireEmbedBackfillConsent(engine, {
      command: 'embed', argv, args, scope, plan, queued: queuedTextOnly,
      ...(estimable && !opts.includes('--facts') ? { preview_argv: previewArgv } : {}),
    });
    return { authorization, plan, ...(authorization?.via === 'below_ask_amount' && { startOnlyIf: () => stillBelowAskAmount(engine, scope) }) };
  } catch (e) {
    if (isConsentRefusal(e)) { setCliExitVerdict(printConsentRefusal(e, { json: jsonRequested(args) })); return null; }
    if ((e as { code?: string })?.code === 'cost_cap_exceeded') {
      writeCliError(e, 'embed', { json: jsonRequested(args) });
      setCliExitVerdict(1);
      return null;
    }
    throw e;
  }
}

/** `--held` without an amount asks with the listing's own estimate, so a yes approves a number the user saw. */
async function quoteHeldPages(engine: BrainEngine, opts: string[], plan: EmbedBackfillPlan): Promise<void> {
  if ((await import('../../core/consent.ts')).parseConsentFlags(opts).maxUsd !== null) return;
  const { getEmbeddingModel } = await import('../../core/ai/gateway.ts');
  const { effectiveEmbeddingRatePerMTok } = await import('../../core/budget/reservation-cost.ts');
  try { if (effectiveEmbeddingRatePerMTok(engine, getEmbeddingModel(), plan.pricingOverrides) === null) return; } catch { return; } // silent-read-ok: without a model or price there is no amount to show; the plan's own text stays
  const at = opts.indexOf('--source');
  const { currentEmbeddingSignature } = await import('../../core/embedding.ts');
  const found = await (await import('../../core/held-embedding.ts')).budgetLimitedReport(engine, { ...(at >= 0 && opts[at + 1] ? { sourceId: opts[at + 1] } : {}), signature: currentEmbeddingSignature() });
  const [only, ...others] = found?.report.by_source ?? [];
  if (!only || others.length) return;
  plan.est_usd = only.est_usd;
  plan.work = `${only.held + only.capped} large page(s) in source ${only.source_id}, ${only.pending_chunks} chunks; ${plan.work}`;
}

/** `gbrain embed --help` (answered without a brain) and the usage error. */
const EMBED_USAGE = [
  'Usage: gbrain embed [<slug>|--all [--start-over]|--stale|--slugs s1 s2 ...|--held] [--dry-run] [--batch-size N] [--priority recent] [--catch-up] [--include-null-signature] [--source <id>] [--yes | --max-usd N] [--json] | --stale --images | --stale --facts --source <id>',
  '  Embeds chunks without a vector (--stale; --catch-up keeps going until the backlog is empty) or re-embeds pages (--all, a slug, --slugs).',
  '  A stopped --all run is continued: the same command embeds only the pages that are left. --start-over embeds every page again.',
  '  An approval for the rest of a run names it with --continue-run <start>; that command never begins another run.',
  '  --stale covers pages, not facts saved with remember: embed those with --stale --facts --source <id> (--dry-run, then --yes --max-cost-usd N).',
  '  A page over 1 MiB spends at most embed.max_usd_per_page (default $2) and embeds its newest chunks first. --held --dry-run lists, for every',
  '  source, the pages a cap or a pending approval stopped, the cost to finish and one approve command per source. --held --source <id>',
  '  --max-usd N (or --slugs <slug> --source <id> --max-usd N) approves them, one source at a time: N is both the run\'s cap and the extra per-page allowance it',
  '  saves, so use the printed N (a ceiling, not the estimate). A run stopped early keeps what it embedded; the rest stays held. --held --source <id> --yes',
  '  approves the listed pages for the amount it prints. --slugs <slug> --yes never approves a held page; --max-usd N does, on local providers too.',
  '  --no-images skips the automatic stale image and OCR sweep. --images runs only the image sweep, in the foreground.',
  '  It calls the configured embedding provider, which bills per token. Above sync.cost_gate_min_usd (default $0.50; off = never ask), and',
  '  always for --all, --held and queued runs, it asks first; without a terminal it then stops with exit 3 and the consent payload',
  '  unless --yes (no limit), --max-usd N, spend.posture=tokenmax or a per-run preapproval covers it. Pass those only after',
  '  the user agrees. --dry-run previews with no provider calls. Local text providers need no approval when no paid image or OCR work is in scope.',
  '  A projected cost over the cap exits 1 without running. A resumable mid-run budget stop exits 11.',
].join('\n');
