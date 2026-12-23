/**
 * gbrain waiting / gbrain loops — the open-loop engine's human CLI.
 *
 *   gbrain waiting [--top N] [--json] [--stale-ok]
 *     The killer output: ranked people waiting on you, what you promised,
 *     evidence quotes + Gmail deep links, entity-card context.
 *     REFUSES (with the exact fix) when the google sources haven't synced
 *     within 24h — stale-but-confident output on a trust-critical surface is
 *     worse than none (outside-voice F2). --stale-ok bypasses.
 *
 *   gbrain loops list [--status s] [--type t] [--json]
 *   gbrain loops show <id> [--json]
 *   gbrain loops done <id> / drop <id>
 *   gbrain loops drop sender <email> [--source <id>] [--note <text>] [--dry-run]
 *   gbrain loops mute <sender|thread> <value> [--source <id>] [--dry-run]
 *   gbrain loops unmute <sender|thread> <value> [--source <id>] [--dry-run]
 *   gbrain loops hide <id> | share <id> [--json]
 *   gbrain loops read-older [--source <id>] [--dry-run | --yes] [--max-usd <n>]
 *
 * All paths but read-older dispatch through the trusted-local op layer (handleToolCall,
 * remote:false) so CLI and MCP share one behavior. Reads default to the
 * `__all__` brain span (loops live in google sources, not 'default' — an
 * unqualified dispatch would silently scope to 'default' and answer "You are
 * clean" while people wait); `--source <id>` narrows explicitly.
 */

import type { BrainEngine } from '../core/engine.ts';
import { handleToolCall } from '../mcp/server.ts';
import { unreadMailLines, type UnreadMail } from '../core/google/unread-mail.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { ALL_SOURCES } from '../core/source-id.ts';
import { exitCliError, usageError, writeCliError } from '../cli/cli-error.ts';
import { opError } from '../core/ops/contract.ts';
import { LOOPS_SUBCOMMANDS, ROUTERS, subcommandHelpRequested } from '../cli/subcommands.ts';

export { LOOPS_SUBCOMMANDS as SUBCOMMANDS } from '../cli/subcommands.ts';

export function printUsage(): void {
  process.stdout.write(
    [
      'gbrain loops — inspect and manage open loops',
      '  list  [--status open|done|dropped|stale] [--type <loop_type>] [--source <id>] [--json]',
      '  show  <id> [--json]',
      '  done  <id> [--note <text>]   mark handled',
      '  drop  <id> [--note <text>]   not going to do it',
      '  drop  sender <email> [--source <id>] [--note <text>] [--dry-run]',
      '        close every open reply-owed loop from one sender (preview with --dry-run; cannot be undone)',
      '  mute  sender <email> | thread <thread-id>   [--source <id>] [--dry-run]',
      '        stop new loops and close its open reply-owed loops',
      '  unmute sender <email> | thread <thread-id>  [--source <id>] [--dry-run]',
      '        undo a mute; loops it closed are re-checked on the next sync',
      '  hide  <id>   keep a loop from other readers of this brain; you still see it here',
      '  share <id>   undo hide',
      '  read-older    [--source <id>] [--dry-run | --yes] [--max-usd <n>]',
      '        check mail from before automatic checking for promises (paid; shows count and cost, then asks)',
      '',
      'The ranked digest lives at: gbrain waiting',
    ].join('\n') + '\n',
  );
}

function sourceFlag(args: string[]): string | undefined {
  const i = args.indexOf('--source');
  return i !== -1 ? args[i + 1] : undefined;
}

function parseStrictLoopFlags(
  sub: string,
  rest: string[],
  valuedFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
  json: boolean,
): { positionals: string[]; values: Map<string, string>; bools: Set<string> } {
  const positionals: string[] = [];
  const values = new Map<string, string>();
  const bools = new Set<string>();
  let endOfOptions = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!endOfOptions && a === '--') {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions) {
      if (boolFlags.has(a)) {
        bools.add(a);
        continue;
      }
      if (valuedFlags.has(a)) {
        const next = rest[++i];
        if (next === undefined || next.startsWith('--')) {
          exitCliError(
            usageError(`'${a}' requires a value for \`gbrain loops ${sub}\`.`, `Pass a value immediately after ${a}.`),
            'loops',
            { json },
          );
        }
        values.set(a, next);
        continue;
      }
      if (a.startsWith('--')) {
        const allowed = [...valuedFlags, ...boolFlags].join(', ');
        exitCliError(
          usageError(
            `Unsupported flag '${a.split('=')[0]}' for \`gbrain loops ${sub}\`.`,
            `Allowed flags for \`gbrain loops ${sub}\`: ${allowed}.`,
          ),
          'loops',
          { json },
        );
      }
    }
    positionals.push(a);
  }
  return { positionals, values, bools };
}

