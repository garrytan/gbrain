/**
 * v0.31 — `gbrain recall` + `gbrain forget` CLI.
 *
 * Recall is the user-facing query surface over the hot memory `facts` table.
 * Same underlying engine queries as the MCP `recall` op, two output shapes:
 *
 *   gbrain recall <entity>                  # listFactsByEntity
 *   gbrain recall --since "8 hours ago"     # listFactsSince
 *   gbrain recall --session <id>            # listFactsBySession
 *   gbrain recall --today                   # markdown render with kind icons
 *   gbrain recall --grep <text>             # text filter (case-insensitive)
 *   gbrain recall --supersessions [--since DUR]   # audit log
 *   gbrain recall --include-expired
 *   gbrain recall --as-context              # prompt-injection-ready markdown
 *   gbrain recall --json                    # structured output
 *   gbrain recall --question "<q>"          # facts ranked by relevance to the question
 *
 *   gbrain forget <fact-id>                  # durable withdrawal (forget_fact / forget verb)
 *   gbrain forget <fact-id> --purge          # owner-only purge (src/commands/forget-purge.ts)
 *
 * v0.32 additions (this file):
 *   --since-last-run            # read+advance ~/.gbrain/recall-cursors/<src>.json
 *   --pending                   # append a footer with the number of facts that aren't part of a take
 *   --rollup                    # prepend "Top mentions" header (top 5 entities)
 *   --watch [SECONDS]           # re-render on interval; clear-and-redraw TTY,
 *                                 plain delimited blocks non-TTY; backoff +
 *                                 exit-after-5-consecutive-failures
 *
 * v0.32 also adds thin-client routing: on `gbrain init --mcp-only` installs
 * the runRecall / runForget entry points route through callRemoteTool against
 * the remote brain instead of opening the empty local PGLite. The cursor +
 * watch loop + rollup are CLI-only concerns and stay client-side regardless.
 */

import type { BrainEngine, FactRow, FactKind } from '../core/engine.ts';
import type { Notice } from '../core/agent-output.ts';
import type { DegradedStamp } from '../core/degraded-stamp.ts';
import { bestPassage } from '../core/search/question-passages.ts';
import { clampSearchLimit, MAX_SEARCH_LIMIT } from '../core/engine.ts';
import { effectiveConfidence } from '../core/facts/decay.ts';
import { resolveEntitySlug } from '../core/entities/resolve.ts';
import { isThinClient } from '../core/config.ts';
import { isRustNext } from '../core/rust-next/kind.ts';
import { tryLoadConfig } from '../cli/safe-config.ts';
import type { GBrainConfig } from '../core/config.ts';
import { RemoteMcpError } from '../core/remote-mcp-error.ts';
import { activeRemoteConnectionKey, type RecallCursor } from '../core/recall-cursor-state.ts';
import { resolveSourceId, resolveSourceIdEngineFree, SourceTargetError } from '../core/source-resolver.ts';
import { usageError } from '../cli/cli-error.ts';
import { printHostNotices } from '../cli/op-notices.ts';
import { helpFlagRequested } from '../cli/subcommands.ts';
import { parseSinceParam, SINCE_GRAMMAR } from '../core/facts/since-parse.ts';
import { formatDateBracket } from '../core/search/chunk-header.ts';
import {
  AMBIGUOUS_ENTITY_SUGGESTION,
  countUnconsolidatedFederated,
  entitySplitLocalFederated,
  fetchCursorPageFederated,
  listRowsLocalFederated,
  recallCursorKey,
  resolveRecallSourceScope,
  type RecallLocalHelpers,
} from './recall-local-federated.ts';
import {
  advanceCursor, askWithoutRefusedParams, defaultCursorStart, keepCursor, LEGACY_HOST_WINDOW, readViewCursor, recallViewKey, remotePageEnd,
  restOfCursorWindow, savedParams, wallClockCursor, wholeLocalWindow, type NextRecallPage, type RecallPageEnd, type RemoteRecallReply,
} from './recall-window.ts';
import type { EntityCandidate } from '../core/facts/question-recall.ts';
import { resumeAfterPage } from '../core/facts/saved-page.ts';

// Same kebab-case shape gate the source-resolver applies. v0.32: applied
// locally on thin-client where the canonical resolver's assertSourceExists
// check can't run (local sources table is empty by definition).
const SOURCE_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

// v0.31 grandfathered emoji icons (pinned by test/facts-recall-render.test.ts).
// CLAUDE.md "no emojis" voice rule applies to new prose; this existing
// test-contract surface stays as-is.
const KIND_ICON: Record<FactKind, string> = {
  event: '📅',
  preference: '🎯',
  commitment: '🤝',
  belief: '💭',
  fact: '📌',
  idea: '💡',
};

export interface ParsedFlags {
  entity: string | null;
  /** #4828/#7166: the entity came from --entity (never split or widened), not the bare positional. */
  entityExplicit: boolean;
  since: Date | null;
  /** `--until`, as typed: the end of the period whose pages `--query` or `--question` puts first. */
  until?: string;
  sessionId: string | null;
  grep: string | null;
  today: boolean;
  /** True when --today synthesized `since`, false when an explicit --since was passed. */
  todayImplicitSince?: boolean;
  supersessions: boolean;
  includeExpired: boolean;
  asContext: boolean;
  json: boolean;
  source: string;
  limit: number;
  /** A --limit was typed: `limit` is not the default. */
  limitTyped?: boolean;
  // MEMORY_VERBS v1 [c4]: recall's verb params, routed through the recall OP
  // (this hand-rolled CLI otherwise ignores unknown flags silently).
  query: string | null;
  question: string | null;
  budgetTokens: number | null;
  budgetPolicy: string | null;
  sourceExplicit: boolean;
  // v0.32
  sinceLastRun: boolean;
  pending: boolean;
  rollup: boolean;
  watchSeconds: number | null;
}

const ROLLUP_LIMIT = 5;
const WATCH_MIN = 1;
const WATCH_MAX = 3600;
const WATCH_DEFAULT = 60;
const WATCH_THIN_CLIENT_WARN_THRESHOLD = 30;
const WATCH_MAX_CONSECUTIVE_FAILURES = 5;

