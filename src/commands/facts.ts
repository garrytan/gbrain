/**
 * `gbrain facts relink` (#5836): link facts saved without an entity to the
 * entity they are about. Trusted local CLI only; the work lives in
 * src/core/facts/relink.ts and src/core/facts/relink-publish.ts.
 */
import type { BrainEngine } from '../core/engine.ts';
import type { GBrainConfig } from '../core/config.ts';
import { RELINK_DEFAULT_LIMIT, RELINK_DEFAULT_MAX_USD, runFactsRelink, type RelinkOptions, type RelinkReport } from '../core/facts/relink.ts';
import { NON_NAME_TOKENS_ENV_VAR, parseNonNameTokens } from '../core/facts/subject-infer.ts';
import { RELINK_REASONS, type RelinkReason } from '../core/facts/relink-reasons.ts';
import { CONVERSATION_RELINK_PAGES, runConversationRelink, type ConversationRelinkReport } from '../core/facts/conversation-relink.ts';
import { pricingSetCommand } from '../core/budget/no-pricing.ts';
import { CATCH_UP_DEFAULT_LIMIT, CATCH_UP_DEFAULT_MAX_USD, runFactsCatchUp, type CatchUpOptions, type CatchUpReport } from '../core/facts/catch-up.ts';
import { runOwnerFactRelink, runOwnerMoveEntity } from '../core/facts/owner-relink.ts';
import { shellQuote } from '../core/agent-output.ts';
import { DEFAULT_MAX_RESUBMITS, FACTS_ABSORB_RETRY_MAX_KEY, factsRetryDeadCommand, readDeadFactsAbsorbRetry, updateDeadFactsAbsorbKeys } from '../core/facts/dead-absorb-retry.ts';
import { formatStrandedRecoveryReport, recoverStrandedFactsAbsorb } from '../core/facts/stranded-recovery.ts';