/** Non-archived sources whose config says kind=google (mute's default scope). */
async function googleSourceIds(engine: BrainEngine): Promise<string[]> {
  const rows = await engine.executeRaw<{ id: string; config: unknown }>(
    `SELECT id, config FROM sources WHERE archived IS NOT TRUE`,
    [],
  );
  return rows
    .filter((r) => {
      const c =
        typeof r.config === 'string'
          ? (JSON.parse(r.config) as Record<string, unknown>)
          : ((r.config ?? {}) as Record<string, unknown>);
      return c.kind === 'google';
    })
    .map((r) => r.id);
}

interface WaitingLoopItem {
  id: number;
  loop_type: string;
  summary: string;
  due_at: string | null;
  last_activity_at?: string;
  quote?: string;
  deep_link?: string;
  page_slug: string | null;
}

interface WaitingNoCounterparty {
  loop_count: number;
  by_type?: Record<string, number>;
  loops?: WaitingLoopItem[];
  loops_omitted?: number;
}

interface WaitingHeldItem {
  source_id: string;
  key: string;
  sender: string | null;
  subject?: string | null;
  retry_command: string;
}

export interface WaitingResult {
  groups: Array<{
    counterparty: string;
    loop_count: number;
    nearest_due_at: string | null;
    loops: WaitingLoopItem[];
    loops_omitted?: number;
    context?: { summary?: string; last_touched?: { last_timeline_date?: string | null } };
  }>;
  /** #5871: loops that name no counterparty, listed apart from the people; null when none. */
  no_counterparty?: WaitingNoCounterparty | null;
  /** #5012: open reply-owed loops the automated-mail rule would not have opened; null when none. */
  withheld_noise?: { loop_count: number; sender_count: number; senders: Array<{ email: string; open_loops: number; preview_command: string }> } | null;
  count: number;
  stale: boolean;
  sources: Array<{ id: string; last_sync_at: string | null; stale: boolean }>;
  stale_sources?: string[];
  /** `partial` when a held Gmail thread falls inside the window (listed in `held`) or imported mail was not read yet (`unread_mail`). */
  completeness?: 'complete' | 'partial';
  held?: WaitingHeldItem[];
  /** #13281: imported mail no model has read for promises, per source; absent when none. */
  unread_mail?: UnreadMail[];
  no_chat_model?: boolean;
  no_google_sources?: boolean | null;
  redacted?: boolean;
  as_of?: string;
  text?: string;
}

function renderClientLoopLine(lines: string[], l: WaitingLoopItem, nowMs: number): void {
  const due = l.due_at ? ` — due ${String(l.due_at).slice(0, 10)}` : '';
  const activityMs = l.last_activity_at ? Date.parse(l.last_activity_at) : NaN;
  const ageDays = Number.isFinite(activityMs) ? Math.max(0, Math.floor((nowMs - activityMs) / 86_400_000)) : NaN;
  const age = Number.isFinite(ageDays) ? ` (${ageDays}d)` : '';
  const idTag = Number.isSafeInteger(l.id) ? ` (#${l.id})` : '';
  lines.push(`- [${l.loop_type}] ${l.summary}${age}${due}${idTag}`);
  if (l.quote) lines.push(`  > "${l.quote}"`);
  if (l.deep_link) lines.push(`  ${l.deep_link}`);
}

function renderClientPartialLines(held: WaitingHeldItem[], thinClient: boolean): string[] {
  const lines = held.slice(0, 10).map((h) =>
    `  - ${h.key}${h.sender ? ` from ${h.sender}` : ''}${h.subject ? `: ${h.subject}` : ''}`,
  );
  if (held.length > 10) lines.push(`  +${held.length - 10} more`);
  for (const command of [...new Set(held.map((h) => h.retry_command).filter(Boolean))]) {
    lines.push(thinClient ? `  Re-attempt them on the brain host: ${command}` : `  Re-attempt them: ${command}`);
  }
  return lines;
}

function renderClientNoCounterparty(lines: string[], none: WaitingNoCounterparty | null | undefined, nowMs: number): void {
  if (!none) return;
  const types = none.by_type
    ? Object.entries(none.by_type).map(([type, n]) => `${type} ${n}`).join(', ')
    : '';
  lines.push('', `## No counterparty (${none.loop_count} open${types ? `: ${types}` : ''})`);
  for (const l of none.loops ?? []) renderClientLoopLine(lines, l, nowMs);
  if ((none.loops_omitted ?? 0) > 0) lines.push(`+${none.loops_omitted} more`);
}

/**
 * Deterministic client-side summary renderer for `gbrain waiting` when the
 * remote server omits `result.text` (redacted remote `open_loops` payloads).
 * Never falls back to "No open loops." when `result.count > 0`.
 */