export function parseFlags(args: string[]): ParsedFlags {
  const out: ParsedFlags = {
    entity: null,
    entityExplicit: false,
    since: null,
    sessionId: null,
    grep: null,
    today: false,
    supersessions: false,
    includeExpired: false,
    asContext: false,
    json: false,
    source: 'default',
    limit: 50,
    query: null,
    question: null,
    budgetTokens: null,
    budgetPolicy: null,
    sourceExplicit: false,
    sinceLastRun: false,
    pending: false,
    rollup: false,
    watchSeconds: null,
  };
  const extraPositional = (token: string) => {
    const flat = token.replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, ' ').replace(/\[(\/?)(AGENT|SHOW USER|gbrain notice)/gi, '($1$2');
    const safe = flat.length > 60 ? `${flat.slice(0, 59)}…` : flat;
    return usageError(
      `Unexpected extra argument '${safe}' for 'gbrain recall' (expected at most 1 positional argument: <entity>).`,
      'If an entity name or query contains spaces, wrap it in quotes (e.g. gbrain recall "Alice Example"). Run `gbrain recall --help` for usage.',
      { why: 'Unquoted extra words would be silently ignored and narrow recall to only the first word.' },
    );
  };
  let positional: string | null = null;
  let entityFlag: string | null = null;
  let rawBudget: string | undefined;
  let endOfOptions = false, postDashPositional = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--' && !endOfOptions) { endOfOptions = true; continue; }
    if (endOfOptions) { if (positional === null) { positional = a; postDashPositional = true; continue; } if (postDashPositional && (a === '--json' || a === '--json=true' || a === '--json=false')) { out.json = a !== '--json=false'; continue; } throw extraPositional(a); }
    if (a === '--since') {
      const raw = args[i + 1];
      const valueGiven = raw !== undefined && !raw.startsWith('--');
      const since = valueGiven ? parseSinceParam(raw) : null;
      if (!since || !Number.isFinite(since.getTime())) {
        throw usageError(valueGiven ? `--since is not a date or duration (got "${raw.slice(0, 60)}").` : '--since requires a date or duration.',
          `Pass ${SINCE_GRAMMAR}.`, {
            why: `An unreadable time bound must not silently widen recall to every fact. --since takes ${SINCE_GRAMMAR}.`,
            fix: { argv: ['gbrain', 'recall', '--help'], consent: [], actor: 'agent', why: 'Shows the accepted --since forms.', requires_exclusive: false },
          });
      }
      out.since = since;
      i++;
      continue;
    }
    if (a === '--until') {
      const raw = args[i + 1];
      if (!raw || raw.startsWith('--')) throw usageError('--until requires a date or duration.', 'Pass a date such as 2026-08-31, or a duration such as 7d.');
      out.until = raw;
      i++;
      continue;
    }
    if (a === '--session' || a === '--session-id') {
      const raw = args[i + 1];
      if (raw === undefined || raw.trim().length === 0 || raw.startsWith('--')) {
        throw usageError(`${a} requires a session ID.`, `Pass the session ID after the flag, e.g. ${a} <id>.`, {
          why: 'A missing session bound must not silently widen recall to every session.',
          fix: { argv: ['gbrain', 'recall', '--help'], consent: [], actor: 'agent', why: 'Shows the recall selectors.', requires_exclusive: false },
        });
      }
      out.sessionId = raw;
      i++;
      continue;
    }
    // #7166: --entity matches the recall op's `entity` parameter (same as the bare positional).
    if (a === '--entity' || a.startsWith('--entity=')) {
      const raw = a === '--entity' ? args[i + 1] : a.slice('--entity='.length);
      if (raw === undefined || raw.trim() === '' || (a === '--entity' && raw.startsWith('--'))) {
        throw usageError('--entity requires an entity name or slug.', 'Pass it after the flag, e.g. --entity people/alice-example.', {
          why: 'An empty entity must not silently widen recall to every fact.',
          fix: { argv: ['gbrain', 'recall', '--help'], consent: [], actor: 'agent', why: 'Shows the recall selectors.', requires_exclusive: false },
        });
      }
      entityFlag = raw;
      if (a === '--entity') i++;
      continue;
    }
    if (a === '--grep') { out.grep = (args[++i] ?? '').toLowerCase(); continue; }
    if (a === '--today') { out.today = true; continue; }
    if (a === '--supersessions') { out.supersessions = true; continue; }
    if (a === '--include-expired') { out.includeExpired = true; continue; }
    if (a === '--as-context') { out.asContext = true; continue; }
    if (a === '--json') { out.json = true; continue; }
    if (a === '--source') { out.source = args[++i] ?? 'default'; out.sourceExplicit = true; continue; }
    if (a === '--source-id') { out.source = args[++i] ?? ''; out.sourceExplicit = true; continue; }
    if (a.startsWith('--source-id=')) { out.source = a.slice('--source-id='.length); out.sourceExplicit = true; continue; }
    if (a === '--limit') {
      const raw = args[++i] ?? '';
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) {
        const message = `--limit must be a positive safe integer (got "${raw}").`;
        // Agent contract v1: invalid_params (exit 2 through renderCliError, the envelope under --json).
        const valueGiven = i < args.length && !raw.startsWith('--');
        const argv = ['gbrain', 'recall', ...args.slice(0, i), '50', ...args.slice(valueGiven ? i + 1 : i)];
        throw usageError(message, 'Pass a positive integer, e.g. --limit 50.', {
          why: '--limit caps how many facts recall returns, so it must be a whole number of at least 1.',
          fix: { argv, consent: [], actor: 'agent', why: 'The same recall with a valid --limit.', requires_exclusive: false },
        });
      }
      out.limit = Number(raw); out.limitTyped = true; continue;
    }
    if (a === '--query') { out.query = args[++i] ?? null; continue; }
    if (a === '--question') { out.question = args[++i] ?? null; continue; }
    if (a.startsWith('--question=')) { out.question = a.slice('--question='.length); continue; }
    if (a === '--budget-tokens') { rawBudget = args[++i]; continue; }
    if (a === '--budget-policy') {
      const next = args[i + 1];
      out.budgetPolicy = next === undefined || next.startsWith('--') ? '' : next;
      if (next !== undefined && !next.startsWith('--')) i++;
      continue;
    }
    if (a.startsWith('--budget-policy=')) { out.budgetPolicy = a.slice('--budget-policy='.length); continue; }
    if (a === '--since-last-run') { out.sinceLastRun = true; continue; }
    if (a === '--pending') { out.pending = true; continue; }
    if (a === '--rollup') { out.rollup = true; continue; }
    if (a === '--watch') {
      const next = args[i + 1];
      if (next !== undefined && /^-?\d+$/.test(next)) {
        out.watchSeconds = parseInt(next, 10);
        i++;
      } else {
        out.watchSeconds = WATCH_DEFAULT;
      }
      continue;
    }
    if (a.startsWith('--')) continue; // skip unknown flags silently
    if (positional !== null) throw extraPositional(a);
    positional = a;
  }
  if (entityFlag !== null && positional && positional !== entityFlag) {
    throw usageError(`--entity "${entityFlag.slice(0, 60)}" and the positional "${positional.slice(0, 60)}" name different entities.`,
      'Pass the entity once: either --entity <name> or the bare positional.', {
        why: 'recall reads one entity per call; two different names would silently drop one.',
        fix: { argv: ['gbrain', 'recall', '--entity', entityFlag], consent: [], actor: 'agent', why: 'Recall the --entity value only.', requires_exclusive: false },
      });
  }
  if (entityFlag !== null) { out.entity = entityFlag; out.entityExplicit = true; }
  else if (positional) out.entity = positional;
  out.budgetTokens = (out.budgetPolicy === 'query_first' && out.query?.trim()
    ? Number(rawBudget)
    : parseInt(rawBudget ?? '', 10)) || null;
  if (out.today) {
    if (!out.since) {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      out.since = start;
      out.todayImplicitSince = true;
    } else {
      out.todayImplicitSince = false;
    }
  }
  return out;
}

/** Every recall form (including `--query` and `--budget-tokens`) routes on a thin client. Still parses/validates flags. */
export function recallNeedsLocalEngine(args: string[]): boolean {
  parseFlags(args);
  return false;
}

export function validateAndNormalizeFlags(flags: ParsedFlags): void {
  if (flags.sinceLastRun && flags.since) {
    process.stderr.write('Error: --since-last-run and --since are mutually exclusive.\n');
    process.exit(2);
  }
  if (flags.watchSeconds !== null) {
    if (flags.watchSeconds <= 0) {
      process.stderr.write(`Error: --watch SECONDS must be >= ${WATCH_MIN} (got ${flags.watchSeconds}).\n`);
      process.exit(2);
    }
    if (flags.watchSeconds > WATCH_MAX) {
      process.stderr.write(`[recall] --watch ${flags.watchSeconds} clamped to ${WATCH_MAX}s.\n`);
      flags.watchSeconds = WATCH_MAX;
    }
    if (flags.watchSeconds < WATCH_MIN) {
      flags.watchSeconds = WATCH_MIN;
    }
  }
  if (flags.source !== 'default' && !SOURCE_ID_RE.test(flags.source)) {
    process.stderr.write(`Error: --source value "${flags.source}" must match [a-z0-9-]{1,32} (kebab-case).\n`);
    process.exit(2);
  }
}

async function resolveSourceForRecall(
  engine: BrainEngine,
  flagValue: string,
  thinClient: boolean,
  // #5535: whether --source/--source-id was actually PASSED. parseFlags
  // defaults flags.source to the literal 'default', so the value alone
  // cannot distinguish "user asked for the default source" from "user
  // passed no source flag".
  sourceExplicit: boolean,
  routing: RecallRouting = callerRouting(),
): Promise<string> {
  if (thinClient) {
    // #5535: an explicit `--source default` is a real selector, not an
    // omitted flag — return the literal id instead of falling through to
    // GBRAIN_SOURCE / the server's own default.
    if (sourceExplicit || flagValue !== 'default') return flagValue;
    const env = process.env.GBRAIN_SOURCE;
    if (env && env.length > 0 && SOURCE_ID_RE.test(env)) return env;
    return 'default';
  }
  // Local engine path: prefer the canonical 6-tier resolver so we get
  // env var + dotfile + cwd-prefix + config-default fallbacks. If the
  // resolved id isn't registered in the local `sources` table, fall back
  // to the literal value with a stderr notice — this preserves the
  // pre-v0.32 "query whatever source the user typed and let it return
  // empty" behavior so existing tests + scripts keep working while
  // recall still benefits from the env/dotfile resolution chain.
  try {
    // #5535: pass the flag's literal value (including 'default') when it
    // was explicit so tier 1 of the resolver wins; null only when the flag
    // was omitted, which keeps the env/dotfile/config-default chain.
    return await resolveSourceId(engine, sourceExplicit || flagValue !== 'default' ? flagValue : null, routing.cwd, { env: routing.env });
  } catch (e) {
    process.stderr.write(
      `[recall] source not registered: ${flagValue}. Falling back to literal value.\n`,
    );
    return flagValue;
  }
}

export const RECALL_HELP = `Usage: gbrain recall [<entity>] [options]

Find saved facts (MEMORY_VERBS v1). A question goes in --question; the bare
positional is an entity name, then a literal piece of fact text.

  gbrain recall <entity>                 facts about one entity (person, company, "user"); same as --entity <entity>
  gbrain recall --question "<q>"         facts ranked by relevance to a natural-language question
  gbrain recall --query "<q>"            facts plus matching pages; for a period add --since and --until
  gbrain recall --grep <text>            facts whose text contains <text>
  gbrain recall --since "8 hours ago"    facts from a time window (--today: today, rendered by kind)
  gbrain recall --session <id>           facts from one session

--since-last-run shows facts created since the previous run. When more than
--limit facts arrived, it shows the oldest --limit of them and the next run
continues after the last one shown. A run narrowed by an entity, --grep,
--session or --supersessions keeps a position of its own.

--since takes an ISO 8601 date or datetime, a duration ("8 hours ago", "30m",
"2d") or a relative phrase ("6 weeks ago", "last month"). An unreadable
--since or a --session with no ID is refused (invalid_params, exit 2). --until
takes a date or "7d". With it, the pages dated from --since to --until
come first, then the other results, and the facts keep their whole history.

Options: --limit N (default 50, at most 100), --include-expired, --json, --as-context, --source <id>,
--budget-tokens N, --budget-policy facts_first|query_first, --supersessions,
--since-last-run, --pending, --rollup, --watch [SECONDS].
Withdraw a fact with gbrain forget <fact-id>.
`;

