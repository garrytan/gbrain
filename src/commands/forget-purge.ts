/**
 * `gbrain forget <id> --purge` (#5575 C1, DX-11, DX-12): the CLI front of the
 * owner-only `purge_fact` operation.
 *
 *   gbrain forget <id> --purge [--dry-run] [--yes --request-id <uuid> --expected-revision <revision>] [--reason <text>]
 *                              [--all-subjects] [--vacuum] [--reason-scan-limit <n>] [--source <id>] [--json]
 *   gbrain forget --purge --match "<text>"            # list candidate ids; never purges
 *   gbrain forget --purge --status --request-id <uuid> [--continue [--dry-run]] [--match "<text>"] # completion of an earlier purge;
 *                              --continue resumes its derivation sweep, --match searches every place for the purged text again
 *
 * It always runs the dry run first. On a terminal it prints that receipt
 * (residuals first, then everything it would delete) and asks the user to type
 * the fact's 8-character token; without a terminal it needs --yes, an explicit
 * --request-id and the --expected-revision the dry run printed. That revision travels with the real call, so the owner (this process
 * or the resident owner behind its 0600 socket) purges exactly what the user
 * saw; if it changed since, nothing is purged and the new preview is printed. Exit codes: 10 committed with effects still
 * pending; 19 the fact is deleted and its text elsewhere is not proven gone (no retry changes that; the message names what
 * was found); 75 the same after something was cut short, or a pending write blocks the purge (retry with the same request
 * id); 3 not confirmed.
 */

import type { BrainEngine } from '../core/engine.ts';
import { loadConfig, isThinClient } from '../core/config.ts';
import { commandOnThisBrain, onThisBrain } from '../core/agent-output.ts';
export { commandOnThisBrain } from '../core/agent-output.ts';
import { opError, OperationError } from '../core/ops/contract.ts';
import { isInteractive, readLine } from '../core/interaction.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { CONFIRMATION_REQUIRED_EXIT_CODE } from '../core/exit-codes.ts';
import { brainRoutingArgs } from '../core/brain-resolver.ts';
import { shellQuote } from '../core/shell-quote.ts';
import { resolveSourceId } from '../core/source-resolver.ts';
import { EQUALS_READERS } from '../cli/equals-readers.ts';

export const PURGE_FAMILY_HELP = `Purge family (remove content from live stores; never physical erasure):
  gbrain forget <id> --purge            purge one fact's claim (dry-run receipt, then a typed token)
  gbrain delete <slug> --purge          purge a page and its derived rows, with a page tombstone
  gbrain pages purge-deleted            hard-delete pages soft-deleted longer ago than purge.retention_hours (72h unless you set it)
  gbrain sources purge <id>             remove a whole source
  gbrain pages purges list              list page purge tombstones
  gbrain pages unpurge <slug>           clear a page tombstone so the content can be imported again
`;

const USAGE = `Usage: gbrain forget <fact-id> [--reason <text>] [--source <id>] [--request-id <uuid>] [--json]
       (withdraws the fact: it expires and cannot be re-saved; the text stays in history and backups)
       gbrain forget <fact-id> --purge [--dry-run] [--yes --request-id <uuid> --expected-revision <revision>] [--reason <text>] [--all-subjects] [--vacuum] [--reason-scan-limit <n>] [--source <id>] [--json]
       gbrain forget --purge --match "<text>"
       gbrain forget --purge --status --request-id <uuid> [--continue [--dry-run]] [--match "<the fact's text>"]

${PURGE_FAMILY_HELP}`;

function flagValue(args: readonly string[], name: string): string | undefined {
  const i = args.findIndex(a => a === name || a.startsWith(`${name}=`));
  if (i < 0) return undefined;
  return args[i].startsWith(`${name}=`) ? args[i].slice(name.length + 1) : args[i + 1];
}