export function factsHelpText(): string {
  return `Usage: gbrain facts <subcommand>

Subcommands:
  relink      Link facts saved without an entity to the person, company or
              project they are about, onto that entity page's ## Facts fence.
  retry-dead  Show or reset the retry set of dead page-write facts-absorb jobs.
  catch-up    Make the facts that were skipped while extraction was off.

gbrain facts catch-up [--source <id>] [--since <ISO date>] [--limit <n>] [--json]
gbrain facts catch-up --apply [--max-usd <n>] [same flags]
  Without --apply it only counts: how many pages, why their facts are missing
  and what they would cost. It takes pages recorded as skipped because
  extraction was off, a conversation was excluded or a write had no authority,
  and with --since also pages changed on or after that date that have no
  record. Up to --limit pages a run (default ${CATCH_UP_DEFAULT_LIMIT}). A paid run
  stops at --max-usd (default $${CATCH_UP_DEFAULT_MAX_USD}). The estimate names the model that will run and
  uses its price. Excluded conversations are
  never sent. Saved sessions are not listed here: the maintenance sweep reads
  the waiting ones once extraction is on, under the same exclusions.

gbrain facts relink [flags]
  --source <id>          Source to repair (default: the resolved source)
  --dry-run              Show what would link; writes nothing, calls no model
  --limit <n>            Facts to examine this run (default ${RELINK_DEFAULT_LIMIT})
  --after-id <n>         Start after this fact id (the printed continuation point)
  --since <ISO date>     Only facts created on or after this date
  --no-llm               Free tiers only (recorded page, unique entity mention)
  --max-usd <n|off>      Cap for the model tier (default ${RELINK_DEFAULT_MAX_USD.toFixed(2)}); alias --max-cost-usd
  --retry-model          Ask the model again about facts it already judged
  --include-private      Also send private facts to the model tier
  --no-conflict-queue    Do not queue linked facts for the conflict sweep
  --examples <n>         Example facts per outcome (default 3)
  --json                 Machine-readable report (schema_version ${1})

gbrain facts relink --conversation [--unbacked] [--source <id>] [--slugs <a,b>] [--dry-run] [--json]
  Link the conversation extractor's facts saved without an entity (plain
  relink never examines them), free only: a fact naming exactly one entity
  page in full is linked, one write per page. Without --slugs, the
  ${CONVERSATION_RELINK_PAGES} pages with the most untried unlinked facts. Facts it cannot
  resolve are recorded, and the report prints the paid re-extraction for
  their pages. --unbacked moves facts saved under a name tag (a full name
  with no page, facts.unbacked_entity_keys) onto the page that name now
  resolves to (exact slug, unique basename, unique alias or the same name);
  preview with --dry-run first.

gbrain facts relink --owner [--source <id>] [--slugs <a,b>] [--limit <n>] [--apply] [--json]
  Preview-first repair for conversation facts left unlinked with "speaker
  unknown" before speaker_owner existed. Links only rows whose page now carries
  a trusted speaker_owner marker and proves the row's window (no model call,
  $0); rows whose owner subject came only from mention inference stay unlinked
  and list the paid re-extraction preview. Applies only with --apply.

gbrain facts relink --owner --move-entity [--source <id>] [--from <slug>] [--limit <n>] [--apply --expect <hash>] [--json]
  Preview-first move of active derived conversation facts off a prior or
  alternate owner entity onto the current owner entity after an owner-page flip
  (reported by gbrain doctor --only owner_identity). Applies only with
  --apply --expect <hash>.

Relink never creates pages and never supersedes a fact. Exact duplicates are
retired (expired, kept in history). Linked facts are queued for the System One
conflict sweep when that slot is on. Free tiers cost nothing; the model tier
uses facts.extraction_model and stops at --max-usd.

gbrain facts retry-dead [--list] [--json]
gbrain facts retry-dead --dry-run [--source <id>] [--json]
gbrain facts retry-dead --apply [--source <id>] [--json]
gbrain facts retry-dead --reset <key>|--all [--json]
gbrain facts retry-dead --clear <key>|--all [--json]
  A put_page's facts-absorb job that died on a provider or configuration
  failure is re-submitted by the next maintenance pass (the facts_drain
  phase) once extraction is servable again, at most
  ${FACTS_ABSORB_RETRY_MAX_KEY} times per job (default ${DEFAULT_MAX_RESUBMITS}; 0 disables) and at most
  once an hour. --list shows the set: pending, exhausted (at the limit),
  cleared and not retryable (a deterministic failure). --reset lets the next
  pass re-submit a key again (naming a not-retryable job's key, after its
  cause is fixed, adds it); --clear stops re-submitting a key. Keys are the
  jobs' idempotency keys (facts-absorb:write:<request id>). Each re-submitted
  job is one paid extraction call when it runs.`;
}

interface ParsedArgs { opts: Omit<RelinkOptions, 'config'>; json: boolean; error?: string }