export async function runRecall(engine: BrainEngine, args: string[], opts?: { timeoutMs?: number }): Promise<void> {
  if (helpFlagRequested(args)) { process.stdout.write(RECALL_HELP); return; }
  const flags = parseFlags(args);
  const routing = callerRouting(opts?.timeoutMs);
  if (isOneShotRecall(flags)) {
    try {
      await renderRecallVerbResult(flags, await oneShotRecallResult(engine, flags, routing));
    } catch (error) {
      await reportOneShotRecallError(error, flags);
    }
    return;
  }

  validateAndNormalizeFlags(flags);
  const cfg = tryLoadConfig();
  const thinClient = isThinClient(cfg);

  if (flags.watchSeconds !== null && thinClient && flags.watchSeconds < WATCH_THIN_CLIENT_WARN_THRESHOLD) {
    process.stderr.write(
      `[recall] --watch ${flags.watchSeconds}s on a thin-client install: each tick is a remote MCP call. ` +
      `Consider 60s+ for cron / long sessions.\n`,
    );
  }

  const { sourceId, sourceIds, pinned } = await resolveRecallSourceScope(engine, flags.source, thinClient, flags.sourceExplicit, routing);

  // MEMORY_VERBS v1 [c4]: the verb params route through the recall OP so the
  // CLI and MCP exercise the same arm (query/budget packing/superset envelope).
  if (isRecallVerbForm(flags)) {
    try {
      await renderRecallVerbResult(flags, await recallVerbResult(engine, flags, sourceId, routing));
    } catch (error) {
      await reportOneShotRecallError(error, flags);
    }
    return;
  }

  if (flags.watchSeconds !== null) {
    if (!thinClient && process.env.GBRAIN_ENFORCED_MEMBER === undefined) { const t = await import('../core/search/telemetry.ts'); t.recordLookupTelemetry(engine, t.RECALL_TELEMETRY_MODE); }
    await runWatchLoop(engine, flags, sourceId, thinClient, flags.watchSeconds, sourceIds, pinned);
    return;
  }
  await runRecallOnce(engine, flags, sourceId, thinClient, 'briefing', undefined, sourceIds, pinned);
}

/** The caller's GBRAIN_SOURCE and cwd for source resolution; the warm CLI socket passes the CLI's, never the serve's. */
/** `config`: the warm CLI socket's serve passes the config it connected with, so a file edited to point at another brain mid-request never redirects the call. */
export interface RecallRouting { cwd: string; env: string | undefined; timeoutMs?: number; config?: GBrainConfig }

