/**
 * v0.21.0 Cathedral II Layer 13 (E2) — `gbrain reindex-code`.
 *
 * Explicit backfill for v0.19.0 → v0.21.0 brains. Layer 12's
 * `sources.chunker_version` gate forces a re-walk next sync on any source
 * whose working tree hasn't drifted, but users who want the benefits NOW
 * (before the next sync) get this: walk every page where type='code', read
 * compiled_truth + frontmatter.file, and rebuild guarded derived projections.
 * Managed brains publish through their resident coordinator; canonical bytes,
 * revisions, identities, and files remain unchanged.
 *
 * Flags:
 *   --source <id>   Scope to one sources row. Omit = all code pages.
 *   --dry-run       Preview cost + page count, exit 0.
 *   --yes           Skip interactive [y/N]. Required for non-TTY + non-JSON.
 *   --json          Machine-readable ConfirmationRequired / result envelope.
 *   --force         Rebuild even when the canonical text projection is current.
 *
 * Batched in chunks of 100 pages to avoid OOM on 47K-page brains (codex
 * review Finding 4.4). Idempotent: re-running on already-reindexed pages
 * is a no-op unless --force is passed.
 */

import { writeCliError } from '../cli/cli-error.ts';
import { opError } from '../core/ops/contract.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { BUDGET_STOP_EXIT_CODE } from '../core/exit-codes.ts';
import { describeModelRate, previewCap } from '../core/embed-consent.ts';
import { effectiveEmbeddingRatePerMTok } from '../core/budget/reservation-cost.ts';
import { formatUsdAmount } from '../core/budget/format-usd.ts';
import { parseCapFlag, mergeCapFlag, type CapFlag } from '../core/budget/cap-flag.ts';
import type { BrainEngine } from '../core/engine.ts';
import { reindexCodeProjection } from '../core/persistence/projection-reindex.ts';
import { projectionConflictLine } from '../core/agent-output.ts';
import { refreshProjectionStatistics } from '../core/search/projection-statistics.ts';
import { estimateTokens } from '../core/chunkers/code.ts';
import { getEmbeddingModelName } from '../core/embedding.ts';
import { consentGate, engineConsentEnv, tokenmaxUncappedEnv } from '../core/consent-cli.ts';
import { embeddingsDisabled } from '../core/embedding-disabled.ts';
import type { CapSource } from '../core/consent.ts';
import { createProgress } from '../core/progress.ts';
import { getCliOptions, cliOptsToProgressOptions } from '../core/cli-options.ts';
import { createBudgetTracker, BudgetExhausted, loadPricingOverrides, type PricingOverrides } from '../core/budget/budget-tracker.ts';
import { getEmbeddingModel, withBudgetTracker } from '../core/ai/gateway.ts';
// v0.41.15.0 (T11, D9): per-batch parallel workers. BudgetExhausted
// auto-aborts via the worker-pool's D13 bypass.
import { runSlidingPool } from '../core/worker-pool.ts';
import { parseWorkers, resolveWorkersWithClamp } from '../core/sync-concurrency.ts';

export interface ReindexCodeOpts {
  sourceId?: string;
  dryRun?: boolean;
  yes?: boolean;
  json?: boolean;
  force?: boolean;
  noEmbed?: boolean;
  /** Page batch size. Default 100 (codex Finding 4.4 OOM protection). */
  batchSize?: number;
  /**
   * Cap embedding spend in USD. Default undefined = no cap (legacy behavior).
   * When set, the reindex body runs inside a `withBudgetTracker` scope so
   * every `gateway.embed()` call inside `importCodeFile` composes with the
   * cap. Throws BudgetExhausted (reason='cost') when cumulative exceeds the
   * cap; partial progress is preserved (already-imported pages stay
   * imported, the throw aborts the remaining batch).
   */
  maxCostUsd?: number;
  /** A4: where `maxCostUsd` came from (default `user`); a derived cap warns-and-runs an unpriced model. */
  capSource?: CapSource;
  pricingOverrides?: PricingOverrides;
  /**
   * v0.41.15.0 (T11, D9): per-batch parallel workers. Default 1.
   * PGLite clamps to 1. Recommended 4-8 for large code corpora.
   * BudgetExhausted from any worker aborts the pool via the worker-
   * pool's D13 bypass — the budget cap stays load-bearing under
   * concurrency.
   */
  workers?: number;
}