function parseRelinkArgs(args: string[], sourceId: string): ParsedArgs {
  const envTokens = [...parseNonNameTokens(process.env[NON_NAME_TOKENS_ENV_VAR])];
  const opts: Omit<RelinkOptions, 'config'> = { sourceId, maxUsd: RELINK_DEFAULT_MAX_USD, ...(envTokens.length ? { nonNameTokens: envTokens } : {}) };
  let json = false;
  const value = (i: number, flag: string): string => {
    const v = args[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} requires a value`);
    return v;
  };
  try {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === '--json') json = true;
      else if (a === '--dry-run') opts.dryRun = true;
      else if (a === '--no-llm') opts.llm = false;
      else if (a === '--retry-model') opts.retryModel = true;
      else if (a === '--include-private') opts.includePrivate = true;
      else if (a === '--no-conflict-queue') opts.conflictQueue = false;
      else if (a === '--source') { opts.sourceId = value(i, a); i++; }
      else if (a === '--limit' || a === '--after-id' || a === '--examples') {
        const n = Number(value(i, a));
        if (!Number.isSafeInteger(n) || n < (a === '--after-id' || a === '--examples' ? 0 : 1)) throw new Error(`${a} must be a whole number`);
        if (a === '--limit') opts.limit = n; else if (a === '--after-id') opts.afterId = n; else opts.examples = n;
        i++;
      } else if (a === '--since') {
        const raw = value(i, a);
        const d = new Date(raw);
        if (!/^\d{4}-\d{2}-\d{2}/.test(raw) || Number.isNaN(d.getTime())) throw new Error('--since takes an ISO 8601 date (e.g. 2026-09-01); use --after-id for a fact id');
        opts.since = d;
        i++;
      } else if (a === '--max-usd' || a === '--max-cost-usd') {
        const raw = value(i, a);
        if (/^(off|unlimited|none)$/i.test(raw)) opts.maxUsd = null;
        else {
          const n = Number(raw);
          if (!Number.isFinite(n) || n < 0) throw new Error(`${a} takes a dollar amount or off`);
          opts.maxUsd = n;
        }
        i++;
      } else throw new Error(`unknown flag ${a}`);
    }
  } catch (err) {
    return { opts, json, error: err instanceof Error ? err.message : String(err) };
  }
  return { opts, json };
}

function continuation(report: RelinkReport, args: string[]): string | null {
  if (!report.has_more || report.next_after_id === null) return null;
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--after-id') { i++; continue; }
    kept.push(args[i]!);
  }
  return `gbrain facts relink ${[...kept, '--after-id', String(report.next_after_id)].join(' ')}`;
}

export function formatRelinkReport(report: RelinkReport, args: string[]): string {
  const lines: string[] = [];
  const t = report.linked_by_tier;
  lines.push(`${report.dry_run ? 'DRY RUN: would link' : 'Linked'} ${report.linked} of ${report.scanned} unlinked fact(s) in source ${report.source_id}` +
    ` (page ${t.page}, mention ${t.mention}, model ${t.model}); ${report.deduped} exact duplicate(s) retired.`);
  if (!report.dry_run && report.linked) {
    lines.push(`Conflict sweep: ${report.queued_for_conflict} queued, ${report.eligible_for_conflict} eligible (have an embedding).`);
  }
  if (report.provider) {
    const cost = report.estimated_model_cost_usd == null ? 'unknown price' : `est. $${report.estimated_model_cost_usd.toFixed(4)}`;
    lines.push(`Model tier: ${report.facts_sent_to_model} fact(s) ${report.dry_run ? 'would go' : 'sent'} to ${report.provider} (${cost}` +
      `${report.dry_run ? '' : `, spent $${report.spend_usd.toFixed(4)}`}).` +
      (report.private_excluded_from_model ? ` ${report.private_excluded_from_model} private fact(s) held back (--include-private).` : ''));
  }
  const skipped = Object.entries(report.skipped) as Array<[RelinkReason, number]>;
  if (skipped.length) {
    lines.push('Not linked:');
    for (const [reason, n] of skipped.sort((a, b) => b[1] - a[1])) lines.push(`  ${reason}: ${n}. ${RELINK_REASONS[reason].fix}`);
  }
  if (report.fence_owned) lines.push(`  fence_owned: ${report.fence_owned} (not examined). ${RELINK_REASONS.fence_owned.fix}`);
  if (report.model_diagnostics?.length) {
    lines.push(`Model diagnostics (first ${report.model_diagnostics.length} batch issue(s)):`);
    for (const d of report.model_diagnostics) {
      const tokens = d.reasoning_tokens !== undefined ? `${d.output_tokens} (reasoning ${d.reasoning_tokens})` : String(d.output_tokens);
      const retryTag = d.retried ? ', retried' : '';
      const preview = d.snippet ? `, preview: ${JSON.stringify(d.snippet)}` : '';
      lines.push(`  ${d.kind}: stop_reason=${d.stop_reason}, output_tokens=${tokens}, max_tokens=${d.max_tokens}, response_chars=${d.response_chars}${retryTag}${preview}`);
    }
  }
  if (report.vetoed_tokens?.length) {
    const top = report.vetoed_tokens.slice(0, 10).map(v => `${v.token} (${v.count})`).join(', ');
    lines.push(`Top vetoed tokens: ${top}`);
  }
  for (const [outcome, list] of Object.entries(report.examples)) {
    lines.push(`Examples (${outcome}):`);
    for (const e of list) lines.push(`  #${e.id} ${e.fact}${e.target ? ` -> ${e.target}` : ''}${e.vetoed_by?.length ? ` [vetoed by: ${e.vetoed_by.join(', ')}]` : ''}`);
  }
  if (report.stopped) lines.push(`Stopped early: ${report.stopped}.`);
  const next = continuation(report, args);
  if (next) lines.push(`More unlinked facts remain. Continue with:\n  ${next}`);
  else if (report.dry_run && report.linked) lines.push(`Apply with:\n  gbrain facts relink ${args.filter(a => a !== '--dry-run').join(' ')}`.trimEnd());
  return lines.join('\n');
}