type Invoke = (params: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** Run purge_fact on this host: through the resident owner when one holds the brain, else in-process as the trusted CLI. */
function invoker(engine: BrainEngine | (() => Promise<BrainEngine>), source: string | null): Invoke {
  return async params => {
    const cfg = loadConfig();
    const { maybeDelegateLocalOperation } = await import('../core/persistence/local-client.ts');
    const { getCliOptions } = await import('../core/cli-options.ts');
    const cli = getCliOptions();
    const delegated = await maybeDelegateLocalOperation('purge_fact', params, cfg, { brain: cli.brain, source, timeoutMs: cli.timeoutMs ?? undefined });
    if (delegated.handled) { (await import('../cli/op-notices.ts')).keepHostNotices(delegated.meta?.gbrain_notices); return delegated.result as Record<string, unknown>; }
    const connected = typeof engine === 'function' ? await engine() : engine;
    const sourceId = await resolveSourceId(connected, source);
    const { submitPurgeFactMutation } = await import('../core/facts/purge.ts');
    return await submitPurgeFactMutation({ engine: connected, config: cfg ?? { engine: 'pglite' as const }, remote: false, dryRun: false, sourceId,
      logger: { info: console.log, warn: console.warn, error: console.error } }, params, { startWorker: true });
  };
}

const PRINTED_COMMAND = /\bgbrain (?:forget|doctor)(?: (?:--source [a-z0-9-]+|--[a-z-]+|<[a-z_-]+>|[0-9a-f-]{8,}|\d+|"[^"]*"))+/g;
const namingBrain = (text: string) => text.replace(PRINTED_COMMAND, command => onThisBrain(command.match(/"[^"]*"|\S+/g) ?? [command]).join(' '));

/**
 * A purge result for this terminal: its `next` commands name the brain, and `brain` does when this machine has more than one.
 * Done here because the result can come from a running serve, which doesn't know which name this machine gave the brain.
 */
async function onChosenBrain(result: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { chosenBrain } = await import('../cli/fix-routing-provider.ts');
  const brain = chosenBrain(), { next } = result;
  return { ...onThisBrain(result), ...(brain ? { brain } : {}),
    ...(typeof next === 'string' ? { next: namingBrain(next) } : Array.isArray(next) ? { next: next.map(n => namingBrain(String(n))) } : {}) };
}
const inBrain = (result: Record<string, unknown>) => result.brain ? ` in brain ${result.brain}` : '';

type Report = { items?: unknown[]; store: string; status: string; removed?: number; remaining?: number; reason?: string; detail?: string };

type Statement = { store: string; id?: number; about?: string | null; page?: string | null; row?: number; date?: string; same_text: boolean; text?: string };
const STATEMENT_NOUN: Record<string, string> = { facts: 'fact', takes: 'take', write_gate_holds: 'held write', take_proposals: 'proposed take', open_loops: 'open loop', timeline_entries: 'timeline entry', kept_facts: 'fact in kept copy', kept_takes: 'take in kept copy', kept_timeline_entries: 'timeline entry in kept copy', kept_facts_table: 'facts table row in kept copy', kept_takes_table: 'takes table row in kept copy', facts_table: 'facts table row', takes_table: 'takes table row' };

/** One line with every control and text-direction character spelled out: stored text (a slug, a table's date cell) must not hide or move what the user reads before confirming. */
const visibleLine = (line: string) => line.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, c => `\\u{${c.codePointAt(0)!.toString(16)}}`);

/** Human receipt: residuals first, then (dry run) each statement it would delete, then each swept store. Never repeats the purged claim's own text. */
export function renderPurgeReceipt(r: Record<string, unknown>): string {
  const lines: string[] = [];
  lines.push(`${r.dry_run ? 'Purge dry run' : 'Purge'} for fact ${r.fact_id}${inBrain(r)} (hash ${r.hash8}, subject ${r.subject}, ${Array.isArray(r.labels) ? r.labels.join(' and ') : r.visibility})`);
  if (typeof r.summary === 'string') lines.push(r.summary);
  lines.push('', 'Residuals (not removed by purge):');
  for (const s of (r.residuals as Report[] | undefined) ?? []) {
    lines.push(`  - ${s.store}: ${s.status}${s.reason ? ` (${s.reason})` : ''}${s.remaining ? `, ${s.remaining} found` : ''}${s.detail ? ` — ${s.detail}` : ''}`);
  }
  if (Array.isArray(r.would_delete)) {
    lines.push('', 'Would delete:');
    for (const s of r.would_delete as Statement[]) {
      lines.push(`  - ${STATEMENT_NOUN[s.store] ?? s.store}${s.id === undefined ? '' : ` #${s.id}`}${s.about ? ` about ${s.about}` : ''}${s.page ? ` on ${s.page}` : ''}${s.row === undefined ? '' : ` row ${s.row}`}${s.date ? ` dated ${s.date}` : ''}: ${s.same_text ? 'the same text' : `DIFFERENT TEXT ${JSON.stringify(s.text)}`}`);
    }
    const pages = (r.would_edit_pages as string[] | undefined) ?? [];
    if (pages.length) lines.push('', 'Would edit these pages and their saved versions (rows that match apart from capitals and punctuation go):', ...pages.map(slug => `  - ${slug}`));
    const copies = (r.would_edit_kept_copies as Array<{ id: number; page: string }> | undefined) ?? [];
    if (copies.length) lines.push('', 'Would edit these kept copies of deleted pages (the words of the fact go wherever they stand, also in a row or note about somebody else):', ...copies.map(copy => `  - #${copy.id} ${copy.page}`));
    if (r.would_stop_uploads) lines.push('', `Would stop ${r.would_stop_uploads} upload(s) in progress that hold the text, with everything uploaded so far.`);
  }
  lines.push('', `Live stores${r.dry_run ? ' (would remove)' : ''}:`);
  for (const s of (r.stores as Report[] | undefined) ?? []) {
    if (s.status === 'not_present') continue;
    const on = s.store === 'mirrored_timeline_entries' ? [...new Set((s.items ?? []).map(i => (i as { slug: string }).slug))] : [];
    lines.push(`  - ${s.store}: ${s.status}${s.removed !== undefined ? `, ${s.removed}` : ''}${on.length ? ` on ${on.join(', ')}` : ''}${s.remaining ? `, ${s.remaining} remaining` : ''}${s.reason ? ` (${s.reason})` : ''}`);
  }
  if (typeof r.completion === 'string') lines.push('', `Completion: ${r.completion}${r.request_id ? ` (request ${r.request_id})` : ''}`);
  if (typeof r.message === 'string') lines.push(r.message);
  for (const n of (r.next as string[] | undefined) ?? []) lines.push(`Next: ${n}`);
  return lines.map(visibleLine).join('\n') + '\n';
}

function renderPurgeStatus(status: Record<string, unknown>): string {
  return `Purge ${status.request_id}${inBrain(status)}: ${status.completion} (${status.state})\n${((status.effects as Array<{ kind: string; state: string }>) ?? []).map(e => `  effect ${e.kind}: ${e.state}`).join('\n')}\n${status.message ? `${status.message}\n` : ''}${((status.next as string[] | undefined) ?? []).map(n => `Next: ${n}\n`).join('')}`;
}

/** Test seam: the terminal probe and the typed-token reader (defaults: isInteractive and a stderr prompt). */
export interface PurgeCliIo { interactive?: () => boolean; readToken?: (prompt: string) => Promise<string | null> }

/** #9738: the fact ids among `gbrain forget` arguments: every all-digit argument that is not the value of one of its flags (`--reason 42`). */
export async function forgetFactIds(args: readonly string[]): Promise<string[]> {
  const valueFlags = new Set([...EQUALS_READERS.forget ?? [], ...EQUALS_READERS['forget --purge'] ?? []]);
  return args.filter((arg, i) => /^\d+$/.test(arg) && !valueFlags.has(args[i - 1] ?? ''));
}

/** `gbrain forget` argv this module handles: a purge, its help, and the --dry-run and --expected-revision a plain forget refuses here, since it has neither. */
export function routesToForgetPurge(args: readonly string[]): boolean {
  return args.includes('--purge') || args.includes('--dry-run') || hasFlag(args, '--expected-revision') || args.includes('--help') || args.includes('-h');
}

const hasFlag = (args: readonly string[], name: string) => args.some(a => a === name || a.startsWith(`${name}=`));

export async function runForgetPurge(engine: BrainEngine | (() => Promise<BrainEngine>), args: string[], io: PurgeCliIo = {}): Promise<void> {
  const json = args.includes('--json');
  const { reportPersistenceCliError } = await import('./persistence-delegate.ts');
  const { parseWriteRequestId } = await import('../core/persistence/preconditions.ts');
  const { purgeHostOnly } = await import('../core/facts/purge.ts');
  const out = (value: Record<string, unknown>, human: string) => process.stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : human);
  // A printed command names the source this one was given, so it can be run as it stands.
  const source = flagValue(args, '--source'), named = source === undefined ? [] : ['--source', source];
  let preview: (() => Promise<Record<string, unknown>>) | undefined, typed = false;
  try {
    if (args.includes('--help') || args.includes('-h')) { process.stdout.write(USAGE); return; }
    const idArg = (await forgetFactIds(args))[0];
    if (!args.includes('--purge') && hasFlag(args, '--expected-revision')) {
      throw opError('invalid_params', '--expected-revision confirms a purge; a plain forget checks no dry run, so nothing was forgotten.',
        idArg ? `Add --purge to purge fact ${idArg} as its dry run showed, or run ${commandOnThisBrain('forget', idArg, ...named)} to forget the fact.` : 'Run gbrain forget --help for the forget and purge forms.');
    }
    if (!args.includes('--purge')) {
      throw opError('invalid_params', '--dry-run previews a purge only; a plain forget has no dry run, so nothing was forgotten.',
        idArg ? `Run ${commandOnThisBrain('forget', idArg, '--purge', '--dry-run', ...named)} to preview a purge, or ${commandOnThisBrain('forget', idArg, ...named)} to forget the fact.` : 'Run gbrain forget --help for the forget and purge forms.');
    }
    const cfg = loadConfig();
    if (isThinClient(cfg)) throw purgeHostOnly(idArg);
    const requestId = parseWriteRequestId(flagValue(args, '--request-id'));
    const run = invoker(engine, flagValue(args, '--source') ?? null);
    const invoke: Invoke = async params => await onChosenBrain(await run(params));
    const match = flagValue(args, '--match');
    if (args.includes('--status')) {
      if (!requestId) throw opError('invalid_params', '--status needs --request-id.', 'Pass the request id the purge printed.');
      const status = await invoke({ status: true, request_id: requestId, ...(args.includes('--continue') ? { continue: true } : {}), ...(args.includes('--dry-run') ? { dry_run: true } : {}), ...(match !== undefined ? { match } : {}) });
      out(status, renderPurgeStatus(status));
      setCliExitVerdict(Number(status.exit_code ?? 0));
      return;
    }
    if (match !== undefined) {
      const found = await invoke({ match });
      const rows = (found.candidates as Array<{ id: number; entity_slug: string | null; visibility: string; expired: boolean; fact: string }>) ?? [];
      out(found, rows.length ? `${rows.map(c => `  #${c.id} ${c.entity_slug ?? '(no entity)'} [${c.visibility}${c.expired ? ', expired' : ''}] ${c.fact}`).join('\n')}\nPick one id: ${onThisBrain(['gbrain', 'forget', '<id>', '--purge', ...named]).join(' ')}\n` : 'No fact in this source contains that text.\n');
      return;
    }
    if (!idArg) { process.stderr.write(USAGE); setCliExitVerdict(1); return; }
    const reason = flagValue(args, '--reason');
    const scanLimit = flagValue(args, '--reason-scan-limit');
    const base = { id: Number(idArg), ...(reason !== undefined ? { reason } : {}), ...(args.includes('--all-subjects') ? { all_subjects: true } : {}),
      ...(scanLimit !== undefined ? { reason_scan_limit: Number(scanLimit) } : {}) };
    const seen = flagValue(args, '--expected-revision');
    preview = async () => {
      const dry = await invoke({ ...base, dry_run: true });
      if (!Array.isArray(dry.would_delete)) {
        throw opError('owner_unavailable', 'The running GBrain owner is older than this command and cannot list what the purge would delete, so nothing was purged.',
          'Restart it (the gbrain serve that holds this brain), then run the dry run again.');
      }
      // The command names the brain and the source, so it cannot act on another one from another directory.
      const command = ['gbrain', ...brainRoutingArgs(), 'forget', idArg, '--purge', '--yes', '--request-id', String(dry.request_id), '--expected-revision', String(dry.expected_revision),
        ...(reason !== undefined ? ['--reason', reason] : []), ...(args.includes('--all-subjects') ? ['--all-subjects'] : []), ...(args.includes('--vacuum') ? ['--vacuum'] : []),
        ...(scanLimit !== undefined ? ['--reason-scan-limit', scanLimit] : []), '--source', String(dry.source_id)].map(shellQuote).join(' ');
      return { ...dry, next: [...(dry.next as string[] | undefined) ?? [], 'Show the user everything listed under "Would delete" (would_delete in JSON), and run the command below only once they agree to exactly that. It refuses if anything changed since.', `Without a terminal: ${command}`] };
    };
    // A repeated request answers for the purge it already ran, whose fact is gone: there is nothing left to preview.
    const dry: Record<string, unknown> = await preview().catch((error: unknown) => {
      if (args.includes('--yes') && requestId && !args.includes('--dry-run') && ((error as { canonical?: string }).canonical ?? (error as { code?: string }).code) === 'fact_not_found') return {};
      throw error;
    });
    if (args.includes('--dry-run')) { out(dry, renderPurgeReceipt(dry)); return; }
    const token = String(dry.confirm_token ?? '');
    if ((io.interactive ?? isInteractive)() && !args.includes('--yes')) {
      process.stdout.write(renderPurgeReceipt(dry));
      const prompt = `\nType ${token} to purge fact ${idArg}${inBrain(dry)} from live stores (anything else cancels): `;
      const answer = io.readToken ? await io.readToken(prompt) : await readLine({ prompt, output: process.stderr }).then(r => r.kind === 'line' ? r.text : null);
      if (answer === null || answer.trim() !== token) {
        process.stderr.write('Not purged.\n');
        setCliExitVerdict(CONFIRMATION_REQUIRED_EXIT_CODE);
        return;
      }
      typed = true;
    } else if (!args.includes('--yes') || !requestId) {
      throw opError('confirmation_required', 'A purge without a terminal needs --yes and --request-id.',
        `Show the user the dry run (${commandOnThisBrain('forget', idArg, '--purge', '--dry-run', ...named)}), then, with their agreement, run the command it prints. Reuse its request id to retry.`,
        { fix: { argv: ['gbrain', 'forget', idArg, '--purge', '--dry-run', '--json', ...named], consent: [], actor: 'agent', requires_exclusive: false,
          why: 'Prints what the purge would remove, residuals first, without changing anything.' } });
    }
    // A preview nobody saw binds nothing: without a terminal only the revision the caller was shown counts.
    const shown = args.includes('--yes') ? seen : dry.expected_revision;
    const done = await invoke({ ...base, ...(token && shown !== undefined ? { confirm: token } : {}), ...(shown !== undefined ? { expected_revision: shown } : {}), request_id: requestId ?? dry.request_id,
      ...(args.includes('--vacuum') ? { vacuum: true } : {}) });
    out(done, done.replayed ? renderPurgeStatus(done) : renderPurgeReceipt(done));
    if (!json && Array.isArray(done.stale_compiled_views) && done.stale_compiled_views.length > 0) {
      const { formatStaleCompiledViewsWarning } = await import('../core/context/compiled-core.ts');
      process.stderr.write(formatStaleCompiledViewsWarning(done.stale_compiled_views as Array<{ path: string; command: string; cwd: string }>));
    }
    setCliExitVerdict(Number(done.exit_code ?? 0));
  } catch (error) {
    if (error instanceof OperationError && error.suggestion) error.suggestion = namingBrain(error.suggestion);
    const refused = (error as { canonical?: string; code?: string }).canonical ?? (error as { code?: string }).code;
    const now = preview && (typed || args.includes('--yes') && parseWriteRequestId(flagValue(args, '--request-id'))) && (refused === 'revision_conflict' || refused === 'confirmation_required') ? await preview().catch(() => null) : null;
    if (now && !json) process.stdout.write(renderPurgeReceipt(now));
    if (!await reportPersistenceCliError(error, json, now ? async payload => { process.stdout.write(`${JSON.stringify({ ...JSON.parse(payload) as object, preview: now }, null, 2)}\n`); } : undefined)) throw error;
    // Not confirmed: 3 (ask the user). A pending write blocks the sweep: 75 (retry later with the same request id).
    if (refused === 'confirmation_required' || now) setCliExitVerdict(CONFIRMATION_REQUIRED_EXIT_CODE);
    else if (refused === 'purge_blocked_pending_recovery') setCliExitVerdict(75);
  }
}