export interface ReindexCodeResult {
  status: 'ok' | 'dry_run' | 'cancelled' | 'source_id_required' | 'budget_exhausted';
  codePages: number;
  reindexed: number;
  skipped: number;
  failed: number;
  totalTokens: number;
  costUsd: number | null;
  model: string;
  failures?: Array<{ slug: string; error: string }>;
}

/**
 * Voyage publishes voyage-code-3, a code-specialized embedding model that
 * outperforms their general flagships on code retrieval. Per-worktree code
 * brains (Topology 3) are pure source-code, so the recommendation is clean.
 * The nudge surfaces this from `gbrain reindex --code` on dry-run AND
 * execute paths so an agent sees it before spending Anthropic/OpenAI tokens.
 *
 * Allowlist matches against the BARE model name (what getEmbeddingModelName()
 * returns — the gateway strips the provider prefix). Lives in runReindexCode
 * (not the CLI wrapper) because the CLI wrapper's dry-run branch returns
 * before the gate block.
 */
const CODE_TUNED_BARE_MODELS = new Set(['voyage-code-3']);

export type NudgeDecision =
  | { shouldNudge: false }
  | { shouldNudge: true; currentModel: string; recommendedModel: 'voyage:voyage-code-3' };

export function shouldNudgeCodeModel(bareModelName: string | undefined | null): NudgeDecision {
  if (!bareModelName || typeof bareModelName !== 'string') return { shouldNudge: false };
  const trimmed = bareModelName.trim();
  if (!trimmed) return { shouldNudge: false };
  if (CODE_TUNED_BARE_MODELS.has(trimmed.toLowerCase())) return { shouldNudge: false };
  return {
    shouldNudge: true,
    currentModel: trimmed,
    recommendedModel: 'voyage:voyage-code-3',
  };
}

/** Render the nudge to stderr. Pure-stderr by construction so --json stdout stays clean. */
function printCodeModelNudge(decision: Extract<NudgeDecision, { shouldNudge: true }>): void {
  process.stderr.write(
    `[reindex-code] Configured embedding model is \`${decision.currentModel}\`. For pure code retrieval, Voyage's code-tuned \`voyage-code-3\` typically outperforms general-purpose models. Switch:\n` +
      `  gbrain config set embedding_model ${decision.recommendedModel}\n` +
      `  gbrain config set embedding_dimensions 1024\n` +
      `Suppress with GBRAIN_NO_CODE_MODEL_NUDGE=1.\n`,
  );
}

interface CodePageRow {
  slug: string;
  source_id: string;
  compiled_truth: string;
  frontmatter: Record<string, unknown> | null;
}

async function fetchCodePages(
  engine: BrainEngine,
  sourceId: string | undefined,
  batchSize: number,
  offset: number,
): Promise<CodePageRow[]> {
  // Direct SQL: listPages doesn't expose source_id filtering, and we need
  // compiled_truth + frontmatter anyway (not just the Page shape).
  const sourceClause = sourceId ? `AND p.source_id = '${sourceId.replace(/'/g, "''")}'` : '';
  // source_id is SELECTed so the per-page re-import below targets each row's
  // OWN source. Pre-fix this iterated all sources' code pages but imported
  // with the CLI-level sourceId (undefined without --source), which — now
  // that import reads/writes are default-scoped — would duplicate every
  // non-default-source code page into 'default' and re-embed it.
  const rows = await engine.executeRaw<CodePageRow>(
    `SELECT p.slug, p.source_id, p.compiled_truth, p.frontmatter
     FROM pages p JOIN sources s ON s.id=p.source_id
     WHERE p.page_kind = 'code' AND p.deleted_at IS NULL AND NOT s.archived ${sourceClause}
     ORDER BY p.source_id,p.slug
     LIMIT ${batchSize} OFFSET ${offset}`,
  );
  return rows;
}

async function countCodePages(engine: BrainEngine, sourceId: string | undefined): Promise<number> {
  const sourceClause = sourceId ? `AND p.source_id = '${sourceId.replace(/'/g, "''")}'` : '';
  const rows = await engine.executeRaw<{ n: string | number }>(
    `SELECT COUNT(*)::text AS n FROM pages p JOIN sources s ON s.id=p.source_id WHERE p.page_kind = 'code' AND p.deleted_at IS NULL AND NOT s.archived ${sourceClause}`,
  );
  if (rows.length === 0) return 0;
  const raw = rows[0]!.n;
  return typeof raw === 'string' ? parseInt(raw, 10) : raw;
}