function callerRouting(timeoutMs?: number): RecallRouting {
  return { cwd: process.cwd(), env: process.env.GBRAIN_SOURCE, ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
}

/** MEMORY_VERBS v1 one-shot recall (`--budget-policy` or `--question`). */
export function isOneShotRecall(flags: ParsedFlags): boolean {
  return flags.budgetPolicy !== null || flags.question !== null;
}

/** The recall forms that run the recall op (and only it) before rendering: one-shot, `--query`, `--budget-tokens`. */
export function isRecallVerbForm(flags: ParsedFlags): boolean {
  return isOneShotRecall(flags) || flags.query !== null || flags.budgetTokens !== null || flags.until !== undefined;
}

/** One-shot recall: validates the combination, resolves the source and runs the recall op. */
export async function oneShotRecallResult(engine: BrainEngine, flags: ParsedFlags, routing: RecallRouting = callerRouting()): Promise<RecallVerbResult> {
  const { operationsByName, verbError } = await import('../core/operations.ts');
  const { validateParams } = await import('../mcp/validate-params.ts');
  const option = flags.budgetPolicy !== null ? '--budget-policy' : '--question';
  const error = (flags.budgetPolicy !== null ? validateParams(operationsByName.recall, { budget_policy: flags.budgetPolicy }) : null)
    ?? (flags.watchSeconds !== null || flags.sinceLastRun || flags.rollup || flags.asContext
      ? `${option} cannot be combined with --watch, --since-last-run, --rollup, or --as-context.` : null);
  if (error) throw verbError('invalid_params', error, flags.budgetPolicy !== null
    ? 'Use --budget-policy facts_first or query_first on a one-shot recall, or omit the policy for CLI-only behavior.'
    : 'Use --question on a one-shot recall, or drop it for the watch, cursor, rollup and context renders.');
  const selector = flags.sourceExplicit ? flags.source : routing.env || undefined;
  if (selector !== undefined && !SOURCE_ID_RE.test(selector)) {
    throw verbError('invalid_params', 'recall requires a concrete source id matching [a-z0-9-]{1,32}.',
      'Choose a registered source id, or omit the source selector to use your existing scope.', 'source_id');
  }
  const thinClient = isThinClient(routing.config ?? tryLoadConfig());
  const sourceId = resolveSourceIdEngineFree(flags.sourceExplicit ? flags.source : null, routing.cwd, { env: routing.env })
    ?? (thinClient ? undefined : await resolveSourceId(engine, null, routing.cwd, { env: routing.env }));
  return recallVerbResult(engine, flags, sourceId, routing);
}

/** How a one-shot recall failure is reported (exit code and envelope); rethrows what it does not own. */
export async function reportOneShotRecallError(error: unknown, flags: ParsedFlags): Promise<void> {
  const { MEMORY_VERBS_VERSION, verbError } = await import('../core/operations.ts');
  const { reportPersistenceCliError } = await import('./persistence-delegate.ts');
  if (error instanceof RemoteMcpError) {
    const { setCliExitVerdict, writeStdoutFinal } = await import('../core/cli-force-exit.ts');
    const detail = { protocol_version: MEMORY_VERBS_VERSION, ...error.toJSON() };
    if (flags.json) await writeStdoutFinal(JSON.stringify(detail, null, 2) + '\n');
    console.error(`Error [${detail.error}]: ${detail.message}`);
    if (detail.suggestion) console.error(`Fix: ${detail.suggestion}`);
    setCliExitVerdict(1);
    return;
  }
  if (error instanceof SourceTargetError) {
    error = verbError('not_found', error.message,
      'Choose an active source with the source selector, or repair your local source configuration.', 'unknown_source');
  }
  if (!await reportPersistenceCliError(error, flags.json)) throw error;
}

/**
 * The recall op result for a verb form, without printing: the source a
 * non-one-shot form resolves (with its stderr fallback notice) and the op.
 * The warm CLI socket's serve-side half; the CLI renders what it returns.
 */
export async function recallVerbForCaller(engine: BrainEngine, args: string[], routing: RecallRouting): Promise<RecallVerbResult | null> {
  const flags = parseFlags(args);
  if (!isRecallVerbForm(flags)) return null;
  if (isOneShotRecall(flags)) return oneShotRecallResult(engine, flags, routing);
  return recallVerbResult(engine, flags, await resolveSourceForRecall(engine, flags.source, false, flags.sourceExplicit, routing), routing);
}

export type RecallVerbResult = {
  facts: Array<{ fact_id: string; source_id?: string; fact: string; kind: string; entity_slug: string | null; provenance: string; valid_from?: string | null; relevance?: number; rank_score?: number; contested?: { fact_id?: string } }>;
  facts_order?: 'relevance' | 'newest';
  facts_groups?: Array<{ source_id: string; entity_slug: string | null; fact_ids: string[] }>;
  entity_unspecified?: { candidates: Array<{ source_id: string; entity_slug: string }>; suggestion: string };
  facts_degraded?: { reason?: string; unembedded?: number };
  results?: Array<{ slug: string; source_id?: string; title: string | null; evidence: string; chunk: string | null; quoted?: string; effective_date?: string | null; effective_date_source?: string | null }>;
  search_degraded?: string;
  /** GBRA-200: the degraded stamp (CLI only; MCP carries it as `_meta.degraded`). */
  degraded?: DegradedStamp;
  budget_tokens?: number;
  budget_used?: number;
  dropped_count?: number;
};

/**
 * MEMORY_VERBS v1 — `gbrain recall --query ... [--budget-tokens N]` routes
 * through the recall OP (same code path MCP exercises); renderRecallVerbResult
 * prints facts + search results with the budget footer. `--json` prints the
 * raw envelope.
 */
export function recallTodayDate(flags: ParsedFlags, resolvedSince: Date | null): Date | null {
  if (!flags.today || flags.sinceLastRun || flags.supersessions || !resolvedSince || flags.todayImplicitSince === false) return null;
  const day = new Date(Date.UTC(resolvedSince.getFullYear(), resolvedSince.getMonth(), resolvedSince.getDate()));
  return day < resolvedSince ? day : null;
}

export function keepTodayRow(row: { valid_from?: Date | string | null; created_at?: Date | string | null }, todayDate: Date, resolvedSince: Date): boolean {
  const vf = row.valid_from == null ? null : (row.valid_from instanceof Date ? row.valid_from.getTime() : Date.parse(row.valid_from));
  if (vf !== null && Number.isFinite(vf) && vf === todayDate.getTime()) return true;
  const ca = row.created_at == null ? NaN : (row.created_at instanceof Date ? row.created_at.getTime() : Date.parse(row.created_at));
  const ts = vf !== null && Number.isFinite(vf) ? vf : ca;
  return Number.isFinite(ts) && ts >= resolvedSince.getTime();
}

async function recallVerbResult(engine: BrainEngine, flags: ParsedFlags, sourceId?: string, routing: RecallRouting = callerRouting()): Promise<RecallVerbResult> {
  const { operationsByName } = await import('../core/operations.ts');
  const { degradedStampFor } = await import('../core/degraded-stamp.ts');
  const op = operationsByName['recall'];
  // GBRA-200: the stamp reads the op's retrieval stages and degraded notices.
  let retrieval: Record<string, unknown> | null = null;
  const notices: Notice[] = [];
  const cfg = routing.config ?? (tryLoadConfig() || { engine: 'pglite' as const });
  const thinClient = isThinClient(cfg);
  if (thinClient && flags.sourceExplicit) {
    const selector = flags.source ?? '';
    if (!SOURCE_ID_RE.test(selector)) {
      const { verbError } = await import('../core/operations.ts');
      throw verbError(
        'invalid_params',
        'recall requires a concrete source id matching [a-z0-9-]{1,32}.',
        'Choose a registered source id, or omit the source selector to use your existing scope.',
        'source_id',
      );
    }
  }
  const pinnedSource = resolveSourceIdEngineFree(flags.sourceExplicit ? flags.source : null, routing.cwd, { env: routing.env });
  const pinnedByCaller = flags.sourceExplicit || pinnedSource !== null;
  const effectiveSourceId = thinClient ? (pinnedSource ?? sourceId) : (sourceId ?? pinnedSource ?? undefined);
  const localFederated = pinnedByCaller || thinClient
    ? undefined
    : await (await import('../core/source-resolver.ts')).localFederatedSourceIds(engine, sourceId ?? 'default', 'seed_default').catch(async err => {
        (await import('../core/engine-capability-refusal.ts')).rethrowCapabilityRefusal(err);
        return undefined;
      });
  const ctx = {
    engine,
    emitResponseMeta: (key: string, value: unknown) => { if (key === 'retrieval' && value && typeof value === 'object') retrieval = value as Record<string, unknown>; },
    emitNotice: (notice: Notice | null | undefined) => { if (notice) notices.push(notice); },
    config: cfg,
    logger: {
      info: (m: string) => process.stderr.write(`[info] ${m}\n`),
      warn: (m: string) => process.stderr.write(`[warn] ${m}\n`),
      error: (m: string) => process.stderr.write(`[error] ${m}\n`),
    },
    dryRun: false,
    remote: false as const,
    sourceId: sourceId ?? 'default',
    ...(localFederated ? { localFederatedSourceIds: localFederated } : {}),
  };
  const oneShot = flags.budgetPolicy !== null || flags.question !== null;
  const verbTodayDate = recallTodayDate(flags, flags.since);
  const verbReadSince = verbTodayDate ?? flags.since;
  const params = {
    ...(flags.entity ? { entity: flags.entity } : {}),
    ...(flags.question !== null ? { question: flags.question } : {}),
    ...(flags.query ? { query: flags.query } : {}),
    ...(flags.budgetTokens ? { budget_tokens: flags.budgetTokens } : {}),
    ...(verbReadSince ? { since: verbReadSince.toISOString() } : {}),
    ...(flags.until !== undefined ? { until: flags.until } : {}),
    ...(verbReadSince && (flags.today || flags.sinceLastRun) ? { include_undated: true } : {}),
    ...(flags.grep ? { grep: flags.grep } : {}),
    ...(flags.includeExpired ? { include_expired: true } : {}),
    limit: verbTodayDate ? Math.max(flags.limit, MAX_SEARCH_LIMIT) : flags.limit,
    ...(oneShot || thinClient ? {
      ...(flags.budgetPolicy !== null ? { budget_policy: flags.budgetPolicy } : {}),
      ...(pinnedByCaller && effectiveSourceId !== undefined ? { source_id: effectiveSourceId } : {}),
      ...(flags.sessionId ? { session_id: flags.sessionId } : {}),
      ...(flags.supersessions ? { supersessions: true } : {}),
      ...(flags.pending ? { include_pending: true } : {}),
    } : {}),
  };
  const stamped = (result: RecallVerbResult, stamp: RecallVerbResult['degraded'] | null): RecallVerbResult => {
    let out = result;
    if (verbTodayDate && flags.since && Array.isArray(result.facts)) {
      const filtered = result.facts.filter(f => keepTodayRow(f as { valid_from?: string | null; created_at?: string | null }, verbTodayDate, flags.since!)).slice(0, flags.limit);
      const ids = new Set(filtered.map(f => f.fact_id));
      const factsGroups = result.facts_groups
        ? result.facts_groups.map(g => ({ ...g, fact_ids: g.fact_ids.filter(id => ids.has(id)) })).filter(g => g.fact_ids.length)
        : undefined;
      out = {
        ...result,
        facts: filtered,
        ...(Array.isArray(result.results) ? { results: result.results.slice(0, flags.limit) } : {}),
        ...(factsGroups ? { facts_groups: factsGroups } : {}),
        ...(typeof (result as Record<string, unknown>).total === 'number' ? { total: filtered.length } : {}),
      };
    }
    return stamp ? { ...out, degraded: stamp } : out;
  };
  if (process.env.GBRAIN_ENFORCED_MEMBER !== undefined) { // GST-2476 G2: read as the enforced member's stdio server would answer
    const { enforcedRead } = await import('../cli/enforced-member.ts');
    const result = await enforcedRead(engine, 'recall', 'recall', params, {
      sourceId: ctx.sourceId,
      ...(localFederated ? { localFederatedSourceIds: localFederated } : {}),
      config: ctx.config,
      retrieval: (m: unknown) => { if (m && typeof m === 'object') retrieval = m as Record<string, unknown>; },
    }) as RecallVerbResult;
    return stamped(result, degradedStampFor('recall', result, { retrieval }, []));
  }
  if (!thinClient) {
    const result = await op.handler(ctx, params) as RecallVerbResult;
    return stamped(result, degradedStampFor('recall', result, { retrieval }, notices));
  }
  const { callRemoteTool, extractResponseMeta, unpackToolResult } = await import('../core/mcp-client.ts');
  const { ignoredRemoteParams } = await import('../core/remote-mcp-error.ts');
  const raw = await askWithoutRefusedParams(params, p => callRemoteTool(ctx.config, 'recall', p, { timeoutMs: routing.timeoutMs ?? 30_000 }));
  const ignored = ignoredRemoteParams(raw);
  if (ignored.includes('source_id') && (params as Record<string, unknown>).source_id !== undefined) {
    throw new Error('the brain host does not support source_id on recall; upgrade the host (gbrain upgrade on the brain host)');
  }
  for (const name of ignored) {
    if (name in op.params) process.stderr.write(`[gbrain] warning: the brain host ignored parameter "${name}" on recall; upgrade the host to use it.\n`);
  }
  const result = unpackToolResult(raw) as RecallVerbResult;
  const meta = extractResponseMeta(raw);
  return stamped(result, (meta?.degraded as RecallVerbResult['degraded'] | undefined) ?? degradedStampFor('recall', result, meta, []));
}

export async function renderRecallVerbResult(flags: ParsedFlags, result: RecallVerbResult): Promise<void> {
  // An older server ignores `question` (warn-mode params) and answers without facts_order.
  const unranked = flags.question !== null && result.facts_order !== 'relevance'
    ? 'note: this brain did not rank facts by the question (its server predates question ranking); facts are newest first.' : null;
  const matched = result.facts.length + (result.results?.length ?? 0);
  await markRecallMiss(flags, matched);
  if (flags.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    if (unranked) process.stderr.write(unranked + '\n');
    return;
  }
  const lines: string[] = [];
  if (result.facts.length) {
    lines.push(result.facts_order === 'relevance' ? 'Facts (ranked by relevance to the question):' : 'Facts:');
    const factLine = (f: RecallVerbResult['facts'][number], indent: string) =>
      `${indent}#${f.fact_id} [${f.kind}]${f.valid_from ? ` [${f.valid_from.slice(0, 10)}]` : ''}${f.source_id ? ` [${f.source_id}]` : ''}${f.entity_slug ? ` (${f.entity_slug})` : ''} ${f.fact} — ${f.provenance}${typeof f.relevance === 'number' ? ` (relevance ${f.relevance.toFixed(2)})` : ''}${f.contested?.fact_id ? ` (contested by #${f.contested.fact_id})` : ''}`;
    const byId = new Map(result.facts.map(f => [f.fact_id, f]));
    if (result.facts_groups?.length) {
      for (const g of result.facts_groups) {
        lines.push(`  ${g.entity_slug ?? 'No entity'}:`);
        for (const id of g.fact_ids) { const f = byId.get(id); if (f) lines.push(factLine(f, '    ')); }
      }
    } else {
      for (const f of result.facts) lines.push(factLine(f, '  '));
    }
    if (result.entity_unspecified) lines.push(`note: ${result.entity_unspecified.candidates.length} entities answer this question; rerun with an entity to read one (${result.entity_unspecified.candidates.map(c => c.entity_slug).join(', ')}).`);
  }
  if (result.results?.length) {
    lines.push('Pages:');
    for (const r of result.results) {
      lines.push(`  ${r.source_id ? `[${r.source_id}] ` : ''}${r.slug}${r.evidence ? ` [${r.evidence}]` : ''}${formatDateBracket(r)} ${r.title ?? ''}`);
      if (r.chunk) lines.push(`    ${(flags.query && !r.quoted ? bestPassage(r.chunk, flags.query) : r.chunk).replace(/\s+/g, ' ').slice(0, 160)}`);
    }
  }
  if (!lines.length) lines.push(result.facts_order === 'relevance' ? 'No saved fact matched the question.' : 'Nothing recalled.');
  if (unranked) lines.push(unranked);
  if (result.facts_degraded) {
    const d = result.facts_degraded;
    lines.push(`note: fact ranking degraded (${[d.reason, d.unembedded ? `${d.unembedded} fact(s) without a comparable embedding` : null].filter(Boolean).join('; ')})`);
  }
  if (result.search_degraded) lines.push(`note: search degraded (${result.search_degraded})`);
  if (result.degraded) process.stderr.write((await import('../core/degraded-stamp.ts')).degradedStampLine(result.degraded) + '\n');
  if (result.budget_tokens !== undefined) {
    lines.push(`budget: ${result.budget_used}/${result.budget_tokens} tokens used, ${result.dropped_count} dropped`);
  }
  process.stdout.write(lines.join('\n') + '\n');
}

/**
 * #4720 — shared by the local (fetchRowsLocal) and thin-client entity→text
 * fallbacks: a bare positional that matched no facts by entity is retried as
 * a fact-text grep. One gating predicate + one stderr note so the two paths
 * can't drift. Explicit --grep callers keep exact semantics (their filter
 * already ran); --supersessions/--session-id keep their own arms.
 */
function entityTextFallbackApplies(flags: ParsedFlags, matched: number): boolean {
  return matched === 0 && !!flags.entity && !flags.entityExplicit && !flags.grep && !flags.supersessions && !flags.sessionId;
}

function noteEntityTextFallback(entity: string, matched: number): void {
  process.stderr.write(
    `[recall] no facts for entity '${entity}'; matched ${matched} fact(s) by text — use --grep to force text matching.\n`,
  );
}

/**
 * Cat 41 run 4: agents ask `gbrain recall "how do I take my coffee?"`. The
 * positional is an entity, then a literal fact-text substring (#4720), so a
 * question matches neither and recall answered "No matching facts." while
 * `--question` ranked the fact first. On a brain without embeddings (opted
 * out or no provider), where question ranking is keyword-only anyway, a
 * multi-word positional that matched nothing is ranked as a question, with a
 * note. Brains with embeddings keep their output and get a hint instead.
 */
async function keylessQuestionFallback(engine: BrainEngine, flags: ParsedFlags, sourceId: string): Promise<boolean> {
  const question = flags.entity?.trim() ?? '';
  if (!/\s/.test(question) || !entityTextFallbackApplies(flags, 0) || flags.since || flags.sinceLastRun || flags.today || flags.asContext || flags.rollup) return false;
  const { factRecallIsKeywordOnly } = await import('../core/facts/keyword-only.ts');
  if (!await factRecallIsKeywordOnly(engine, tryLoadConfig())) {
    process.stderr.write(`[recall] no entity or fact text matched '${question}'. To rank facts against it as a question: gbrain recall --question ${JSON.stringify(question)}\n`);
    return false;
  }
  process.stderr.write(`[recall] no entity or fact text matched '${question}'; ranked facts by relevance to it as a question (keyword-only: this brain has no embeddings).\n`);
  const questionFlags = { ...flags, entity: null, question };
  await renderRecallVerbResult(questionFlags, await recallVerbResult(engine, questionFlags, sourceId));
  return true;
}

/**
 * #4828: agents ask `gbrain recall "<name> <topic>"`. The bare positional is
 * resolved as one entity (the whole phrase names none), then grepped as one
 * literal string (the topic words are a paraphrase), so recall answered "No
 * matching facts." while the person's facts were there. When a multi-word
 * positional matched nothing, try the leading (then trailing) one to three
 * words as the entity, with recall's own resolver (an exact page, alias,
 * basename, or a bare name only one page expands to), and show that entity's facts with those mentioning the other words
 * first. No model or embedding call; an explicit --entity is never split.
 */
const SPLIT_MAX_NAME_WORDS = 3;

function entitySplitApplies(flags: ParsedFlags): boolean {
  return !!flags.entity && !flags.entityExplicit && /\s/.test(flags.entity.trim()) && !flags.grep && !flags.supersessions && !flags.sessionId;
}

/** Name spans to try, longest first: leading words, then trailing words. */
export function entitySplitSpans(positional: string): Array<{ name: string; topic: string }> {
  const words = positional.trim().split(/\s+/);
  const out: Array<{ name: string; topic: string }> = [];
  for (let k = Math.min(SPLIT_MAX_NAME_WORDS, words.length - 1); k >= 1; k--) {
    out.push({ name: words.slice(0, k).join(' '), topic: words.slice(k).join(' ') });
    out.push({ name: words.slice(words.length - k).join(' '), topic: words.slice(0, words.length - k).join(' ') });
  }
  return out;
}

const topicStems = (topic: string) => [...new Set(topic.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 3).map(w => w.slice(0, 4)))];

/** Facts that share more topic word stems first; otherwise the input (recency) order. */
export function rankByTopic(rows: FactRow[], topic: string): FactRow[] {
  const stems = topicStems(topic);
  if (!stems.length) return rows;
  const score = (f: FactRow) => {
    const words = f.fact.toLowerCase().split(/[^\p{L}\p{N}]+/u);
    return stems.filter(s => words.some(w => w.startsWith(s))).length;
  };
  return rows.map((r, i) => ({ r, i, s: score(r) })).sort((a, b) => b.s - a.s || a.i - b.i).map(x => x.r);
}

function noteEntitySplit(positional: string, name: string, slug: string, topic: string, n: number): void {
  process.stderr.write(
    `[recall] no facts matched '${positional}' as one entity or text; '${name}' is ${slug}: showing its ${n} fact(s), those mentioning '${topic}' first. ` +
    `Same as: gbrain recall --entity ${slug} (add --question ${JSON.stringify(topic)} to rank them by meaning).\n`,
  );
}

/**
 * One statement before the per-span resolution (four statements a span): a
 * span can only show facts when some fact is keyed under a slug whose last
 * segment starts with its name, or the name is a page alias. A miss, the
 * common case for a topic phrase, then costs one round trip instead of up to
 * twenty-four (test/e2e/retrieval-round-trip-budget.test.ts).
 */
async function splitMayMatch(engine: BrainEngine, sourceId: string, names: string[]): Promise<boolean> {
  const { slugify } = await import('../core/entities/resolve.ts');
  const { normalizeAlias } = await import('../core/search/alias-normalize.ts');
  const tokens = [...new Set(names.map(n => slugify(n)).filter(Boolean))];
  if (!tokens.length) return false;
  try {
    return await engine.factsOrAliasesMayMatch(sourceId, tokens,
      [...new Set(names.map(n => normalizeAlias(n)).filter(Boolean))]);
  } catch {
    return true;
  }
}

async function runRecallOnce(
  engine: BrainEngine,
  flags: ParsedFlags,
  sourceId: string,
  thinClient: boolean,
  cursorVariant: 'briefing' | 'watch',
  cursorOverride?: RecallCursor | null,
  sourceIds: string[] = [sourceId],
  pinned = false,
): Promise<RecallCursor> {
  // Codex round 1 #2: T_start is captured BEFORE the first read SQL fires.
  // Facts inserted during render/write get included by the next run.
  const tStart = new Date();

  const enforced = process.env.GBRAIN_ENFORCED_MEMBER !== undefined; // GST-2476 G2: the remote arm, answered in process as the member
  const cursorSources = thinClient || enforced ? [sourceId] : sourceIds;
  const cursorKey = recallViewKey(flags, sourceId, cursorSources);
  const pinnedCursorWrite = !thinClient && !enforced && recallCursorKey(sourceId, cursorSources) === sourceId && pinned;
  const cursor: RecallCursor | null = flags.sinceLastRun
    ? (cursorOverride !== undefined ? cursorOverride : readViewCursor(flags, sourceId, cursorSources, cursorVariant)) ?? wallClockCursor(defaultCursorStart())
    : null;
  const resolvedSince: Date | null = cursor ? cursor.since : flags.since;
  const todayDate = cursor ? null : recallTodayDate(flags, resolvedSince);
  const readSince = todayDate ?? resolvedSince;
  const todayFilter = todayDate && resolvedSince ? (rs: FactRow[]) => rs.filter(r => keepTodayRow(r, todayDate, resolvedSince)) : undefined;
  // #6945: a cursor read pages (oldest first, by keyset). --supersessions, and a host from before `since_by`, keep the
  // newest-N window.
  const pageable = cursor !== null && !thinClient && !enforced && !flags.supersessions;
  // A window that cannot page shows as much as recall can, so the default --limit never holds a position in place.
  if (cursor && flags.supersessions && !flags.limitTyped) flags = { ...flags, limit: MAX_SEARCH_LIMIT };

  let rows: FactRow[];
  let page: RecallPageEnd = { resumeAfter: null };
  /** The next page of the cursor window, and every fact of a window without one, for --rollup. */
  let nextPage: NextRecallPage | null = null;
  let wholeWindow: (() => Promise<FactRow[] | null>) | null = null;
  let pendingCount: number | undefined;
  const ambiguous: { candidates: EntityCandidate[] | null } = { candidates: null };

  if (thinClient || enforced) {
    const cfg = tryLoadConfig();
    const { callRemoteTool, unpackToolResult } = await import('../core/mcp-client.ts');
    const { enforcedRead } = await import('../cli/enforced-member.ts');
    const fetchRecall = <T>(params: Record<string, unknown>): Promise<T> => askWithoutRefusedParams(params, async p => (enforced
      ? await enforcedRead(engine, 'recall', 'recall', p, { sourceId }) as T
      : unpackToolResult<T>(await callRemoteTool(cfg!, 'recall', p, { timeoutMs: 30_000 }))));
    const params: Record<string, unknown> = {
      limit: todayFilter ? Math.max(flags.limit, MAX_SEARCH_LIMIT) : flags.limit,
    };
    if (flags.includeExpired) params.include_expired = true;
    if (flags.supersessions) params.supersessions = true;
    if (flags.entity) params.entity = flags.entity;
    if (flags.sessionId) params.session_id = flags.sessionId;
    if (readSince) params.since = readSince.toISOString();
    if (readSince && (flags.today || flags.sinceLastRun)) params.include_undated = true;
    if (cursor && !flags.supersessions) Object.assign(params, savedParams(cursor));
    // The host applies grep to a supersession page after cutting it; the filter below does, and sees that the page was full.
    if (flags.grep && !flags.supersessions) params.grep = flags.grep;
    if (flags.pending) params.include_pending = true;
    // #5535: send source_id whenever the selector was explicit — including
    // an explicit 'default'. Omitting it let the remote server apply ITS
    // own default (sources.default / GBRAIN_SOURCE server-side), so an
    // explicit `--source default` silently queried a different source.
    if (sourceId !== 'default' || flags.sourceExplicit) params.source_id = sourceId;

    const askWindow = async (p: Record<string, unknown>): Promise<RemoteRecallReply> => {
      const reply = await fetchRecall<RemoteRecallReply>(p);
      const cutByOlderHost = p.since_by && reply.since_by !== 'saved' && reply.facts.length >= flags.limit;
      if (!cutByOlderHost || flags.limitTyped || flags.limit >= MAX_SEARCH_LIMIT) return reply;
      flags = { ...flags, limit: MAX_SEARCH_LIMIT };
      return fetchRecall<RemoteRecallReply>({ ...p, limit: MAX_SEARCH_LIMIT });
    };
    let asked = params;
    let unpacked = await askWindow(asked);
    rows = unpacked.facts.map(remoteFactToRow);
    if (todayFilter) rows = todayFilter(rows);
    pendingCount = unpacked.pending_consolidation_count;

    // #4720: thin-client mirror of the local entity→text fallback (see
    // fetchRowsLocal). A bare positional that matched no facts by entity is
    // retried as a fact-text grep so a literal word from fact text still
    // recalls over the wire.
    if (!unpacked.ambiguous_entity && !remotePageEnd(unpacked).withheld && entityTextFallbackApplies(flags, rows.length)) {
      const fbParams: Record<string, unknown> = { ...params, grep: flags.entity!.toLowerCase() };
      delete fbParams.entity;
      const fb = await askWindow(fbParams);
      const fbRows = todayFilter ? todayFilter(fb.facts.map(remoteFactToRow)) : fb.facts.map(remoteFactToRow);
      if (fbRows.length > 0 || remotePageEnd(fb).withheld) {
        if (fbRows.length > 0) noteEntityTextFallback(flags.entity!, fbRows.length);
        rows = fbRows;
        unpacked = fb;
        asked = fbParams;
        pendingCount = fb.pending_consolidation_count ?? pendingCount;
      }
    }
    if (todayFilter) rows = rows.slice(0, flags.limit);
    ambiguous.candidates = unpacked.ambiguous_entity?.candidates ?? null;
    page = remotePageEnd(unpacked);
    if (asked.since_by && unpacked.since_by !== 'saved') process.stderr.write(LEGACY_HOST_WINDOW);
    if (page.resumeAfter) nextPage = async after => {
      const more = await fetchRecall<RemoteRecallReply>({ ...asked, ...savedParams({ since: new Date(after.createdAt), resumeAfter: after }), limit: MAX_SEARCH_LIMIT });
      return { rows: more.facts.map(remoteFactToRow), ...remotePageEnd(more) };
    };
  } else {
    const localHelpers: RecallLocalHelpers = {
      entityFactSlugs,
      entityTextFallbackApplies,
      noteEntityTextFallback,
      splitMayMatch,
      entitySplitApplies,
      entitySplitSpans,
      noteEntitySplit,
      rankByTopic,
      onAmbiguousEntity: (candidates) => { ambiguous.candidates = candidates; },
      ...(todayFilter ? { rowFilter: todayFilter } : {}),
    };
    if (pageable) {
      const readPage = async (from: RecallCursor, limit: number, helpers = localHelpers) => {
        const read = await fetchCursorPageFederated(engine, { ...flags, limit }, sourceIds, from, helpers);
        return { rows: read, resumeAfter: resumeAfterPage(read, clampSearchLimit(limit, 50)) };
      };
      const read = await readPage(cursor!, flags.limit);
      page = { resumeAfter: read.resumeAfter };
      nextPage = after => readPage({ since: new Date(after.createdAt), resumeAfter: after }, MAX_SEARCH_LIMIT, { ...localHelpers, noteEntityTextFallback: () => {} });
      // A page marks ended slot values without dropping them, so the keyset cursor still advances past every row read.
      rows = await withSlotEnds(engine, flags, sourceIds, read.rows, false);
    } else {
      rows = await fetchRowsLocal(engine, flags, sourceIds, readSince, localHelpers);
      if (!flags.entity && !flags.supersessions) wholeWindow = async () => {
        const found = await wholeLocalWindow(engine, flags, sourceIds, readSince, { ...localHelpers, rowFilter: undefined });
        return found && withSlotEnds(engine, flags, sourceIds, todayFilter ? todayFilter(found) : found, !flags.includeExpired);
      };
    }
    if (rows.length === 0 && !ambiguous.candidates && !pageable) rows = await entitySplitLocalFederated(engine, flags, sourceIds, readSince, (srcs, splitFlags) => fetchRowsLocal(engine, splitFlags, srcs, readSince, localHelpers), localHelpers);
    if (rows.length === 0 && !ambiguous.candidates && cursorVariant === 'briefing' && await keylessQuestionFallback(engine, flags, sourceId)) return wallClockCursor(tStart);
    if (cursorVariant === 'briefing') { const t = await import('../core/search/telemetry.ts'); t.recordLookupTelemetry(engine, t.RECALL_TELEMETRY_MODE); }
    if (flags.pending) {
      pendingCount = await countUnconsolidatedFederated(engine, sourceIds);
    }
  }

  // `--grep` narrows in SQL before LIMIT on every engine path (op params,
  // thin-client params, and fetchRowsLocal's list calls). listSupersessions
  // takes no grep option, so the client-side filter remains only there; a cut page still counts as full.
  const windowFull = page.resumeAfter !== null || rows.length >= clampSearchLimit(flags.limit, 50);
  if (flags.grep && flags.supersessions) {
    const g = flags.grep;
    const { unquoteFactText } = await import('../core/search/transcript-quote.ts');
    rows = rows.filter(r => unquoteFactText(r.fact).toLowerCase().includes(g));
  }

  // --rollup counts the window; `counted` stays null when only the printed facts could be.
  let counted: FactRow[] | null = windowFull || page.withheld ? null : rows;
  if (flags.rollup && windowFull) {
    const rest = nextPage && page.resumeAfter ? await restOfCursorWindow(page.resumeAfter, nextPage) : null;
    counted = rest ? [...rows, ...rest] : wholeWindow ? await wholeWindow() : null;
  }
  const rollup = flags.rollup ? computeRollup(counted ?? rows) : null;

  const ambiguousEntity = ambiguous.candidates;
  if (flags.json) {
    const payload: Record<string, unknown> = {
      facts: rows.map(factRowToJson),
      total: rows.length,
      ...(ambiguousEntity
        ? { ambiguous_entity: { candidates: ambiguousEntity, suggestion: AMBIGUOUS_ENTITY_SUGGESTION } }
        : (recallMissed(flags, rows.length) ? { status: 'no_results' } : {})),
    };
    if (windowFull) payload.window_full = true;
    if (rollup) payload.top_entities = rollup;
    if (rollup && !counted) payload.top_entities_counted = rows.length;
    if (pendingCount !== undefined) payload.pending_consolidation_count = pendingCount;
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  } else if (ambiguousEntity) {
    const list = ambiguousEntity.map(c => `${c.source_id}:${c.entity_slug}`).join(', ');
    process.stdout.write(`Ambiguous entity across sources (${list}). ${AMBIGUOUS_ENTITY_SUGGESTION}\n`);
  } else if (flags.asContext) {
    process.stdout.write(renderAsContext(rows) + '\n');
  } else if (flags.supersessions) {
    process.stdout.write(renderSupersessions(rows));
  } else if (flags.today) {
    process.stdout.write(renderToday(rows, flags.since));
  } else {
    if (rollup) process.stdout.write(renderRollup(rollup, counted ? null : rows.length));
    process.stdout.write(renderHumanList(rows));
    if (pendingCount !== undefined && pendingCount > 0) {
      process.stdout.write(`\n${pendingCount} fact${pendingCount === 1 ? ' isn\'t' : 's aren\'t'} part of a take\n`);
    }
  }

  const write = { pinned: pinnedCursorWrite, startedAt: tStart };
  if (ambiguousEntity) return cursor ? keepCursor(cursorKey, cursorVariant, cursor, write) : wallClockCursor(tStart);
  await markRecallMiss(flags, rows.length);
  if (windowFull && flags.limit > MAX_SEARCH_LIMIT) process.stderr.write(`[recall] recall shows at most ${MAX_SEARCH_LIMIT} facts a run; --limit ${flags.limit} was cut to that.\n`);
  return cursor ? advanceCursor(cursorKey, cursorVariant, cursor, { ...page, shown: rows.length, full: windowFull }, flags.limit, write) : wallClockCursor(tStart);
}

/**
 * #7177: a recall that looked something up (an entity or text, --grep,
 * --question, --query) and matched nothing is a miss: the list render's
 * --json adds `status: "no_results"` (the verb path prints the operation's
 * envelope verbatim, where `total: 0` says it), and GBRAIN_FAIL_ON_EMPTY=1
 * exits NO_RESULTS_EXIT_CODE.
 * A feed read (--watch, --since-last-run, no filter) with nothing new is not.
 */
function recallMissed(flags: ParsedFlags, matched: number): boolean {
  const lookup = !!flags.entity || !!flags.grep || flags.question !== null || !!flags.query;
  return matched === 0 && lookup && flags.watchSeconds === null && !flags.sinceLastRun;
}

async function markRecallMiss(flags: ParsedFlags, matched: number): Promise<void> {
  if (recallMissed(flags, matched)) (await import('../cli/no-results.ts')).markNoResults('recall');
}

/** #4828: every entity_slug this entity's facts may be saved under (siblings, title subject, bare basename). */
async function entityFactSlugs(engine: BrainEngine, sourceId: string, slug: string, named: string): Promise<string[]> {
  const { factEntitySlugs } = await import('../core/mentions/siblings.ts');
  return factEntitySlugs(engine, sourceId, slug, { named, excludePrivate: false }).catch(() => [slug]);
}

/** GST-3170: the recall op's read-time slot ends (search/slot-ends.ts) on a local read, the entity's fact keys grouped as one entity. */
async function withSlotEnds(engine: BrainEngine, flags: ParsedFlags, sourceIds: string[], rows: FactRow[], activeOnly: boolean): Promise<FactRow[]> {
  const { applySlotEnds } = await import('../core/search/slot-ends.ts');
  const entities = flags.entity
    ? await Promise.all(sourceIds.map(async src => ({ source_id: src, slugs: await entityFactSlugs(engine, src, (await resolveEntitySlug(engine, src, flags.entity!)) ?? flags.entity!, flags.entity!) })))
    : undefined;
  const scope = sourceIds.length === 1 ? { sourceId: sourceIds[0]!, worldOnly: false, excludePrivate: false } : { sourceIds, worldOnly: false, excludePrivate: false };
  return applySlotEnds(engine, scope, rows, { activeOnly, entities });
}

/** The local read with slot ends; an active-only read takes the op's MAX_SEARCH_LIMIT window so ended rows never shorten --limit. Supersessions keep their stored rows. */
async function fetchRowsLocal(engine: BrainEngine, flags: ParsedFlags, sourceIds: string[], resolvedSince: Date | null, helpers: RecallLocalHelpers): Promise<FactRow[]> {
  if (flags.supersessions) return listRowsLocalFederated(engine, flags, sourceIds, resolvedSince, helpers);
  const read = flags.includeExpired && !helpers.rowFilter ? flags : { ...flags, limit: Math.max(flags.limit, MAX_SEARCH_LIMIT) };
  return (await withSlotEnds(engine, flags, sourceIds, await listRowsLocalFederated(engine, read, sourceIds, resolvedSince, helpers), !flags.includeExpired)).slice(0, flags.limit);
}

/**
 * Codex round 1 #8: compute top-K mentions from the FULL result set, not a
 * LIMIT-100 slice. JSON shape uses `entity_slug` to match engine.getStats()
 * and getFactsHealth()'s `top_entities`.
 *
 * Exported for test/recall-rollup.test.ts — the rollup is a pure function of
 * the FactRow[] and its correctness is independent of transport. Pinning it
 * directly catches regressions of either Codex #8 finding (full-window or
 * shape drift).
 */
export function computeRollup(rows: FactRow[]): Array<{ entity_slug: string; count: number }> {
  const counts = new Map<string, number>();
  for (const r of rows) {
    if (!r.entity_slug) continue;
    counts.set(r.entity_slug, (counts.get(r.entity_slug) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .map(([entity_slug, count]) => ({ entity_slug, count }))
    .sort((a, b) => (b.count - a.count) || a.entity_slug.localeCompare(b.entity_slug))
    .slice(0, ROLLUP_LIMIT);
}

function renderRollup(rollup: Array<{ entity_slug: string; count: number }>, shownOnly: number | null): string {
  if (rollup.length === 0) return '';
  const parts = [shownOnly === null ? 'Top mentions:' : `Top mentions (counted on the ${shownOnly} facts shown):`, ''];
  for (const r of rollup) {
    parts.push(`  ${r.entity_slug.padEnd(40)} ${String(r.count).padStart(3)}`);
  }
  parts.push('');
  return parts.join('\n');
}

async function runWatchLoop(
  engine: BrainEngine,
  flags: ParsedFlags,
  sourceId: string,
  thinClient: boolean,
  intervalSec: number,
  sourceIds: string[] = [sourceId],
  pinned = false,
): Promise<void> {
  const isTty = process.stdout.isTTY === true;
  let sigintReceived = false;
  let consecutiveFailures = 0;

  const onSigint = () => {
    sigintReceived = true;
    if (isTty) {
      process.stdout.write('\x1b[?25h'); // show cursor
    }
  };
  process.on('SIGINT', onSigint);
  if (isTty) {
    process.stdout.write('\x1b[?25l'); // hide cursor for the duration of the loop
  }

  try {
    const watchCursorSources = thinClient || process.env.GBRAIN_ENFORCED_MEMBER !== undefined ? [sourceId] : sourceIds;
    let activeConnKey = activeRemoteConnectionKey();
    let priorTickStart: RecallCursor = readViewCursor(flags, sourceId, watchCursorSources, 'watch') ?? wallClockCursor(defaultCursorStart());

    const effectiveFlags: ParsedFlags = { ...flags, sinceLastRun: true };

    while (!sigintReceived) {
      const nextConnKey = activeRemoteConnectionKey();
      if (nextConnKey !== activeConnKey) {
        activeConnKey = nextConnKey;
        priorTickStart = readViewCursor(flags, sourceId, watchCursorSources, 'watch') ?? wallClockCursor(defaultCursorStart());
        process.stderr.write('[recall watch] active remote connection changed; resetting watch cursor to current connection\n');
      }
      if (isTty) {
        process.stdout.write('\x1b[2J\x1b[H');
        process.stdout.write(
          `gbrain recall --watch ${intervalSec}s  ` +
          `(${new Date().toISOString()})  ` +
          `Ctrl-C to exit\n\n`,
        );
      } else {
        process.stdout.write(`--- ${new Date().toISOString()} ---\n`);
      }

      try {
        const tStart = await runRecallOnce(
          engine,
          effectiveFlags,
          sourceId,
          thinClient,
          'watch',
          priorTickStart,
          sourceIds,
          pinned,
        );
        priorTickStart = tStart;
        consecutiveFailures = 0;
      } catch (e) {
        consecutiveFailures++;
        process.stderr.write(
          `[recall watch] tick failed (${consecutiveFailures}/${WATCH_MAX_CONSECUTIVE_FAILURES}): ${(e as Error).message}\n`,
        );
        if (consecutiveFailures >= WATCH_MAX_CONSECUTIVE_FAILURES) {
          process.stderr.write(
            `[recall watch] ${WATCH_MAX_CONSECUTIVE_FAILURES} consecutive failures. ` +
            `Briefing cursor NOT advanced. Exiting.\n`,
          );
          break;
        }
      }
      printHostNotices();

      if (sigintReceived) break;

      let waitMs = intervalSec * 1000;
      if (consecutiveFailures > 0) {
        const mult = Math.min(2 ** (consecutiveFailures - 1), 5);
        waitMs = intervalSec * 1000 * mult;
      }
      await sleepInterruptible(waitMs, () => sigintReceived);
    }
  } finally {
    process.off('SIGINT', onSigint);
    if (isTty) {
      process.stdout.write('\x1b[?25h\n'); // restore cursor + newline
    }
  }
}

function sleepInterruptible(ms: number, isInterrupted: () => boolean): Promise<void> {
  return new Promise<void>(resolve => {
    const deadline = Date.now() + ms;
    const tick = () => {
      if (isInterrupted() || Date.now() >= deadline) return resolve();
      setTimeout(tick, Math.min(100, deadline - Date.now()));
    };
    tick();
  });
}

function remoteFactToRow(o: Record<string, unknown>): FactRow {
  const parseMaybeDate = (v: unknown): Date | null => {
    if (typeof v !== 'string' || v.length === 0) return null;
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? new Date(ms) : null;
  };
  return {
    id: Number(o.id),
    source_id: typeof o.source_id === 'string' ? o.source_id : 'default',
    fact: String(o.fact ?? ''),
    kind: (o.kind as FactKind) ?? 'fact',
    entity_slug: typeof o.entity_slug === 'string' ? o.entity_slug : null,
    visibility: (o.visibility === 'private' || o.visibility === 'world') ? o.visibility : 'private',
    notability: (o.notability === 'high' || o.notability === 'medium' || o.notability === 'low') ? o.notability : 'medium',
    context: null,
    valid_from: parseMaybeDate(o.valid_from),
    valid_until: parseMaybeDate(o.valid_until),
    expired_at: parseMaybeDate(o.expired_at),
    superseded_by: typeof o.superseded_by === 'number' ? o.superseded_by : null,
    consolidated_at: parseMaybeDate(o.consolidated_at),
    consolidated_into: typeof o.consolidated_into === 'number' ? o.consolidated_into : null,
    source: typeof o.source === 'string' ? o.source : '',
    source_session: typeof o.source_session === 'string' ? o.source_session : null,
    confidence: typeof o.confidence === 'number' ? o.confidence : 0.5,
    embedding: null,
    embedded_at: null,
    created_at: parseMaybeDate(o.created_at) ?? new Date(0),
  };
}

function factRowToJson(r: FactRow): Record<string, unknown> {
  return {
    id: r.id,
    source_id: r.source_id,
    fact: r.fact,
    kind: r.kind,
    entity_slug: r.entity_slug,
    visibility: r.visibility,
    notability: r.notability,
    valid_from: r.valid_from?.toISOString() ?? null,
    valid_until: r.valid_until?.toISOString() ?? null,
    expired_at: r.expired_at?.toISOString() ?? null,
    superseded_by: r.superseded_by,
    consolidated_at: r.consolidated_at?.toISOString() ?? null,
    consolidated_into: r.consolidated_into,
    source: r.source,
    source_session: r.source_session,
    confidence: r.confidence,
    effective_confidence: Number(effectiveConfidence(r).toFixed(3)),
    created_at: r.created_at.toISOString(),
  };
}

export async function runForget(engine: BrainEngine | (() => Promise<BrainEngine>), args: string[]): Promise<void> {
  const next = tryLoadConfig();
  // The config is the host's. A mounted brain has an engine of its own.
  if (isRustNext(next) && !args.includes('--help') && !args.includes('-h') && (await import('../core/brain-resolver.ts')).resolveBrainId((await import('../core/cli-options.ts')).getCliOptions().brain) === 'host') {
    const [{ runRustNextForget }, { exitCliError }] = await Promise.all([import('../cli/rust-next/command.ts'), import('../cli/cli-error.ts')]);
    return runRustNextForget(next!, args).catch(e => exitCliError(e, 'forget'));
  }
  const purge = await import('./forget-purge.ts');
  const ids = await purge.forgetFactIds(args);
  if (ids.length > 1) {
    const { opError } = await import('../core/operations.ts');
    const { reportPersistenceCliError } = await import('./persistence-delegate.ts');
    const error = opError('invalid_params', `gbrain forget takes one fact id per run, and ${ids.length} were given (${ids.join(', ')}), so nothing was forgotten.`,
      `Run gbrain forget once for each fact id, e.g. ${purge.commandOnThisBrain('forget', ids[0]!)}.`);
    if (await reportPersistenceCliError(error, args.includes('--json'))) return;
    throw error;
  }
  if (purge.routesToForgetPurge(args)) return purge.runForgetPurge(engine, args);
  const idArg = ids[0];
  if (!idArg) {
    process.stderr.write('Usage: gbrain forget <fact-id> [--reason <text>] [--source <id>] [--request-id <uuid>] [--json]\n');
    process.exit(1);
  }
  const id = parseInt(idArg, 10);

  // Optional --reason <text> passes through to the fence's "forgotten:
  // <reason>" context cell so the markdown carries the rationale.
  let reason: string | undefined = undefined;
  const idx = args.indexOf('--reason');
  if (idx >= 0 && idx + 1 < args.length) reason = args[idx + 1];
  const requestIndex = args.findIndex(arg => arg === '--request-id' || arg.startsWith('--request-id='));
  const sourceIndex = args.findIndex(arg => arg === '--source' || arg.startsWith('--source='));
  const requestValue = requestIndex < 0 ? undefined : args[requestIndex].startsWith('--request-id=')
    ? args[requestIndex].slice('--request-id='.length) : args[requestIndex + 1];
  const sourceValue = sourceIndex < 0 ? undefined : args[sourceIndex].startsWith('--source=')
    ? args[sourceIndex].slice('--source='.length) : args[sourceIndex + 1];
  const { parseWriteRequestId } = await import('../core/persistence/preconditions.ts');
  const { randomUUID } = await import('node:crypto');
  const { opError, operations } = await import('../core/operations.ts');
  const { reportPersistenceCliError } = await import('./persistence-delegate.ts');
  const json = args.includes('--json');
  let requestId: string;
  try {
    if (requestIndex >= 0 && (!requestValue || requestValue.startsWith('--'))) {
      throw opError('invalid_params', '--request-id requires a UUID.',
        `Give --request-id the UUID an earlier attempt of this forget printed, or omit it and ${purge.commandOnThisBrain('forget', String(id))} generates one.`);
    }
    if (sourceIndex >= 0 && (!sourceValue || sourceValue.startsWith('--'))) {
      throw opError('invalid_params', '--source requires a source ID.', `Give --source the id of the source that holds fact ${id}, e.g. --source default, or omit it to use the default source.`,
        { fix: { argv: ['gbrain', 'sources', 'list', '--json'], consent: [], actor: 'agent', why: 'Lists the source ids, read-only.', requires_exclusive: false } });
    }
    requestId = parseWriteRequestId(requestValue) ?? randomUUID();
  } catch (error) {
    if (await reportPersistenceCliError(error, json)) return;
    throw error;
  }
  const params: Record<string, unknown> = { id: String(id), request_id: requestId, ...(reason !== undefined ? { reason } : {}) };

  // v0.33: thin-client routing. Without this, `gbrain forget <id>` on a
  // thin-client install would call the local fence helper against the empty
  // local PGLite and report "No fact" while the real fact lives on the
  // remote brain.
  const cfg = tryLoadConfig();
  if (isThinClient(cfg)) {
    const { callRemoteTool, unpackToolResult } = await import('../core/mcp-client.ts');
    try {
      if (sourceValue) throw opError('invalid_params', '--source cannot override the remote memory writer grant.',
        'Drop --source: on a remote brain the connection\'s memory writer grant decides the source.',
        { fix: { argv: ['gbrain', 'forget', String(id), ...(reason !== undefined ? ['--reason', reason] : []), '--request-id', requestId], consent: [], actor: 'agent',
          requires_exclusive: false, why: `The same forget of fact ${id} without --source, under the same request id.` } });
      const raw = await callRemoteTool(cfg!, 'forget', params, { timeoutMs: 30_000 });
      const { withCommandNotices } = await import('../cli/op-notices.ts');
      const shown = withCommandNotices('forget', unpackToolResult(raw), json);
      const result = shown.result as { id: string; expired: boolean };
      if (json) console.log(JSON.stringify(result, null, 2));
      else process.stdout.write(result.expired ? `Forgot fact id=${id}\n` : `Fact id=${id} was already withdrawn\n`);
      if (shown.stderr) process.stderr.write(shown.stderr);
    } catch (error) {
      if (await reportPersistenceCliError(error, json)) return;
      console.error(error instanceof Error ? error.message : String(error));
      console.error(`Retry the same forget with --request-id ${requestId}.`);
      const { setCliExitVerdict } = await import('../core/cli-force-exit.ts');
      setCliExitVerdict(1);
    }
    return;
  }

  try {
    const { maybeDelegateLocalOperation } = await import('../core/persistence/local-client.ts');
    const { getCliOptions } = await import('../core/cli-options.ts');
    const cli = getCliOptions();
    const source = sourceValue ?? null;
    const delegated = await maybeDelegateLocalOperation('forget', params, cfg, {
      brain: cli.brain, source, timeoutMs: cli.timeoutMs ?? undefined, newRequestId: requestIndex < 0,
    });
    let result: {
      id: string;
      expired: boolean;
      also_expired?: string[];
      similar_active?: { candidates?: Array<{ fact_id: string; similarity: number }>; next?: string };
      stale_compiled_views?: Array<{ path: string; command: string; cwd: string }>;
    };
    const { captureOpNotice, withCommandNotices } = await import('../cli/op-notices.ts');
    if (delegated.handled) result = delegated.result as typeof result;
    else {
      const connected = typeof engine === 'function' ? await engine() : engine;
      const sourceId = await resolveSourceId(connected, source);
      const op = operations.find(operation => operation.name === 'forget')!;
      result = await op.handler({ engine: connected, config: cfg ?? { engine: 'pglite' }, remote: false,
        dryRun: false, sourceId, emitNotice: captureOpNotice, logger: { info: console.log, warn: console.warn, error: console.error } }, params) as typeof result;
    }
    const shown = withCommandNotices('forget', result, json, delegated.handled ? delegated.meta : undefined);
    result = shown.result as typeof result;
    const brain = (await import('../cli/fix-routing-provider.ts')).chosenBrain();
    if (json) console.log(JSON.stringify(brain ? { ...result, brain } : result, null, 2));
    else {
      const which = brain ? ` in brain ${brain}` : '';
      process.stdout.write(result.expired ? `Forgot fact id=${id}${which}\n` : `Fact id=${id} was already withdrawn${which}\n`);
      if (result.also_expired?.length) process.stdout.write(`Same text, so also forgotten: ${result.also_expired.map(other => `#${other}`).join(', ')}\n`);
      const similar = result.similar_active;
      if (similar?.candidates?.length) {
        process.stdout.write(`Close matches still active: ${similar.candidates.map(c => `#${c.fact_id} (${c.similarity})`).join(', ')}\n`);
      }
      if (similar?.next) {
        const [{ directiveBlock }, { isHumanStderr }] = await Promise.all([import('../core/agent-markers.ts'), import('../core/interaction.ts')]);
        process.stderr.write(directiveBlock({ next: similar.next }, { human: isHumanStderr() }));
      }
      if (Array.isArray(result.stale_compiled_views) && result.stale_compiled_views.length > 0) {
        const { formatStaleCompiledViewsWarning } = await import('../core/context/compiled-core.ts');
        process.stderr.write(formatStaleCompiledViewsWarning(result.stale_compiled_views));
      }
    }
    if (shown.stderr) process.stderr.write(shown.stderr);
  } catch (error) {
    if (await reportPersistenceCliError(error, json)) return;
    throw error;
  }
}

function renderToday(rows: FactRow[], windowStart: Date | null): string {
  if (rows.length === 0) {
    return '# Hot memory — today\n\nNo facts captured today yet.\n';
  }
  const day = windowStart ?? new Date();
  const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
  const byEntity = new Map<string, FactRow[]>();
  for (const r of rows) {
    const k = r.entity_slug ?? '(no entity)';
    const arr = byEntity.get(k) ?? [];
    arr.push(r);
    byEntity.set(k, arr);
  }
  const parts: string[] = [`# Hot memory — ${date}`, ''];
  for (const [entity, group] of byEntity) {
    parts.push(`## ${entity}`);
    for (const r of group) {
      const icon = KIND_ICON[r.kind];
      const ageStr = r.valid_from ? humanAge(r.valid_from) : `saved ${humanAge(r.created_at)}`;
      const conf = effectiveConfidence(r).toFixed(2);
      parts.push(`- ${icon} ${r.fact} (${r.kind}, ${ageStr}, conf ${conf})`);
    }
    parts.push('');
  }
  return parts.join('\n');
}

function renderSupersessions(rows: FactRow[]): string {
  if (rows.length === 0) {
    return '# Supersessions — none\n\nNo facts have been auto-superseded.\n';
  }
  const parts = ['# Supersession audit log', ''];
  for (const r of rows) {
    const expired = r.expired_at?.toISOString() ?? '?';
    parts.push(`- id=${r.id} expired=${expired} superseded_by=${r.superseded_by ?? '?'}`);
    parts.push(`  was: ${r.fact}`);
  }
  return parts.join('\n') + '\n';
}

function renderHumanList(rows: FactRow[]): string {
  if (rows.length === 0) return 'No matching facts.\n';
  const parts: string[] = [];
  for (const r of rows) {
    const icon = KIND_ICON[r.kind];
    const src = r.source_id ? `[${r.source_id}] ` : '';
    const tag = r.entity_slug ? `[${r.entity_slug}] ` : '';
    const conf = effectiveConfidence(r).toFixed(2);
    const expired = r.expired_at ? ' (expired)' : '';
    const dated = r.valid_from ? r.valid_from.toISOString().slice(0, 10) : `saved ${r.created_at.toISOString().slice(0, 10)}`;
    parts.push(`${icon} id=${r.id} ${src}${tag}${r.fact} (${r.kind}, ${dated}, conf ${conf})${expired}`);
  }
  return parts.join('\n') + '\n';
}

function renderAsContext(rows: FactRow[]): string {
  if (rows.length === 0) return '<!-- gbrain hot memory: empty -->\n';
  const parts = ['<!-- gbrain hot memory (auto-injected) -->', ''];
  for (const r of rows) {
    const icon = KIND_ICON[r.kind];
    const tag = r.entity_slug ? ` [${r.entity_slug}]` : '';
    const ageStr = r.valid_from ? humanAge(r.valid_from) : `saved ${humanAge(r.created_at)}`;
    parts.push(`- ${icon}${tag} ${r.fact} (${r.kind}, ${ageStr})`);
  }
  return parts.join('\n');
}

function humanAge(when: Date, now: Date = new Date()): string {
  const ms = now.getTime() - when.getTime();
  if (ms < 0) return 'in future';
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}