export function formatConversationRelinkReport(r: ConversationRelinkReport, args: string[]): string {
  const lines = [`${r.dry_run ? 'DRY RUN: would link' : 'Linked'} ${r.linked} conversation fact(s) on ${r.pages.length} page(s) in source ${r.source_id}`
    + ` (${r.unbacked ? 'name tags moved onto their page' : 'mention tier'}, no model call); ${r.unresolved} ${r.unbacked ? 'still under a name tag with no page' : 'unresolved'}`
    + `${r.changed ? `; ${r.changed} changed before the write (run again)` : ''}.`];
  if (r.not_user_attributed) lines.push(`  not_user_attributed: ${r.not_user_attributed}. ${RELINK_REASONS.not_user_attributed.fix}`);
  for (const p of r.pages) lines.push(`  ${p.slug}: ${p.linked} linked, ${p.unresolved} unresolved`);
  if (r.dry_run && r.linked) lines.push(`Apply with:\n  gbrain facts relink ${args.filter(a => a !== '--dry-run').join(' ')}`);
  if (r.reextract_slugs.length) {
    const base = `gbrain extract-conversation-facts --source-id ${r.source_id} --slugs ${r.reextract_slugs.join(',')} --force`;
    lines.push(`No entity could be proven for ${r.unresolved} fact(s). Re-extraction calls the fact model again (paid); preview, then run with the amount the user approves:\n  ${base} --dry-run\n  ${base} --max-cost-usd <N>`);
  }
  return lines.join('\n');
}

/** `--conversation` flags: --unbacked, --source, --slugs, --dry-run, --json; anything else is a usage error. */
async function runConversation(engine: BrainEngine, args: string[], config: GBrainConfig, sourceId: string): Promise<number> {
  const opts: { sourceId: string; slugs?: string[]; dryRun?: boolean; unbacked?: boolean } = { sourceId };
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const v = args[i + 1];
    if (a === '--conversation') continue;
    if (a === '--json') json = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--unbacked') opts.unbacked = true;
    else if ((a === '--source' || a === '--slugs') && v !== undefined && !v.startsWith('--')) {
      if (a === '--source') opts.sourceId = v; else opts.slugs = v.split(',').map(s => s.trim()).filter(Boolean);
      i++;
    } else {
      console.error(`gbrain facts relink --conversation: ${a === '--source' || a === '--slugs' ? `${a} requires a value` : `unknown flag ${a} (takes --unbacked, --source, --slugs, --dry-run, --json)`}`);
      return 1;
    }
  }
  const report = await runConversationRelink(engine, config, opts);
  console.log(json ? JSON.stringify(report, null, 2) : formatConversationRelinkReport(report, args));
  return 0;
}

function quoteArgv(argv: readonly string[]): string {
  return shellQuote(argv);
}