/**
 * Estimate total embedding cost for a reindex. Walks every code page's
 * compiled_truth and sums tokens. Conservative: does not try to detect
 * unchanged chunks (the incremental embedding cache in importCodeFile does
 * that; this estimate is the ceiling, not the floor).
 */
function estimateReindexCodeCost(engine: BrainEngine, tokens: number, rates: PricingOverrides) {
  const rate = effectiveEmbeddingRatePerMTok(engine, getEmbeddingModel(), rates);
  return rate === null ? null : tokens * rate / 1_000_000;
}

const showCost = (usd: number | null) => usd === null ? 'cost unknown' : formatUsdAmount(usd);

async function estimateReindexCost(
  engine: BrainEngine,
  sourceId: string | undefined,
  batchSize: number,
): Promise<{ totalTokens: number; totalPages: number }> {
  let totalTokens = 0;
  let totalPages = 0;
  let offset = 0;
  while (true) {
    const batch = await fetchCodePages(engine, sourceId, batchSize, offset);
    if (batch.length === 0) break;
    for (const row of batch) {
      if (row.compiled_truth) totalTokens += estimateTokens(row.compiled_truth);
      totalPages++;
    }
    offset += batch.length;
    if (batch.length < batchSize) break;
  }
  return { totalTokens, totalPages };
}