export function renderWaitingSummary(result: WaitingResult, opts: { thinClient?: boolean } = {}): string {
  const thinClient = opts.thinClient === true;
  const parsedAsOf = result.as_of ? Date.parse(result.as_of) : NaN;
  const nowMs = Number.isFinite(parsedAsOf) ? parsedAsOf : Date.now();
  const lines: string[] = [];
  const groups = Array.isArray(result.groups) ? result.groups : [];
  const none = result.no_counterparty ?? null;
  const held = Array.isArray(result.held) ? result.held : [];
  const unread = Array.isArray(result.unread_mail) ? result.unread_mail : [];
  const missing = [...renderClientPartialLines(held, thinClient), ...unreadMailLines(unread, result.no_chat_model === true, thinClient)];
  const partialStaleSources = Array.isArray(result.stale_sources) ? result.stale_sources : [];
  const noGoogleSources = result.no_google_sources;

  if (noGoogleSources === null) {
    lines.push('⚠ the sources could not be read — whether a google source exists and when it last synced are unknown.');
  } else if (result.stale) {
    lines.push('⚠ google sources have not synced recently — this may be out of date.');
  } else if (partialStaleSources.length > 0) {
    lines.push(`⚠ some google sources have not synced recently — this may be out of date: ${partialStaleSources.join(', ')}.`);
  }

  const partial = result.completeness === 'partial';
  const what = noGoogleSources === null
    ? 'the sources could not be read, so held mail is unknown.'
    : held.length > 0
      ? `${held.length} held item(s) could not be imported:`
      : unread.length > 0 ? 'some mail was not read for promises yet:'
      : 'the held-item state could not be read.';

  if (partial && groups.length === 0 && !none && !(result.count > 0)) {
    lines.push(`No open loops found, but coverage is partial: ${what}`, ...missing);
    return lines.join('\n');
  }
  if (partial) {
    lines.push(`⚠ Coverage is partial: ${what}`, ...missing, '');
  }

  if (groups.length === 0 && none) {
    lines.push('No person is waiting on you; these open loops name no counterparty:');
    renderClientNoCounterparty(lines, none, nowMs);
    return lines.join('\n');
  }

  if (groups.length === 0) {
    if (result.count > 0) {
      lines.push(`${result.count} open loop(s) found (run \`gbrain loops list\` or \`gbrain waiting --json\` for details).`);
      return lines.join('\n');
    }
    if (noGoogleSources === true) {
      lines.push(
        thinClient
          ? 'No google source is connected in this scope — the open-loop engine has nothing to read, so this is NOT "inbox clean". Ask the brain host operator to connect a google source (or check granted sources with `gbrain sources list`).'
          : 'No google source is connected in this scope — the open-loop engine has nothing to read, so this is NOT "inbox clean". Connect one with: gbrain google setup (see docs/guides/google-connect.md).',
      );
      return lines.join('\n');
    }
    lines.push('No open loops — no unanswered threads older than 24h and no tracked promises. You are clean.');
    return lines.join('\n');
  }

  lines.push(`${groups.length} ${groups.length === 1 ? 'person is' : 'people are'} waiting on you:`);
  for (const g of groups) {
    lines.push('', `## ${g.counterparty} (${g.loop_count} open)`);
    for (const l of g.loops ?? []) renderClientLoopLine(lines, l, nowMs);
    if ((g.loops_omitted ?? 0) > 0) lines.push(`+${g.loops_omitted} more`);
  }
  renderClientNoCounterparty(lines, none, nowMs);
  return lines.join('\n');
}

/** Runs the open_loops read: in this process, or through the serve that owns the brain (`gbrain waiting` under a live PGLite serve). */
export type OpenLoopsCall = (params: Record<string, unknown>, sourceId: string) => Promise<unknown>;