export function formatOwnerRelinkReport(r: Awaited<ReturnType<typeof runOwnerFactRelink>>): string {
  const lines = [
    r.dry_run
      ? `Preview: ${r.eligible} owner fact(s) in source ${r.source_id} can be linked to ${r.to_entity} (estimated spend: $${r.estimated_spend_usd.toFixed(2)}).`
      : `Linked ${r.linked} owner fact(s) to ${r.to_entity} in source ${r.source_id}${r.changed ? ` (${r.changed} changed before write; run again)` : ''}.`,
  ];
  const skipped = Object.entries(r.skipped).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  if (skipped.length) {
    lines.push('Skipped:');
    for (const [reason, count] of skipped) lines.push(`  ${reason}: ${count}`);
  }
  if (r.dry_run && r.eligible > 0) lines.push(`Apply with:\n  ${quoteArgv(r.apply_argv)}`);
  if (r.reextract_slugs.length && r.paid_reextract_preview_argv) {
    lines.push(`Owner-mention rows need re-extraction (paid); preview first:\n  ${quoteArgv(r.paid_reextract_preview_argv)}`);
  }
  return lines.join('\n');
}

export function formatOwnerMoveReport(r: Awaited<ReturnType<typeof runOwnerMoveEntity>>): string {
  const from = r.from_entities.length ? r.from_entities.join(', ') : 'none';
  const lines = [
    r.dry_run
      ? `Preview: ${r.eligible} owner fact(s) in source ${r.source_id} can move from ${from} to ${r.to_entity} (estimated spend: $${r.estimated_spend_usd.toFixed(2)}).`
      : `Moved ${r.moved} owner fact(s) to ${r.to_entity} in source ${r.source_id}${r.changed ? ` (${r.changed} changed before write; preview again)` : ''}.`,
  ];
  if (r.advance_empty_record && r.dry_run) {
    lines.push(`No active derived owner facts remain on ${from}; applying advances the recorded owner entity to ${r.to_entity}.`);
  }
  if (r.excluded_fenced || r.excluded_non_conversation) {
    lines.push(`Not moved (out of scope): ${r.excluded_fenced} fenced, ${r.excluded_non_conversation} non-conversation.`);
  }
  if (r.slot_collisions) lines.push(`Duplicate claim slots that will collapse on move: ${r.slot_collisions}.`);
  const skipped = Object.entries(r.skipped).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  if (skipped.length) {
    lines.push('Skipped:');
    for (const [reason, count] of skipped) lines.push(`  ${reason}: ${count}`);
  }
  if (r.dry_run) {
    lines.push(`Preview hash: ${r.preview_hash}`);
    if (r.eligible > 0 || r.advance_empty_record) {
      lines.push(`Apply with:\n  ${quoteArgv(r.apply_argv)}`);
      if (r.has_more) lines.push('More facts remain after this batch; preview again after applying.');
    }
  }
  return lines.join('\n');
}

/** GST-3216 `--owner` (and `--move-entity`): preview-first owner fact relink and entity-flip move. */
async function runOwner(engine: BrainEngine, args: string[], config: GBrainConfig, sourceId: string, brainFlag?: string): Promise<number> {
  let targetSource = sourceId;
  let slugs: string[] | undefined;
  let from: string | undefined;
  let limit: number | undefined;
  let moveEntity = false;
  let apply = false;
  let dryRunFlag = false;
  let expect: string | undefined;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const v = args[i + 1];
    if (a === '--owner') continue;
    if (a === '--json') json = true;
    else if (a === '--move-entity') moveEntity = true;
    else if (a === '--apply') apply = true;
    else if (a === '--dry-run') dryRunFlag = true;
    else if (a === '--source' || a === '--slugs' || a === '--from' || a === '--limit' || a === '--expect') {
      if (v === undefined || v.startsWith('--')) {
        console.error(`gbrain facts relink --owner: ${a} requires a value`);
        return 1;
      }
      if (a === '--source') targetSource = v;
      else if (a === '--slugs') slugs = v.split(',').map(s => s.trim()).filter(Boolean);
      else if (a === '--from') from = v;
      else if (a === '--expect') expect = v;
      else {
        const parsed = Number(v);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
          console.error(`gbrain facts relink --owner: --limit must be a positive whole number (got ${v})`);
          return 1;
        }
        limit = parsed;
      }
      i++;
    } else {
      console.error(`gbrain facts relink --owner: unknown flag ${a} (takes --move-entity, --source, --slugs, --from, --limit, --dry-run, --apply, --expect, --json)`);
      return 1;
    }
  }
  if (apply && dryRunFlag) {
    console.error('gbrain facts relink --owner: pass either --dry-run or --apply, not both.');
    return 1;
  }
  if (moveEntity) {
    if (slugs) {
      console.error('gbrain facts relink --owner --move-entity: --slugs is not supported with --move-entity (use --from and --limit).');
      return 1;
    }
    if (!apply && expect) {
      console.error('gbrain facts relink --owner --move-entity: --expect requires --apply.');
      return 1;
    }
    const report = await runOwnerMoveEntity(engine, config, { sourceId: targetSource, from, limit, apply, expect, brainFlag });
    console.log(json ? JSON.stringify(report, null, 2) : formatOwnerMoveReport(report));
    return 0;
  }
  if (from || expect) {
    console.error('gbrain facts relink --owner: --from and --expect are only valid with --move-entity.');
    return 1;
  }
  const report = await runOwnerFactRelink(engine, config, { sourceId: targetSource, slugs, limit, apply, brainFlag });
  console.log(json ? JSON.stringify(report, null, 2) : formatOwnerRelinkReport(report));
  return 0;
}