export async function runReindexCode(
  engine: BrainEngine,
  opts: ReindexCodeOpts = {},
): Promise<ReindexCodeResult> {
  if (!opts.noEmbed && await embeddingsDisabled(engine)) opts = { ...opts, noEmbed: true };
  const batchSize = opts.batchSize ?? 100;
  let model: string;
  try { model = getEmbeddingModelName(); }
  catch (error) { if (!opts.noEmbed) throw error; model = 'unconfigured'; }

  const { totalTokens, totalPages } = await estimateReindexCost(engine, opts.sourceId, batchSize);
  const pricingOverrides = opts.pricingOverrides ?? await loadPricingOverrides(engine) ?? {};
  const costUsd = opts.noEmbed ? 0 : estimateReindexCodeCost(engine, totalTokens, pricingOverrides);

  // Code-model nudge: fire when there's actual work, the operator hasn't opted
  // out, and JSON-mode isn't active. Lives here (not in runReindexCodeCli) so
  // dry-run paths surface it too — the CLI wrapper's dry-run branch returns
  // before its gate block, which is where any UI placed there would be missed.
  if (
    totalPages > 0 &&
    !opts.json &&
    !opts.noEmbed &&
    process.env.GBRAIN_NO_CODE_MODEL_NUDGE !== '1'
  ) {
    const decision = shouldNudgeCodeModel(model);
    if (decision.shouldNudge) printCodeModelNudge(decision);
  }

  if (opts.dryRun) {
    return {
      status: 'dry_run',
      codePages: totalPages,
      reindexed: 0,
      skipped: 0,
      failed: 0,
      totalTokens,
      costUsd,
      model,
    };
  }

  if (totalPages === 0) {
    return {
      status: 'ok',
      codePages: 0,
      reindexed: 0,
      skipped: 0,
      failed: 0,
      totalTokens: 0,
      costUsd: 0,
      model,
    };
  }

  if (!opts.noEmbed && typeof opts.maxCostUsd === 'number' && opts.maxCostUsd > 0 && costUsd !== null && costUsd > opts.maxCostUsd) {
    const route = describeModelRate(model, pricingOverrides);
    throw opError('cost_cap_exceeded',
      `reindex-code: ${totalPages} code page(s), ~${totalTokens.toLocaleString()} tokens, est. ${showCost(costUsd)} on ${route}, cap ${formatUsdAmount(opts.maxCostUsd)}. Projected: ${showCost(costUsd)}, above the ${formatUsdAmount(opts.maxCostUsd)} cap. Nothing ran; spent: $0.00.`,
      'Ask the user before raising --max-usd or rebuild free with --no-embed.');
  }

  // Walk stored code projections without replacing canonical page state.
  const reporter = createProgress(cliOptsToProgressOptions(getCliOptions()));
  reporter.start('reindex_code.pages', totalPages);

  let reindexed = 0;
  let skipped = 0;
  let failed = 0;
  const failures: Array<{ slug: string; error: string }> = [];
  let offset = 0;
  let budgetExhausted: BudgetExhausted | null = null;

  // F3: when --max-cost is set, run the body inside withBudgetTracker so
  // every explicit embedding call composes with the cap.
  // On BudgetExhausted, we catch + persist what's been imported so far,
  // then surface the throw as a partial-progress result the caller can
  // re-run. importCodeFile is idempotent (content_hash short-circuit), so
  // a re-run picks up where the cap fired.
  const reindexBody = async (): Promise<void> => {
    try {
      while (true) {
        const batch = await fetchCodePages(engine, opts.sourceId, batchSize, offset);
        if (batch.length === 0) break;

        // v0.41.15.0 (T11): per-batch sliding pool. BudgetExhausted
        // from any worker propagates up via the helper's D13 bypass
        // (not caught here) so the outer catch can record partial
        // progress unchanged.
        const writersResolved = resolveWorkersWithClamp(
          engine,
          opts.workers,
          'reindex-code',
          batch.length,
        );
        await runSlidingPool({
          items: batch,
          workers: writersResolved.workers,
          failureLabel: (row) => row.slug,
          onItem: async (row) => {
            const fm = row.frontmatter ?? {};
            const relPath = typeof fm.file === 'string' ? fm.file : null;
            if (!relPath) {
              failed++;
              failures.push({ slug: row.slug, error: 'missing frontmatter.file' });
              reporter.tick();
              return;
            }
            // `compiled_truth` is NOT NULL DEFAULT '': an empty file is legitimately '' (every
            // `__init__.py`). Only a null row is missing; the falsy check counted every empty
            // file as a failure (#4902).
            if (row.compiled_truth == null) {
              failed++;
              failures.push({ slug: row.slug, error: 'missing compiled_truth' });
              reporter.tick();
              return;
            }
            try {
              const result = await reindexCodeProjection(engine, row.slug, row.source_id, {
                noEmbed: opts.noEmbed,
                force: opts.force,
                // Each page re-imports into its OWN source (row-level), not
                // the CLI-level default — reindex must be an in-place
                // rebuild, never a cross-source copy.
              });
              if (result.status === 'imported') reindexed++;
              else if (result.status === 'skipped') skipped++;
              else {
                failed++;
                failures.push({ slug: row.slug, error: result.status });
              }
            } catch (e: unknown) {
              // BudgetExhausted bypasses the helper's onError and hard-
              // aborts the pool (D13). All other errors are captured
              // per-page so the rest of the batch completes.
              if (e instanceof BudgetExhausted) throw e;
              failed++;
              failures.push({ slug: row.slug, error: projectionConflictLine(e, 'reindex-code') ?? (e instanceof Error ? e.message : String(e)) });
            }
            reporter.tick();
          },
        });

        offset += batch.length;
        if (batch.length < batchSize) break;
      }
    } finally {
      reporter.finish();
    }
  };

  try {
    if (typeof opts.maxCostUsd === 'number' && opts.maxCostUsd > 0) {
      const tracker = await createBudgetTracker(engine, { pricingOverrides, maxCostUsd: opts.maxCostUsd, label: 'reindex-code', capSource: opts.capSource });
      await withBudgetTracker(tracker, reindexBody);
    } else {
      await reindexBody();
    }
  } catch (e) {
    if (e instanceof BudgetExhausted) {
      budgetExhausted = e;
    } else {
      throw e;
    }
  }

  if (reindexed > 0) await refreshProjectionStatistics(engine, reindexed);
  if (budgetExhausted) {
    // Partial-progress result: surfaces what got reindexed before the cap
    // fired. The CLI wrapper and delegate translate this into BUDGET_STOP_EXIT_CODE.
    return {
      status: 'budget_exhausted',
      codePages: totalPages,
      reindexed,
      skipped,
      failed,
      totalTokens,
      costUsd: budgetExhausted.spent,
      model,
      failures: [
        { slug: '(budget)', error: budgetExhausted.message },
        ...(failures.length > 0 ? failures : []),
      ],
    };
  }

  return {
    status: 'ok',
    codePages: totalPages,
    reindexed,
    skipped,
    failed,
    totalTokens,
    costUsd,
    model,
    failures: failures.length > 0 ? failures : undefined,
  };
}


/**
 * issue #3970 — recovery hint for the "0 reindexed, N skipped" wall. Without
 * --force, importCodeFile's content_hash short-circuit skips every unchanged
 * page, so a user trying to backfill symbol metadata (or re-embed) sees an
 * all-skipped pass with no pointer at the cure. Pure + exported for tests.
 * Returns null when the hint doesn't apply (something reindexed, nothing
 * skipped, or --force already passed).
 */
