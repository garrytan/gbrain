/**
 * v0.28: `gbrain think <question>` CLI.
 *
 * Thin wrapper around runThink + persistSynthesis. Local CLI = remote=false,
 * so --save and --take are honored. Reads ANTHROPIC_API_KEY from the env;
 * degrades to gather-only output with a warning if missing.
 */
import type { BrainEngine } from '../core/engine.ts';
import { runThink, persistSynthesis, stripGapsSection } from '../core/think/index.ts';
import { privateSaveRequested } from '../core/trust/page-write.ts';
import { isThinClient } from '../core/config.ts';
import { tryLoadConfig } from '../cli/safe-config.ts';
import { callRemoteTool, unpackToolResult } from '../core/mcp-client.ts';
import { canonicalLookup } from '../core/model-pricing.ts';
import { embedQueryWithPrefix } from '../core/search/query-prefix.ts';
import { keylessThinkNotice, modelOverrideIgnoredNotice } from '../core/interop-notices.ts';
import { applyCliOpNotices, captureOpNotice } from '../cli/op-notices.ts';
import { exitCliError, writeCliError } from '../cli/cli-error.ts';
import { OperationError, opError } from '../core/ops/contract.ts';

function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  return args[i + 1];
}

function flagPresent(args: string[], name: string): boolean {
  return args.includes(name);
}

/**
 * think's own cost was previously unsurfaced anywhere: not in this CLI's own
 * `--json` output, not in `budget_ledger`, and invisible to a wrapping
 * caller's own token accounting (the LLM call `think` makes is its own,
 * separate API call). Returns undefined when `usage` is absent (no-client/
 * stub paths, or a remote-MCP call that didn't forward it) or when the
 * resolved model has no entry in the canonical pricing table.
 */
export function computeThinkCostUsd(
  usage: { input_tokens: number; output_tokens: number } | undefined,
  modelUsed: string,
): number | undefined {
  if (!usage) return undefined;
  const pricing = canonicalLookup(modelUsed);
  if (!pricing) return undefined;
  return Number(
    ((usage.input_tokens / 1_000_000) * pricing.input
      + (usage.output_tokens / 1_000_000) * pricing.output).toFixed(4),
  );
}