interface ParsedRetryDeadArgs {
  mode: 'list' | 'dry-run' | 'apply' | 'reset' | 'clear';
  json: boolean;
  sourceFilter?: string;
  target?: string;
  all: boolean;
  error?: string;
}

function parseRetryDeadArgs(args: string[]): ParsedRetryDeadArgs {
  let mode: ParsedRetryDeadArgs['mode'] | null = null;
  let json = false;
  let all = false;
  let sourceFilter: string | undefined;
  let target: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--json') { json = true; continue; }
    if (a === '--all') { all = true; continue; }
    if (a === '--dry-run' || a === '--apply' || a === '--list') {
      const next: ParsedRetryDeadArgs['mode'] = a === '--dry-run' ? 'dry-run' : a === '--apply' ? 'apply' : 'list';
      if (mode !== null && mode !== next) return { mode: 'list', json, all, error: 'pass only one of --dry-run, --apply, --list, --reset, or --clear.' };
      mode = next;
      continue;
    }
    if (a === '--reset' || a === '--clear') {
      const next: ParsedRetryDeadArgs['mode'] = a === '--reset' ? 'reset' : 'clear';
      if (mode !== null && mode !== next) return { mode: 'list', json, all, error: 'pass only one of --dry-run, --apply, --list, --reset, or --clear.' };
      mode = next;
      if (args[i + 1] && !args[i + 1]!.startsWith('--')) target = args[++i];
      continue;
    }
    if (a === '--source') {
      if (sourceFilter !== undefined) return { mode: 'list', json, all, error: '--source may only be passed once.' };
      const v = args[i + 1];
      if (!v || v.startsWith('--')) return { mode: 'list', json, all, error: '--source requires a value.' };
      sourceFilter = v;
      i++;
      continue;
    }
    return {
      mode: 'list',
      json,
      all,
      error: a.startsWith('-')
        ? `unknown flag ${a} (takes --dry-run, --apply, --list, --reset, --clear, --source, --all, --json)`
        : `unexpected argument ${a}`,
    };
  }
  const resolved: ParsedRetryDeadArgs['mode'] = mode ?? 'list';
  if (all && resolved !== 'reset' && resolved !== 'clear') {
    return { mode: resolved, json, all, error: '--all is only valid with --reset or --clear.' };
  }
  if ((resolved === 'reset' || resolved === 'clear') && all && target) {
    return { mode: resolved, json, all, error: `pass either a key or --all with --${resolved}, not both.` };
  }
  return { mode: resolved, json, sourceFilter, target, all };
}