export function reindexForceHint(
  result: Pick<ReindexCodeResult, 'reindexed' | 'skipped'>,
  force: boolean | undefined,
): string | null {
  if (force || result.reindexed > 0 || result.skipped === 0) return null;
  return (
    `All ${result.skipped} page(s) already have current text projections ` +
    `(no content_hash-changing canonical rewrite is needed). To rebuild symbol metadata ` +
    `without provider costs, re-run with --force --no-embed.`
  );
}

/**
 * CLI entrypoint. Parses argv, wires the cost preview + consent gate
 * (requireConsent, effect paid), delegates to runReindexCode. Exit codes: 0
 * on success/dry-run, 3 on confirmation_required, 1 on runtime error.
 */
export async function runReindexCodeCli(engine: BrainEngine, args: string[]): Promise<void> {
  const sourceIdx = args.indexOf('--source');
  const sourceId = sourceIdx >= 0 ? args[sourceIdx + 1] : undefined;
  const dryRun = args.includes('--dry-run');
  const yes = args.includes('--yes') || args.includes('-y');
  const json = args.includes('--json');
  const force = args.includes('--force');
  let noEmbed = args.includes('--no-embed');
  if (!noEmbed && await embeddingsDisabled(engine)) {
    noEmbed = true;
    process.stderr.write('[reindex-code] Embeddings are disabled on this brain (keyless install), so this rebuilds code chunks and symbols without vectors, '
      + 'as --no-embed does: free, and keyword and code-def search use the result.\n');
  }

  // v0.41.15.0 (T11, D9): --workers N for per-batch parallelism.
  let workers: number | undefined;
  const workersIdx = args.indexOf('--workers');
  const concurrencyIdx = args.indexOf('--concurrency');
  const workersValIdx = workersIdx >= 0 ? workersIdx + 1 : (concurrencyIdx >= 0 ? concurrencyIdx + 1 : -1);
  if (workersValIdx > 0 && workersValIdx < args.length) {
    try {
      workers = parseWorkers(args[workersValIdx]);
    } catch (e) {
      console.error((e as Error).message);
      process.exit(2);
    }
  }

  let cap: CapFlag | undefined;
  try {
    for (let i = 0; i < args.length; i++) {
      const match = /^(--max-usd|--max-cost|--max-cost-usd)(?:=(.*))?$/.exec(args[i]!);
      if (match) cap = mergeCapFlag(cap, parseCapFlag(match[1]!, match[2] ?? args[++i]));
    }
  } catch (error) {
    console.error(`gbrain reindex-code: ${(error as Error).message}`);
    setCliExitVerdict(2);
    return;
  }
  let maxCostUsd = cap?.usd ?? undefined;
  let capSource: CapSource | undefined;
  let maxCostOff = false;
  if (cap?.usd === null) maxCostOff = true;
  const pricingOverrides = await loadPricingOverrides(engine) ?? {};
  const route = noEmbed ? 'no embeddings' : describeModelRate(getEmbeddingModel(), pricingOverrides);
  const consentArgs = args.map(a => a.replace(/^--max-cost-usd(?==|$)/, '--max-usd'));
  if (dryRun) {
    const result = await runReindexCode(engine, { sourceId, dryRun: true, yes, json, force, noEmbed, maxCostUsd, workers, pricingOverrides });
    if (json) {
      console.log(JSON.stringify({ ...result, route, cap: maxCostOff ? 'off' : previewCap(consentArgs, result.costUsd) }));
    } else {
      console.log(
        `reindex-code preview: ${result.codePages} code page(s), ` +
          `~${result.totalTokens.toLocaleString()} tokens, ` +
          `est. ${showCost(result.costUsd)} on ${route}, ${maxCostOff ? 'cap off' : previewCap(consentArgs, result.costUsd)}.`,
      );
      console.log('--dry-run: exit without reindexing.');
    }
    return;
  }

  // Cost preview + gate, before touching the DB.
  if (!noEmbed) {
    const preview = await estimateReindexCost(engine, sourceId, 100);
    const costUsd = estimateReindexCodeCost(engine, preview.totalTokens, pricingOverrides);
    const previewMsg =
      `reindex-code: ${preview.totalPages} code page(s), ` +
      `~${preview.totalTokens.toLocaleString()} tokens, ` +
      `est. ${showCost(costUsd)} on ${route}, ${maxCostOff ? 'cap off' : previewCap(consentArgs, costUsd)}.`;

    if (preview.totalPages === 0) {
      if (json) {
        console.log(JSON.stringify({ status: 'ok', codePages: 0, reindexed: 0, skipped: 0, failed: 0, totalTokens: 0, costUsd: 0, model: getEmbeddingModelName() }));
      } else {
        console.log('No code pages to reindex.');
      }
      return;
    }

    if (maxCostOff) {
      // An explicit `--max-cost off` is the user's "cost isn't the constraint" decision: no cap, no ask.
      if (json) {
        console.log(JSON.stringify({ status: 'proceeding', gate: 'max_cost_off', codePages: preview.totalPages, totalTokens: preview.totalTokens, costUsd, model: getEmbeddingModelName() }));
      } else {
        console.log(`${previewMsg} --max-cost off: proceeding (informational). docs: docs/operations/spend-controls.md`);
      }
    } else if (effectiveEmbeddingRatePerMTok(engine, getEmbeddingModel(), pricingOverrides) !== 0) {
      // A4: paid. --yes, --max-cost <usd>, spend.posture=tokenmax or a per-run
      // preapproval authorizes it; without a user cap the run is capped at the
      // estimate x1.5 (printed), except under tokenmax, which keeps its
      // documented uncapped meaning here. Non-interactive otherwise: exit 3.
      const auth = await consentGate({
        command: 'reindex-code',
        effects: ['paid'],
        actor: 'agent',
        what: previewMsg,
        why: `Rebuilds code chunks and their embeddings (~${preview.totalTokens.toLocaleString()} tokens on ${route}) so code search uses current chunking.`,
        risk: `Spends money (${showCost(costUsd)}) with the embedding provider. Pages are kept; --no-embed rebuilds the text and symbol metadata for free.`,
        user_message: `Re-embed? ${previewMsg} (--no-embed does the free text-only rebuild instead.)`,
        argv: ['gbrain', 'reindex-code', ...args.filter(a => a !== '--yes' && a !== '-y')],
        preview_argv: ['gbrain', 'reindex-code', ...args.filter(a => a !== '--yes' && a !== '-y' && a !== '--json'), '--dry-run', '--json'],
        est_usd: costUsd,
        args: consentArgs,
      }, { json, env: engineConsentEnv(engine, await tokenmaxUncappedEnv(engine, maxCostUsd !== undefined)) });
      if (!auth) return;
      if (auth.via === 'tokenmax' && json) {
        console.log(JSON.stringify({ status: 'proceeding', gate: 'posture_tokenmax', codePages: preview.totalPages, totalTokens: preview.totalTokens, costUsd, model: getEmbeddingModelName() }));
      }
      if (maxCostUsd === undefined && auth.cap_usd !== null && Number.isFinite(auth.cap_usd)) {
        maxCostUsd = auth.cap_usd;
        capSource = auth.cap_source ?? undefined;
      }
    }
    if (maxCostUsd !== undefined && costUsd !== null && costUsd > maxCostUsd) {
      writeCliError(opError('cost_cap_exceeded',
        `${previewMsg} Projected: ${showCost(costUsd)}, above the ${formatUsdAmount(maxCostUsd)} cap. Nothing ran; spent: $0.00.`,
        'Ask the user before raising --max-usd or rebuild free with --no-embed.'), 'reindex-code', { json });
      setCliExitVerdict(1);
      return;
    }
  }

  const result = await runReindexCode(engine, { sourceId, yes, json, force, noEmbed, maxCostUsd, capSource, workers, pricingOverrides });
  if (result.status === 'budget_exhausted') setCliExitVerdict(BUDGET_STOP_EXIT_CODE);
  if (json) {
    console.log(JSON.stringify(result));
  } else {
    console.log(
      `reindex-code: ${result.reindexed} reindexed, ${result.skipped} skipped, ${result.failed} failed ` +
        `(${result.codePages} total code pages, ~${result.totalTokens.toLocaleString()} tokens, ` +
        `est. ${showCost(result.costUsd)}).`,
    );
    // #3970: an all-skipped pass without --force is usually someone trying to
    // heal missing chunk metadata — point at the flag that actually does it.
    const hint = reindexForceHint(result, force);
    if (hint) console.log(hint);
    if (result.failures && result.failures.length > 0) {
      console.log(`\n${result.failures.length} failure(s):`);
      for (const f of result.failures.slice(0, 10)) {
        console.log(`  ${f.slug}: ${f.error}`);
      }
      if (result.failures.length > 10) {
        console.log(`  ... and ${result.failures.length - 10} more`);
      }
    }
  }
}