export async function runThinkCli(engine: BrainEngine, args: string[]): Promise<void> {
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    console.log(`Usage: gbrain think "<question>" [options]

Options:
  --anchor <slug>          Pull the entity subgraph around this slug
  --rounds N               Multi-pass synthesis (default 1; gap-driven loop ships in v0.29)
  --save                   Persist a synthesis page under synthesis/<slug>-<date>.md
  --visibility private     With --save: only the brain's owner can read the saved
                           page through gbrain. A --take row stays as readable
                           as its anchor page
  --take                   Append a take row to the anchor page (requires --anchor).
                           Not written when the answer was made from something
                           that page's readers can't see; the answer still prints
  --model <name>           Override the model: provider:model (preferred) or
                           provider/model or a bare alias. An explicit --model that
                           can't be resolved is a hard error (exit 1) — never a
                           silent no-LLM degrade. On a thin client the remote
                           brain answers with its own think model unless its
                           host allows this one (think.remote_models).
  --source <id>            Scope evidence gathering to this source. An unknown
                           or archived source is a hard error (exit 1).
  --since YYYY-MM-DD       Start of temporal window
  --until YYYY-MM-DD       End of temporal window
  --reference-date YYYY-MM-DD
                           Date the question's relative time words ("last month")
                           resolve against (default: today in brain.timezone)
  --with-calibration       Inject the active calibration profile (anti-bias rewrite)
  --calibration-holder <h> Holder whose calibration profile to use (default: self)
  --json                   Output as JSON
  --help                   Show this help

Without --save, the synthesis is printed to stdout and discarded. With --save,
the synthesis page is persisted AND printed. If --save is given but no synthesis
was produced (no LLM available, or empty result), nothing is saved and the command
exits non-zero.

Dates: the reader sees today's date in brain.timezone and each page's content
date; see docs/guides/time-aware-recall.md.

Set ANTHROPIC_API_KEY (or run: gbrain config set anthropic_api_key ...) to run
real synthesis. Without it AND without --save, the gather phase still runs and
prints what would have been the input (exit 0).
`);
    return;
  }

  // Strip flags from positional args.
  // #4508: --source and --calibration-holder were MISSING here — the flag and
  // its value joined the positional question, so `think "q" --source X`
  // echoed `# --source X q` and silently ignored the scope.
  const flagNames = ['--anchor', '--rounds', '--model', '--since', '--until', '--source', '--calibration-holder', '--reference-date', '--visibility'];
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (flagNames.includes(a)) { i++; continue; }
    if (a === '--save' || a === '--take' || a === '--json' || a === '--help' || a === '-h' || a === '--with-calibration') continue;
    positional.push(a);
  }
  const question = positional.join(' ').trim();
  if (!question) {
    console.error('Missing question. Try: gbrain think "What do we know about acme-example?"');
    process.exit(1);
  }

  const json = flagPresent(args, '--json');
  const save = flagPresent(args, '--save');
  const take = flagPresent(args, '--take');
  const anchor = flagValue(args, '--anchor');
  const roundsStr = flagValue(args, '--rounds');
  const rounds = roundsStr ? Math.max(1, parseInt(roundsStr, 10) || 1) : 1;
  const model = flagValue(args, '--model');
  const since = flagValue(args, '--since');
  const until = flagValue(args, '--until');
  const referenceDate = flagValue(args, '--reference-date');
  // v0.36.1.0 (E1, D22) — anti-bias rewrite mode. Off by default (no
  // regression for existing think users). When on, the active calibration
  // profile gets injected per D22 placement (after retrieval, before question).
  const withCalibration = flagPresent(args, '--with-calibration');
  const calibrationHolder = flagValue(args, '--calibration-holder');
  // #4508: parse --source; validated (existence + shape) in the local branch
  // below where a real engine is available.
  const source = flagValue(args, '--source');

  let privatePage: boolean;
  try {
    privatePage = args.map((arg, i) => arg === '--visibility' && privateSaveRequested(args[i + 1] ?? '', arg)).some(Boolean);
    if (privatePage && !save) throw opError('invalid_params', '--visibility private needs --save, because only a saved page has a visibility.', 'Add --save, or leave --visibility out.');
    if (privatePage && isThinClient(tryLoadConfig())) throw opError('invalid_params', 'This machine uses a remote brain, where think saves no page, so --visibility private has nothing to mark.', 'Leave --save and --visibility out, and save the answer with put_page and visibility: private in its frontmatter; or run the command on the brain host.');
  } catch (e) {
    return exitCliError(e, 'think', { json });
  }

  if (take && !anchor) {
    console.error('--take requires --anchor (the take row needs a target page)');
    process.exit(1);
  }

  // v0.31.1 (Issue #734): on thin-client installs, route through MCP. The
  // server's `think` handler intentionally ignores --save and --take for
  // remote callers (operations.ts:1103-1135 trust-boundary gate). Document
  // here loudly so users get a clear warning instead of silent loss.
  let result: any;
  let savedSlug: string | undefined;
  let evidenceInserted = 0;
  // #2556: --take persistence outputs.
  let takeRow: number | null = null;
  let takeRefused: string | null = null;
  let takePath: string | undefined;
  // GST-3612: a managed save or take accepted but still publishing: the answer still prints, then the CLI exits 10 with
  // the receipt and its poll command (the write publishes under that request id). A later refusal still prints every
  // accepted receipt before it exits.
  const pending: OperationError[] = [];
  const deferPending = (e: unknown): null => {
    if (e instanceof OperationError && e.code === 'write_pending') { pending.push(e); return null; }
    throw e;
  };
  const reportPending = (receipts: OperationError[]) => { for (const p of receipts) writeCliError(p, 'think', { json: false }); };
  const cfg = tryLoadConfig();
  if (isThinClient(cfg)) {
    if (save || take) {
      console.error(
        '[thin-client] --save and --take are server-gated for remote callers ' +
        '(trust-boundary policy). Run on the host or use the MCP `think` tool ' +
        'with the `viaSubagent` context if you need persistence.',
      );
    }
    if (source !== undefined) {
      // #4508: the remote `think` op scopes by the server's session/auth, not
      // a per-call param — say so instead of silently dropping the flag.
      console.error(
        '[thin-client] --source is scoped by the remote server (session/auth) ' +
        'and cannot be overridden per call — the flag is not forwarded.',
      );
    }
    const raw = await callRemoteTool(cfg!, 'think', {
      question, anchor, rounds, model, since, until,
      ...(referenceDate ? { reference_date: referenceDate } : {}),
      // save/take intentionally NOT forwarded — server would ignore them;
      // we surface the intent above so users know what they lose.
    }, { timeoutMs: 180_000 });
    result = unpackToolResult<any>(raw);
  } else {
    try {
      // #4508: validate --source before the gather runs — an unknown or
      // archived source is a hard exit 1 (SourceTargetError message names
      // it), never a silent full-brain gather.
      // #4652: without --source, resolve the SAME default scope `gbrain
      // search` gets from makeContext (6-tier chain + the federated set for
      // ambient tiers) — think used to hand runThink no scope at all, so the
      // gather spanned every source, including ones registered --no-federated.
      // Mirrors cli.ts makeContext: an explicit / ambient target that fails
      // to resolve throws; only a structural pre-init failure (no sources
      // table) keeps the legacy unscoped gather.
      let sourceId: string | undefined;
      let allowedSources: string[] | undefined;
      const { resolveSourceWithTier, localFederatedSourceIds, ALL_SOURCES } =
        await import('../core/source-resolver.ts');
      const { isMissingSchemaObject } = await import('../core/utils.ts');
      try {
        const resolved = await resolveSourceWithTier(engine, source ?? null);
        // __all__ spans the brain; runThink has no sentinel handling of its
        // own, so a literal '__all__' sourceId would gather nothing.
        sourceId = resolved.source_id === ALL_SOURCES ? undefined : resolved.source_id;
        allowedSources = await localFederatedSourceIds(engine, resolved.source_id, resolved.tier);
      } catch (err) {
        // Only the structural pre-init failure (no sources table) keeps the
        // legacy unscoped gather; every other resolver error — an unknown
        // ambient source, a connection failure, a genuine bug — propagates.
        if (source !== undefined || !isMissingSchemaObject(err, 'table', 'sources')) throw err;
      }
      result = await runThink(engine, {
        question, anchor, rounds, save, take, model, since, until,
        ...(referenceDate ? { referenceDate } : {}),
        // Fail-closed trust: local CLI must say so explicitly, or trajectory
        // injection degrades to visibility='world' rows.
        remote: false,
        // #3734: activate takes' vector retrieval arm for CLI think.
        embedQuestion: (q) => embedQueryWithPrefix(engine, q),
        // #4508/#4652: thread the validated scope (RunThinkOpts.sourceId /
        // allowedSources — the array wins inside runGather, same as search).
        ...(sourceId ? { sourceId } : {}),
        ...(allowedSources ? { allowedSources } : {}),
        // #1698: explicit --model → hard error on an unresolvable model (no silent
        // degrade to the no-LLM stub). Omitting --model keeps the graceful default path.
        modelExplicit: !!model,
        // v0.36.1.0 (E1) — opt-in anti-bias rewrite. Falls back to baseline
        // think when no profile exists, with NO_CALIBRATION_PROFILE warning.
        withCalibration,
        ...(calibrationHolder ? { calibrationHolder } : {}),
        // Local CLI: no MCP allow-list filter — operator owns the brain.
      });

      // Persist if --save (the runThink path doesn't auto-persist; CLI does it explicitly)
      if (save) {
        const persisted = await persistSynthesis(engine, result, { sourceId, allowedSources, ...(privatePage ? { private: true } : {}) }).catch(deferPending);
        savedSlug = persisted?.slug || undefined;  // '' = persist-skip signal (#10)
        evidenceInserted = persisted?.evidenceInserted ?? 0;
        for (const w of persisted?.warnings ?? []) result.warnings.push(w);
        // #1698 (F2): --save requested but no synthesis was produced (no LLM, empty,
        // or malformed) → exit non-zero. Saving nothing with exit 0 when the user
        // explicitly asked to save is itself a silent failure.
        if (persisted && !persisted.slug) {
          console.error(
            'think: --save requested but no synthesis was produced (no LLM available ' +
            'or empty result) — nothing saved.',
          );
          reportPending(pending);
          process.exit(1);
        }
      }

      // #2556: --take was documented (and parsed) since v0.28 but never
      // executed — runThink ignored opts.take entirely. Persist md-first
      // through the canonical takes write-through; a refusal (no repo, empty
      // answer, failed synthesis, write error) exits non-zero (same F2
      // posture as --save: the user explicitly asked for a persist).
      if (take && anchor) {
        const { persistTakeFromSynthesis } = await import('../core/think/persist-take.ts');
        const persisted = await persistTakeFromSynthesis(engine, result, { anchor, ...(sourceId ? { sourceId } : {}) }).catch(deferPending);
        takeRow = persisted?.take_row ?? null;
        takePath = persisted?.path;
        for (const w of persisted?.warnings ?? []) result.warnings.push(w);
        // The answer is made and paid for: it prints first, then the reason (failTake).
        if (persisted && persisted.take_row === null) {
          takeRefused = `think: --take requested but no take row was appended (${persisted.warnings.join(', ') || 'unknown reason'}).`;
        }
      }
    } catch (e) {
      // #1698: an unresolvable explicit --model throws here. Clean non-zero exit
      // with the actionable message, not a stack trace.
      console.error((e as Error).message);
      reportPending(pending);
      process.exit(1);
    }
  }

  const costUsd = computeThinkCostUsd(
    (result as { usage?: { input_tokens: number; output_tokens: number } }).usage,
    result.modelUsed,
  );

  // F8: keyless-by-design output carries its explanation as an info notice.
  if (result.synthesis_status === 'no_llm') captureOpNotice(keylessThinkNotice());
  const ignoredModel = /^MODEL_OVERRIDE_IGNORED:(not_allowed|unusable)$/.exec((result.warnings as string[] | undefined)?.find(w => w.startsWith('MODEL_OVERRIDE_IGNORED:')) ?? '');
  if (ignoredModel) captureOpNotice(modelOverrideIgnoredNotice(ignoredModel[1] as 'not_allowed' | 'unusable'));
  const { persist_base: _persistBase, ...visible } = result;
  const { result: jsonDoc, stderr: noticeText } = applyCliOpNotices({
    ...visible,
    cost_usd: costUsd ?? null,
    saved_slug: savedSlug ?? null,
    evidence_inserted: evidenceInserted,
    take_row: takeRow,
  }, json, { op: 'think', retrieval: null });
  const failTake = () => {
    if (takeRefused === null) return;
    console.error(takeRefused);
    reportPending(pending);
    process.exit(1);
  };
  if (json) {
    if (takeRefused !== null) console.log(JSON.stringify(jsonDoc, null, 2));
    failTake();
    reportPending(pending.slice(0, -1));
    if (pending.length) process.exit(writeCliError(pending.at(-1), 'think', { json: true, extra: jsonDoc as Record<string, unknown> }));
    console.log(JSON.stringify(jsonDoc, null, 2));
    return;
  }
  if (noticeText) process.stderr.write(noticeText);

  // Human-readable output
  console.log(`# ${question}\n`);
  console.log(stripGapsSection(result.answer));
  console.log('');
  if (result.gaps.length > 0) {
    console.log('## Gaps');
    for (const g of result.gaps) console.log(`- ${g}`);
    console.log('');
  }
  console.log('---');
  const costSuffix = costUsd !== undefined ? ` | Cost: $${costUsd.toFixed(4)}` : '';
  const fallbackNote = result.requested_model ? ` (fallback from ${result.requested_model}${result.fallback_reason ? `: ${result.fallback_reason}` : ''})` : '';
  console.log(`Model: ${result.modelUsed}${fallbackNote} | Pages: ${result.pagesGathered} | Takes: ${result.takesGathered} | Graph: ${result.graphHits} | Citations: ${result.citations.length}${costSuffix}`);
  if (savedSlug) {
    console.log(`Saved: ${savedSlug} (${evidenceInserted} evidence rows)`);
  }
  if (takeRow !== null) {
    console.log(`Take: row ${takeRow} appended to ${anchor}${takePath ? ` (${takePath})` : ''}`);
  }
  if (result.warnings.length > 0) {
    console.error(`Warnings: ${result.warnings.join(', ')}`);
  }
  failTake();
  reportPending(pending.slice(0, -1));
  if (pending.length) exitCliError(pending.at(-1), 'think', { json: false });
}