/** C-9 + GST-6991: dead facts-absorb retry set and revision-checked stranded recovery. Exit 1 on a usage error. */
async function runRetryDead(engine: BrainEngine, args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { console.log(factsHelpText()); return 0; }
  const parsed = parseRetryDeadArgs(args);
  if (parsed.error) { console.error(`gbrain facts retry-dead: ${parsed.error}`); return 1; }
  const { mode, json, sourceFilter, target, all } = parsed;
  if (mode === 'dry-run' || mode === 'apply') {
    const report = await recoverStrandedFactsAbsorb(engine, { dryRun: mode === 'dry-run', sourceId: sourceFilter });
    console.log(json ? JSON.stringify(report, null, 2) : formatStrandedRecoveryReport(report));
    return 0;
  }
  const action = mode === 'reset' ? 'reset' : mode === 'clear' ? 'clear' : null;
  if (!action) {
    const status = await readDeadFactsAbsorbRetry(engine);
    if (json) { console.log(JSON.stringify(status, null, 2)); return 0; }
    console.log(`Dead facts-absorb retry set (limit ${status.max_resubmits} re-submit(s) per job${status.max_resubmits === 0 ? ', disabled' : ''}):`);
    console.log(`  pending ${status.pending}, exhausted ${status.exhausted.length}, cleared ${status.cleared}, not retryable ${status.not_retryable.length}${status.waiting_on ? ` (waiting on ${status.waiting_on})` : ''}`);
    for (const e of status.exhausted) console.log(`  exhausted  job ${e.job_id} ${e.slug ?? ''} after ${e.resubmits} re-submit(s); reset: ${factsRetryDeadCommand('--reset', e.key)}`);
    for (const e of status.not_retryable.slice(0, 20)) console.log(`  not retryable  job ${e.job_id} ${e.slug ?? ''}: fix the cause in its error (gbrain jobs get ${e.job_id}), then gbrain jobs retry ${e.job_id}`);
    return 0;
  }
  if (!all && (!target || target.startsWith('--'))) { console.error(`gbrain facts retry-dead --${action} needs a key (facts-absorb:write:<request id>) or --all; gbrain facts retry-dead --list shows them.`); return 1; }
  const changed = await updateDeadFactsAbsorbKeys(engine, action, all ? 'all' : [target!]);
  if (json) console.log(JSON.stringify({ status: action, keys: changed }, null, 2));
  else if (changed.length === 0) console.log(`No dead facts-absorb job matches ${all ? '--all' : target}; gbrain facts retry-dead --list shows the set.`);
  else console.log(action === 'reset'
    ? `Reset ${changed.length} key(s); the next maintenance pass may re-submit them (one paid extraction call each).`
    : `Cleared ${changed.length} key(s); they stay dead and are not re-submitted again.`);
  return 0;
}

const CATCH_UP_WHY: Record<string, string> = {
  extraction_disabled: 'extraction was off', excluded_conversation: 'excluded then, not any more', missing_write_authority: 'no write authority',
  stale_write_authority: 'write authority out of date', catch_up_stopped: 'an earlier catch-up ran out of budget', changed_since: 'changed since the date, no record',
};

export function formatCatchUpReport(r: CatchUpReport, args: string[]): string {
  const cost = r.estimated_usd === null ? `but no price is known for ${r.model}; register it before a paid run: ${pricingSetCommand(r.model, 'chat')}` : `at most about $${r.estimated_usd.toFixed(2)} on ${r.model}`;
  const total = r.pages + r.conversations;
  const lines = [r.applied
    ? `Made facts from ${r.done} of ${total} page(s) in source ${r.source_id}: ${r.facts_inserted} new fact(s), $${r.spent_usd.toFixed(4)} spent.`
    : `${total} page(s) in source ${r.source_id} can be caught up (${r.pages} note(s), meeting(s) and message(s); ${r.conversations} conversation page(s)), ${cost}. Nothing was sent.`];
  for (const [reason, n] of Object.entries(r.by_reason).sort((a, b) => b[1] - a[1])) lines.push(`  ${n}: ${CATCH_UP_WHY[reason] ?? reason}`);
  if (r.excluded) lines.push(`${r.excluded} excluded conversation(s) ${r.applied ? 'were' : 'are'} left out.`);
  if (r.origin_not_recorded) lines.push(`${r.origin_not_recorded} note(s) don't say what they were made from. If one was made from an excluded conversation, gbrain can't tell.`);
  for (const f of r.failed) lines.push(`  failed ${f.slug}: ${f.error}`);
  if (r.stopped) lines.push(`Stopped at the limit of $${r.limit_usd}; run the same command again for the rest, or raise --max-usd.`);
  if (!r.applied && total) lines.push(`Run it with the amount the user approves:\n  gbrain facts catch-up ${[...args.filter(a => a !== '--json'), '--apply', '--max-usd', '<N>'].join(' ')}`);
  if (r.has_more) lines.push('More pages remain after this run; repeat the command, or raise --limit.');
  return lines.join('\n');
}