export async function runWaiting(
  engine: BrainEngine | OpenLoopsCall,
  args: string[],
  opts: { thinClient?: boolean } = {},
): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(
      [
        'gbrain waiting — who is waiting on you, what you promised, the context to respond',
        '  --top N        max counterparties (default 3)',
        '  --source <id>  scope to one source (default: every source in the brain)',
        '  --json         agent envelope (groups, staleness, completeness, held items, sources)',
        '  --stale-ok     show possibly-outdated loops even when google sources have not synced in 24h',
        '  --as-of <iso>  rank and age loops as of this time (default: now), to reproduce an order',
        '',
        'Manage loops: gbrain loops --help · Setup: gbrain google setup · Docs: docs/guides/open-loops.md',
      ].join('\n') + '\n',
    );
    return;
  }
  const json = args.includes('--json');
  const staleOk = args.includes('--stale-ok');
  const topIdx = args.indexOf('--top');
  const top = topIdx !== -1 ? Number(args[topIdx + 1]) || 3 : 3;
  const asOfIdx = args.indexOf('--as-of');

  const thinClient = opts.thinClient === true;
  const params = { group_by: 'counterparty', limit: top, include_context: true, ...(asOfIdx !== -1 ? { as_of: args[asOfIdx + 1] } : {}) };
  const sourceId = sourceFlag(args) ?? ALL_SOURCES;
  const result = (typeof engine === 'function'
    ? await engine(params, sourceId)
    : await handleToolCall(engine, 'open_loops', params, { sourceId })) as WaitingResult;

  if (result.stale && !staleOk) {
    const staleSrc = (result.sources ?? []).filter((s) => s.stale);
    const hostCmd = staleSrc[0] ? `gbrain sync --source ${staleSrc[0].id}` : 'gbrain sync --all';
    const lines = thinClient
      ? [
          'Refusing to answer from stale data — every google source is out of date:',
          ...staleSrc.map(
            (s) => `  ${s.id}: last successful sync ${s.last_sync_at ?? 'never'}`,
          ),
          '',
          ...(staleSrc.length <= 1
            ? [`Fix: ask the brain host operator to run \`${hostCmd}\` on the brain host, or pass \`--stale-ok\`.`]
            : [
                'Fix: ask the brain host operator to run on the brain host, then retry:',
                ...staleSrc.map((s) => `  gbrain sync --source ${s.id}`),
                '',
                '(or pass --stale-ok to see the possibly-outdated loops anyway)',
              ]),
        ]
      : [
          'Refusing to answer from stale data — every google source is out of date:',
          ...staleSrc.map(
            (s) => `  ${s.id}: last successful sync ${s.last_sync_at ?? 'never'}`,
          ),
          '',
          'Fix: run a sync first, then retry:',
          ...staleSrc.map((s) => `  gbrain sync --source ${s.id}`),
          '',
          '(or pass --stale-ok to see the possibly-outdated loops anyway)',
        ];
    if (json) {
      process.stdout.write(
        JSON.stringify(
          {
            ok: false,
            status: 'stale',
            sources: result.sources,
            next_action: thinClient
              ? {
                  actor: 'host_admin',
                  next: 'tell_user_to_run',
                  command: hostCmd,
                  message: `Ask the brain host operator to run \`${hostCmd}\` on the brain host, or pass \`--stale-ok\`. `.trim(),
                }
              : { command: hostCmd },
          },
          null,
          2,
        ) + '\n',
      );
    } else {
      process.stderr.write(lines.join('\n') + '\n');
    }
    setCliExitVerdict(1);
    return;
  }

  if (json) {
    process.stdout.write(JSON.stringify({ ok: true, status: 'ok', ...result }, null, 2) + '\n');
    return;
  }
  const body = typeof result.text === 'string' && result.text.length > 0
    ? result.text
    : renderWaitingSummary(result, { thinClient });
  process.stdout.write(body + '\n');
  const noise = result.withheld_noise;
  if (noise) {
    process.stdout.write(`\n${noise.loop_count} open reply-owed loop(s) come from ${noise.sender_count} sender(s) whose mail is automated; `
      + `the detector would not open them now. Preview closing them, sender by sender${thinClient ? ' (on the brain host)' : ''}:\n`
      + noise.senders.slice(0, 10).map((x) => `  ${x.preview_command}   (${x.open_loops})`).join('\n') + '\n'
      + (noise.sender_count > 10 ? `  … and ${noise.sender_count - 10} more sender(s); every sender: gbrain waiting --json\n` : ''));
  }
  if ((result.groups?.length ?? 0) > 0 || result.no_counterparty) {
    const muteHint = thinClient
      ? 'gbrain loops mute sender <email> --source <id>'
      : 'gbrain loops mute sender <email>';
    process.stdout.write(
      `\n(close: gbrain loops done <id> · mute a sender: ${muteHint} · details: gbrain loops list)\n`,
    );
  }
}

/**
 * `loops show <id>`: asks open_loops for that one id rather than scanning a
 * listed page, so the loop is found at any status and any recency rank.
 * `--status` / `--type` still narrow, and the source span is the same one
 * `loops list` reads.
 */
export type LoopToolCaller = (
  tool: 'open_loops' | 'loops_close' | 'loops_mute' | 'loops_unmute',
  params: Record<string, unknown>,
  localSourceId?: string,
) => Promise<unknown>;

function refuseThinClientLoops(
  sub: string,
  argv: string[],
  message: string,
  suggestion: string,
  why: string,
  json: boolean,
): never {
  exitCliError(
    opError('requires_local_engine', message, suggestion, {
      why,
      fix: {
        argv,
        consent: [],
        actor: 'host_admin',
        requires_exclusive: false,
        why,
      },
    }),
    'loops',
    { json },
  );
}