async function runCatchUp(engine: BrainEngine, args: string[], sourceId: string): Promise<number> {
  const opts: CatchUpOptions = { sourceId };
  let json = false;
  try {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === '--json') { json = true; continue; }
      if (a === '--apply') { opts.apply = true; continue; }
      if (!['--source', '--since', '--limit', '--max-usd'].includes(a)) throw new Error(`unknown flag ${a}`);
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} requires a value`);
      if (a === '--source') opts.sourceId = v;
      else if (a === '--since') {
        opts.since = new Date(v);
        if (!/^\d{4}-\d{2}-\d{2}/.test(v) || Number.isNaN(opts.since.getTime())) throw new Error('--since takes an ISO 8601 date, for example 2026-12-01');
      } else {
        const n = Number(v);
        if (a === '--limit' ? !Number.isSafeInteger(n) || n < 1 : !(Number.isFinite(n) && n > 0)) throw new Error(`${a} takes a ${a === '--limit' ? 'positive whole number' : 'dollar amount above 0'}`);
        if (a === '--limit') opts.limit = n; else opts.maxUsd = n;
      }
    }
  } catch (err) {
    console.error(`gbrain facts catch-up: ${(err as Error).message}`);
    return 1;
  }
  const report = await runFactsCatchUp(engine, opts);
  console.log(json ? JSON.stringify(report, null, 2) : formatCatchUpReport(report, args));
  return 0;
}

/** Exit code: 0 for complete and partial runs (limit or budget), 1 for usage errors. */
export async function runFactsCommand(engine: BrainEngine, args: string[], config: GBrainConfig, sourceId: string, brainFlag?: string): Promise<number> {
  const sub = args[0];
  if (!sub || sub === '--help' || sub === '-h') {
    console.log(factsHelpText());
    return 0;
  }
  if (sub === 'catch-up') {
    if (args.includes('--help') || args.includes('-h')) { console.log(factsHelpText()); return 0; }
    return runCatchUp(engine, args.slice(1), sourceId);
  }
  if (sub === 'retry-dead') return runRetryDead(engine, args.slice(1));
  if (sub !== 'relink') {
    console.error(`gbrain facts: unknown subcommand ${sub}\n\n${factsHelpText()}`);
    return 1;
  }
  const rest = args.slice(1);
  if (rest.includes('--help') || rest.includes('-h')) {
    console.log(factsHelpText());
    return 0;
  }
  if (rest.includes('--owner') && rest.includes('--conversation')) {
    console.error('gbrain facts relink: pass either --owner or --conversation, not both.');
    return 1;
  }
  if (rest.includes('--owner')) return runOwner(engine, rest, config, sourceId, brainFlag);
  if (rest.includes('--conversation')) return runConversation(engine, rest, config, sourceId);
  const parsed = parseRelinkArgs(rest, sourceId);
  if (parsed.error) {
    console.error(`gbrain facts relink: ${parsed.error}`);
    return 1;
  }
  const isTty = process.stderr.isTTY === true;
  const report = await runFactsRelink(engine, {
    ...parsed.opts, config,
    onModelStart: line => process.stderr.write(`[facts relink] ${line}\n`),
    onProgress: isTty ? (done, total) => { if (done === total || done % 100 === 0) process.stderr.write(`\r[facts relink] free tiers ${done}/${total}`); if (done === total) process.stderr.write('\n'); } : undefined,
  });
  console.log(parsed.json ? JSON.stringify({ ...report, next_command: continuation(report, rest) }, null, 2) : formatRelinkReport(report, rest));
  return 0;
}