async function showLoop(
  call: LoopToolCaller,
  rest: string[],
  narrowing: Record<string, unknown>,
  explicitSource: string | undefined,
  thinClient: boolean,
  json: boolean,
): Promise<void> {
  const { positionals } = parseStrictLoopFlags(
    'show',
    rest,
    new Set(['--status', '--type', '--source']),
    new Set(['--json']),
    json,
  );
  const token = positionals.length === 1 && /^\d+$/.test(positionals[0]!) ? positionals[0] : undefined;
  const loopId = token === undefined ? NaN : Number(token);
  if (!Number.isSafeInteger(loopId) || loopId < 1) {
    exitCliError(usageError('gbrain loops show needs a loop id of 1 or more.',
      'Usage: gbrain loops show <id> [--json]. Example: gbrain loops show 42 (`gbrain loops list` prints ids).'), 'loops', { json });
  }
  const { loops } = (await call(
    'open_loops',
    {
      group_by: 'none',
      id: loopId,
      ...narrowing,
      ...(thinClient && explicitSource ? { source_id: explicitSource } : {}),
    },
    thinClient ? undefined : (explicitSource ?? ALL_SOURCES),
  )) as { loops: Array<Record<string, unknown>> };
  const loop = Array.isArray(loops) ? loops.find((l) => Number(l.id) === loopId) : undefined;
  if (loop === undefined) {
    setCliExitVerdict(writeCliError(opError('not_found', `No loop ${loopId} in the sources this command reads.`,
      'Run `gbrain loops list` to see loop ids.', {
        why: 'A loop in a source this command does not read, or one excluded by --status or --type, is reported the same way as an id that does not exist.',
        fix: { argv: ['gbrain', 'loops', 'list'], consent: [], actor: 'agent', why: 'Prints the loops this command can read, with their ids.', requires_exclusive: false },
      }), 'loops', { json }));
    return;
  }
  if (json) {
    process.stdout.write(JSON.stringify({ ok: true, status: 'ok', loop }, null, 2) + '\n');
    return;
  }
  const due = loop.due_at ? `  due ${String(loop.due_at).slice(0, 10)}` : '';
  process.stdout.write(`#${String(loop.id)} [${String(loop.loop_type)}] ${String(loop.status)}${due}\n${String(loop.summary)}\n`);
  const quote = (loop as { quote?: string }).quote;
  if (quote) process.stdout.write(`> "${quote}"\n`);
  const link = (loop as { deep_link?: string }).deep_link;
  if (link) process.stdout.write(`${link}\n`);
}

function idList(ids: number[]): string {
  if (ids.length === 0) return '';
  return `: ${ids.slice(0, 20).join(', ')}${ids.length > 20 ? `, +${ids.length - 20} more` : ''}`;
}

/**
 * #5012: `gbrain loops drop sender <email>` closes every open reply-owed
 * (unanswered_inbound) loop from one sender as `dropped`, one `loops_close`
 * per loop, so each id reports its own outcome. `--dry-run` is the consent
 * step: it lists the ids and count and changes nothing. A drop is final: no
 * command reopens a dropped loop (`mute` is the reversible path).
 */
async function dropSender(engine: BrainEngine, rest: string[], json: boolean): Promise<void> {
  const email = rest[1]?.trim().toLowerCase();
  if (!email || email.startsWith('-') || !email.includes('@')) {
    exitCliError(usageError('gbrain loops drop sender needs an email address.',
      'Usage: gbrain loops drop sender <email> [--source <id>] [--note <text>] [--dry-run]. Preview first with --dry-run.'), 'loops', { json });
  }
  const source = sourceFlag(rest);
  const noteIdx = rest.indexOf('--note');
  const note = noteIdx !== -1 ? rest[noteIdx + 1] : undefined;
  const { listSenderInboundLoops } = await import('../core/loops/loops-store.ts');
  const loops = await listSenderInboundLoops(engine, email!, source ? [source] : null);
  const ids = loops.map((l) => l.id);
  const apply = `gbrain loops drop sender ${email}${source ? ` --source ${source}` : ''}${note !== undefined ? ` --note ${JSON.stringify(note)}` : ''}`;
  if (rest.includes('--dry-run')) {
    if (json) {
      process.stdout.write(JSON.stringify({ ok: true, status: 'dry_run', sender: email, source_id: source ?? null, would_close: ids, count: ids.length,
        ...(ids.length > 0 ? { apply_command: apply } : {}) }, null, 2) + '\n');
    } else if (ids.length === 0) {
      process.stdout.write(`No open reply-owed loops from ${email}. Nothing to drop.\n`);
    } else {
      process.stdout.write(`Dry run: ${ids.length} open reply-owed loop(s) from ${email} would be dropped${idList(ids)}. Nothing changed.\n`
        + `To drop them (cannot be undone): ${apply}\n`);
    }
    return;
  }
  const closed: number[] = [];
  const failed: Array<{ id: number; reason: string }> = [];
  for (const loop of loops) {
    try {
      const result = (await handleToolCall(engine, 'loops_close', { id: loop.id, status: 'dropped', source_id: loop.source_id,
        note: note ?? `drop sender ${email}` })) as { closed: boolean; reason?: string };
      if (result.closed) closed.push(loop.id);
      else failed.push({ id: loop.id, reason: result.reason ?? 'not_closed' });
    } catch (e) {
      failed.push({ id: loop.id, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  if (json) {
    process.stdout.write(JSON.stringify({ ok: failed.length === 0, status: failed.length === 0 ? 'dropped' : 'partial', sender: email,
      source_id: source ?? null, closed, failed, count: closed.length }, null, 2) + '\n');
  } else {
    process.stdout.write(`Dropped ${closed.length} open reply-owed loop(s) from ${email}${idList(closed)}.\n`
      + (failed.length > 0 ? `${failed.length} could not be dropped: ${failed.slice(0, 10).map((f) => `${f.id} (${f.reason})`).join(', ')}\n` : '')
      + (closed.length > 0 ? `To stop new loops from this sender too: gbrain loops mute sender ${email}${source ? ` --source ${source}` : ''}\n` : ''));
  }
  if (failed.length > 0) setCliExitVerdict(1);
}

export async function runLoops(
  engine: BrainEngine | null,
  args: string[],
  opts?: { thinClient?: boolean; remoteMcpUrl?: string; call?: LoopToolCaller },
): Promise<void> {
  const [first, ...rest] = args;
  const sub = first as (typeof LOOPS_SUBCOMMANDS)[number] | undefined;
  const json = rest.includes('--json') || args.includes('--json');

  // cli.ts answers help before dispatch (#6114 router, #6521: `loops show --help` used to exit 2 "needs a loop id").
  if (!sub || subcommandHelpRequested(args, ROUTERS.loops)) {
    printUsage();
    return;
  }

  const thinClient = opts?.thinClient === true;
  const call: LoopToolCaller =
    opts?.call ??
    (async (tool, params, localSourceId) =>
      handleToolCall(engine!, tool, params, localSourceId !== undefined ? { sourceId: localSourceId } : undefined));

  if (sub === 'list' || sub === 'show') {
    const statusIdx = rest.indexOf('--status');
    const typeIdx = rest.indexOf('--type');
    const narrowing = {
      ...(statusIdx !== -1 ? { status: rest[statusIdx + 1] } : {}),
      ...(typeIdx !== -1 ? { loop_type: rest[typeIdx + 1] } : {}),
    };
    const explicitSource = sourceFlag(rest);
    if (sub === 'show') {
      await showLoop(call, rest, narrowing, explicitSource, thinClient, json);
      return;
    }
    const result = (await call(
      'open_loops',
      {
        group_by: 'none',
        limit: 200,
        ...narrowing,
        ...(thinClient && explicitSource ? { source_id: explicitSource } : {}),
      },
      thinClient ? undefined : (explicitSource ?? ALL_SOURCES),
    )) as { loops: Array<Record<string, unknown>>; count: number; truncated: boolean };
    if (json) {
      process.stdout.write(JSON.stringify({ ok: true, status: 'ok', ...result }, null, 2) + '\n');
      return;
    }
    if (result.loops.length === 0) {
      process.stdout.write('No loops match.\n');
      return;
    }
    for (const l of result.loops) {
      const due = l.due_at ? `  due ${String(l.due_at).slice(0, 10)}` : '';
      process.stdout.write(`#${String(l.id).padEnd(5)} [${String(l.loop_type)}]${due}  ${String(l.summary)}\n`);
    }
    if (result.truncated) process.stdout.write(`Showing the ${result.loops.length} most recently active of ${result.count}${result.count >= 500 ? '+' : ''} matching loops.\n`);
    return;
  }

  if (sub === 'hide' || sub === 'share') {
    const { positionals } = parseStrictLoopFlags(sub, rest, new Set(), new Set(['--json']), json);
    const id = positionals.length === 1 && /^\d+$/.test(positionals[0]!) ? Number(positionals[0]) : NaN;
    if (!Number.isSafeInteger(id) || id < 1) {
      exitCliError(usageError(`gbrain loops ${sub} needs a loop id of 1 or more.`,
        `Usage: gbrain loops ${sub} <id> [--json]. Example: gbrain loops ${sub} 42 (\`gbrain loops list\` prints ids).`), 'loops', { json });
    }
    if (thinClient) {
      refuseThinClientLoops(sub, ['gbrain', 'loops', sub, String(id)],
        `\`gbrain loops ${sub}\` requires a local engine (thin-client of ${opts?.remoteMcpUrl ?? 'remote'}); run it on the brain host.`,
        `Ask the brain host operator to run \`gbrain loops ${sub} ${id}\` on the brain host.`,
        'Who may read a loop is decided on the brain host; it has no remote MCP op.', json);
    }
    const { setLoopOwnerOnly } = await import('../core/loops/loops-store.ts');
    const changed = await setLoopOwnerOnly(engine!, id, sub === 'hide');
    if (changed === null) {
      setCliExitVerdict(writeCliError(opError('not_found', `No loop ${id}.`, 'Run `gbrain loops list` to see loop ids.', {
        why: 'No loop has this id.',
        fix: { argv: ['gbrain', 'loops', 'list'], consent: [], actor: 'agent', why: 'Prints the loops this command can read, with their ids.', requires_exclusive: false },
      }), 'loops', { json }));
      return;
    }
    const undo = `gbrain loops ${sub === 'hide' ? 'share' : 'hide'} ${id}`;
    if (json) process.stdout.write(JSON.stringify({ ok: true, status: sub === 'hide' ? 'hidden' : 'shared', id, changed, undo_command: undo }, null, 2) + '\n');
    else process.stdout.write(`Loop ${id} is ${sub === 'hide' ? 'hidden from other readers of this brain' : 'shown to every reader of its source'}${changed ? '' : ' already'}. Undo: ${undo}\n`);
    return;
  }

  if (sub === 'read-older') {
    if (thinClient) {
      refuseThinClientLoops(sub, ['gbrain', 'loops', 'read-older'],
        `\`gbrain loops read-older\` runs on the brain host (this is a thin client of ${opts?.remoteMcpUrl ?? 'remote'}).`,
        'Ask the brain host operator to run `gbrain loops read-older` there.',
        'It spends money with the brain host\'s chat model, so the host\'s owner approves it.', json);
    }
    await (await import('./loops-read-older.ts')).readOlderMail(engine!, rest);
    return;
  }

  if (sub === 'drop' && rest[0] === 'sender') {
    if (thinClient) {
      const email = rest[1]?.trim();
      const source = sourceFlag(rest);
      const hostArgv = [
        'gbrain',
        'loops',
        'drop',
        'sender',
        ...(email && !email.startsWith('-') ? [email] : ['<email>']),
        ...(source ? ['--source', source] : []),
        ...(rest.includes('--dry-run') ? ['--dry-run'] : []),
      ];
      refuseThinClientLoops(
        'drop sender',
        hostArgv,
        `\`gbrain loops drop sender\` requires a local engine (thin-client of ${opts?.remoteMcpUrl ?? 'remote'}); run it on the brain host.`,
        'Ask the brain host operator to run `gbrain loops drop sender <email>` on the brain host, or close individual loops remotely with `gbrain loops drop <id>` / mute with `gbrain loops mute sender <email> --source <id>`.',
        'Bulk dropping every open loop from a sender scans the local loops table directly; it has no remote MCP op.',
        json,
      );
    }
    await dropSender(engine!, rest, json);
    return;
  }

  if (sub === 'done' || sub === 'drop') {
    const { positionals, values, bools } = parseStrictLoopFlags(
      sub,
      rest,
      new Set(['--note', '--source']),
      new Set(['--json', '--dry-run']),
      json,
    );
    const rawId = positionals.length === 1 && /^\d+$/.test(positionals[0]!) ? positionals[0] : undefined;
    const id = rawId === undefined ? NaN : Number(rawId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      console.error(`Usage: gbrain loops ${sub} <id>`);
      process.exit(2);
    }
    if (bools.has('--dry-run')) {
      exitCliError(
        usageError(
          `\`gbrain loops ${sub} <id>\` does not support --dry-run.`,
          `Remove --dry-run to mark loop ${id} ${sub === 'done' ? 'done' : 'dropped'}, or inspect it first with \`gbrain loops show ${id}\`.`,
        ),
        'loops',
        { json },
      );
    }
    const note = values.get('--note');
    const explicitSource = values.get('--source');
    const result = (await call(
      'loops_close',
      {
        id,
        status: sub === 'done' ? 'done' : 'dropped',
        ...(note !== undefined ? { note } : {}),
        ...(explicitSource ? { source_id: explicitSource } : {}),
      },
      thinClient ? undefined : ALL_SOURCES,
    )) as { closed: boolean; reason?: string; status?: string };
    if (json) {
      // Envelope `status` is the outcome; the loop's terminal state rides as
      // `loop_status` (spreading the op result last would clobber the envelope).
      const { status: loopStatus, ...opResult } = result;
      process.stdout.write(
        JSON.stringify(
          {
            ok: result.closed,
            ...opResult,
            status: result.closed ? 'closed' : 'not_closed',
            ...(loopStatus !== undefined ? { loop_status: loopStatus } : {}),
          },
          null,
          2,
        ) + '\n',
      );
    } else {
      process.stdout.write(result.closed ? `Loop ${id} ${sub === 'done' ? 'done' : 'dropped'}.\n` : `Not closed: ${result.reason}\n`);
    }
    if (!result.closed) setCliExitVerdict(1);
    return;
  }

  if (sub === 'mute' || sub === 'unmute') {
    const kind = rest[0];
    const value = rest[1];
    if ((kind !== 'sender' && kind !== 'thread') || !value) {
      console.error(`Usage: gbrain loops ${sub} sender <email> | thread <thread-id> [--source <id>]`);
      process.exit(2);
    }
    // A suppression row is only consulted by the detector inside ITS source —
    // an unqualified mute/unmute must land in the google source, never
    // 'default'. Both directions share this resolution so an unmute can never
    // aim at a different source than the mute it is reversing.
    const dryRun = rest.includes('--dry-run');
    let sourceId = sourceFlag(rest);
    if (!sourceId) {
      if (thinClient) {
        refuseThinClientLoops(
          sub,
          ['gbrain', 'loops', sub, kind, value, ...(dryRun ? ['--dry-run'] : [])],
          `\`gbrain loops ${sub}\` without --source requires a local engine (thin-client of ${opts?.remoteMcpUrl ?? 'remote'}); pass --source <id> or run on the brain host.`,
          `Pass --source <id> naming your google source (e.g. \`gbrain loops ${sub} ${kind} ${value} --source <id>${dryRun ? ' --dry-run' : ''}\`, from \`gbrain sources list\`), or ask the brain host operator to run it on the brain host.`,
          'Auto-detecting the sole google source queries the local sources table directly; on a thin client pass --source <id> explicitly or run on the brain host.',
          json,
        );
      }
      const gs = await googleSourceIds(engine!);
      if (gs.length === 1) sourceId = gs[0];
      else {
        console.error(
          gs.length === 0
            ? `No google source found — pass --source <id> to scope the ${sub} (gbrain sources list).`
            : `Multiple google sources — pass --source <id> (one of: ${gs.join(', ')}).`,
        );
        process.exit(2);
      }
    }
    if (sub === 'mute') {
      const result = (await call('loops_mute', {
        kind,
        value,
        source_id: sourceId,
        ...(dryRun ? { dry_run: true } : {}),
      })) as { muted?: boolean; reason?: string; closed?: number[]; would_close?: number[]; undo_command: string };
      if (dryRun) {
        const ids = result.would_close ?? [];
        if (json) process.stdout.write(JSON.stringify({ ok: true, status: 'dry_run', ...result }, null, 2) + '\n');
        else process.stdout.write(`Dry run: muting ${kind} ${value} would close ${ids.length} open reply-owed loop(s)${idList(ids)}. Nothing changed.\n`);
        return;
      }
      if (json) {
        process.stdout.write(JSON.stringify({ ok: result.muted, status: result.muted ? 'muted' : 'not_muted', ...result }, null, 2) + '\n');
      } else if (result.muted) {
        const closed = result.closed ?? [];
        process.stdout.write(`Muted ${kind} ${value}. New loops won't open for it; closed ${closed.length} open reply-owed loop(s)${idList(closed)}.\n`
          + `Undo: ${result.undo_command} (re-checks the closed loops on the next sync)\n`);
      } else {
        process.stdout.write(`Not muted: ${result.reason}\n`);
      }
      if (!result.muted) setCliExitVerdict(1);
      return;
    }
    const result = (await call('loops_unmute', {
      kind,
      value,
      source_id: sourceId,
      ...(dryRun ? { dry_run: true } : {}),
    })) as { removed?: boolean; reason?: string; requeued?: number[]; would_requeue?: number[]; unverifiable?: number[];
      stale_source?: boolean; recheck_command?: string; undo_command: string };
    if (dryRun) {
      const ids = result.would_requeue ?? [];
      if (json) process.stdout.write(JSON.stringify({ ok: true, status: 'dry_run', ...result }, null, 2) + '\n');
      else process.stdout.write(`Dry run: unmuting ${kind} ${value} would queue ${ids.length} closed loop(s) for re-check${idList(ids)}. Nothing changed.\n`);
      return;
    }
    // A repeated unmute is a no-op, NOT a failure: removed:false exits 0 so
    // scripts can call it unconditionally without special-casing.
    if (json) {
      process.stdout.write(JSON.stringify({ ok: true, status: result.removed ? 'unmuted' : 'not_muted', ...result }, null, 2) + '\n');
    } else {
      const requeued = result.requeued ?? [];
      const unverifiable = result.unverifiable ?? [];
      process.stdout.write(
        (result.removed
          ? `Unmuted ${kind} ${value}. New loops can open for it again.\n`
          : `Not muted: ${kind} ${value} had no suppression in ${sourceId}.\n`)
        + (requeued.length > 0 ? `Queued ${requeued.length} loop(s) the mute closed for re-check on the next sync${idList(requeued)}; each reopens only if nothing answered its thread since.\n` : '')
        + (unverifiable.length > 0 ? `${unverifiable.length} closed loop(s) have no thread to re-check and stay closed${idList(unverifiable)}.\n` : '')
        + (result.stale_source ? `This source has not synced in 24h; the re-check runs on its next sync: ${result.recheck_command}\n` : '')
        + (result.removed ? `Undo: ${result.undo_command}\n` : ''),
      );
    }
    return;
  }

  console.error(`Unknown subcommand: ${sub} (try: gbrain loops --help)`);
  process.exit(2);
}
