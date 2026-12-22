/**
 * `gbrain forget <id> --purge` (#5575 C1, DX-11, DX-12): the CLI front of the
 * owner-only `purge_fact` operation.
 *
 *   gbrain forget <id> --purge [--dry-run] [--yes --expect <revision> --request-id <uuid>] [--reason <text>]
 *                              [--all-subjects] [--vacuum] [--reason-scan-limit <n>] [--source <id>] [--json]
 *   gbrain forget --purge --match "<text>"            # list candidate ids; never purges
 *   gbrain forget --purge --status --request-id <uuid> [--continue] # completion of an earlier purge; --continue resumes its derivation sweep
 *
 * It always runs the dry run first. On a terminal it prints that receipt
 * (residuals first) and asks the user to type the fact's 8-character token;
 * without a terminal it needs --yes, an explicit --request-id and --expect
 * with the revision an earlier --dry-run printed. The token and that revision
 * travel with the real call, so the owner (this process or the resident owner
 * behind its 0600 socket) purges exactly what the user saw. Exit codes: 0 complete, 10 committed with effects still
 * pending, 75 incomplete (retry with the same request id), 3 not confirmed.
 */

import type { BrainEngine } from '../core/engine.ts';
import { loadConfig, isThinClient } from '../core/config.ts';
import { opError } from '../core/ops/contract.ts';
import { isInteractive, readLine } from '../core/interaction.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { CONFIRMATION_REQUIRED_EXIT_CODE } from '../core/exit-codes.ts';
import { brainRoutingArgs } from '../core/brain-resolver.ts';
import { resolveSourceId } from '../core/source-resolver.ts';
import { EQUALS_READERS } from '../cli/equals-readers.ts';

export const PURGE_FAMILY_HELP = `Purge family (remove content from live stores; never physical erasure):
  gbrain forget <id> --purge            purge one fact's claim (dry-run receipt, then a typed token)
  gbrain delete <slug> --purge          purge a page and its derived rows, with a page tombstone
  gbrain pages purge-deleted            hard-delete pages soft-deleted more than 72h ago
  gbrain sources purge <id>             remove a whole source
  gbrain pages purges list              list page purge tombstones
  gbrain pages unpurge <slug>           clear a page tombstone so the content can be imported again
`;

const USAGE = `Usage: gbrain forget <fact-id> [--reason <text>] [--source <id>] [--request-id <uuid>] [--json]
       (withdraws the fact: it expires and cannot be re-saved; the text stays in history and backups)
       gbrain forget <fact-id> --purge [--dry-run] [--yes --expect <revision> --request-id <uuid>] [--reason <text>] [--all-subjects] [--vacuum] [--reason-scan-limit <n>] [--source <id>] [--json]
       gbrain forget --purge --match "<text>"
       gbrain forget --purge --status --request-id <uuid> [--continue]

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
    if (delegated.handled) return delegated.result as Record<string, unknown>;
    const connected = typeof engine === 'function' ? await engine() : engine;
    const sourceId = await resolveSourceId(connected, source);
    const { operations } = await import('../core/operations.ts');
    const op = operations.find(o => o.name === 'purge_fact')!;
    return await op.handler({ engine: connected, config: cfg ?? { engine: 'pglite' }, remote: false, dryRun: false, sourceId,
      logger: { info: console.log, warn: console.warn, error: console.error } }, params) as Record<string, unknown>;
  };
}

type Report = { store: string; status: string; removed?: number; remaining?: number; reason?: string; detail?: string };

type Statement = { store: string; id?: number; about?: string | null; page?: string | null; row?: number; date?: string; same_text: boolean; text?: string };
const STATEMENT_NOUN: Record<string, string> = { facts: 'fact', takes: 'take', write_gate_holds: 'held write', take_proposals: 'proposed take', open_loops: 'open loop', facts_table: 'facts table row', takes_table: 'takes table row' };

/** One line with every control and text-direction character spelled out: stored text (a slug, a table's date cell) must not hide or move what the user reads before confirming. */
const visibleLine = (line: string) => line.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, c => `\\u{${c.codePointAt(0)!.toString(16)}}`);

/** Human receipt: residuals first, then (dry run) each statement it would delete, then each swept store. Never repeats the purged claim's own text. */
export function renderPurgeReceipt(r: Record<string, unknown>): string {
  const lines: string[] = [];
  lines.push(`${r.dry_run ? 'Purge dry run' : 'Purge'} for fact ${r.fact_id} (hash ${r.hash8}, subject ${r.subject}, ${r.visibility})`);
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
    if (r.would_stop_uploads) lines.push('', `Would stop ${r.would_stop_uploads} upload(s) in progress that hold the text, with everything uploaded so far.`);
  }
  lines.push('', `Live stores${r.dry_run ? ' (would remove)' : ''}:`);
  for (const s of (r.stores as Report[] | undefined) ?? []) {
    if (s.status === 'not_present') continue;
    lines.push(`  - ${s.store}: ${s.status}${s.removed !== undefined ? `, ${s.removed}` : ''}${s.remaining ? `, ${s.remaining} remaining` : ''}${s.reason ? ` (${s.reason})` : ''}`);
  }
  if (typeof r.completion === 'string') lines.push('', `Completion: ${r.completion}${r.request_id ? ` (request ${r.request_id})` : ''}`);
  for (const n of (r.next as string[] | undefined) ?? []) lines.push(`Next: ${n}`);
  return lines.map(visibleLine).join('\n') + '\n';
}

/** Test seam: the terminal probe and the typed-token reader (defaults: isInteractive and a stderr prompt). */
export interface PurgeCliIo { interactive?: () => boolean; readToken?: (prompt: string) => Promise<string | null> }

/** #9738: the fact ids among `gbrain forget` arguments: every all-digit argument that is not the value of one of its flags (`--reason 42`). */
export async function forgetFactIds(args: readonly string[]): Promise<string[]> {
  const valueFlags = new Set([...EQUALS_READERS.forget ?? [], ...EQUALS_READERS['forget --purge'] ?? []]);
  return args.filter((arg, i) => /^\d+$/.test(arg) && !valueFlags.has(args[i - 1] ?? ''));
}

/** `gbrain forget` argv this module handles: a purge, its help, and the --dry-run and --expect a plain forget refuses here, since it has neither. */
export function routesToForgetPurge(args: readonly string[]): boolean {
  return args.includes('--purge') || args.includes('--dry-run') || hasFlag(args, '--expect') || args.includes('--help') || args.includes('-h');
}

const hasFlag = (args: readonly string[], name: string) => args.some(a => a === name || a.startsWith(`${name}=`));

/** The confirmation to run once the user agreed to the dry run `dry`. It names the brain and the source, so it cannot act on another one from another directory. */
function confirmCommand(idArg: string, args: readonly string[], dry: Record<string, unknown>): string {
  const scanLimit = flagValue(args, '--reason-scan-limit');
  return ['gbrain', ...brainRoutingArgs(), 'forget', idArg, '--purge', ...(args.includes('--all-subjects') ? ['--all-subjects'] : []),
    ...(scanLimit !== undefined ? ['--reason-scan-limit', scanLimit] : []), '--source', String(dry.source_id), '--yes',
    '--expect', String(dry.expected_revision), '--request-id', String(dry.request_id)].join(' ');
}

export async function runForgetPurge(engine: BrainEngine | (() => Promise<BrainEngine>), args: string[], io: PurgeCliIo = {}): Promise<void> {
  const json = args.includes('--json');
  const { reportPersistenceCliError } = await import('./persistence-delegate.ts');
  const { parseWriteRequestId } = await import('../core/persistence/preconditions.ts');
  const { purgeHostOnly } = await import('../core/facts/purge.ts');
  const out = (value: Record<string, unknown>, human: string) => process.stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : human);
  try {
    if (args.includes('--help') || args.includes('-h')) { process.stdout.write(USAGE); return; }
    const idArg = (await forgetFactIds(args))[0];
    if (!args.includes('--purge') && hasFlag(args, '--expect')) {
      throw opError('invalid_params', '--expect confirms a purge; a plain forget checks no dry run, so nothing was forgotten.',
        idArg ? `Add --purge to purge fact ${idArg} as its dry run showed, or run gbrain forget ${idArg} to forget the fact.` : 'Run gbrain forget --help for the forget and purge forms.');
    }
    if (!args.includes('--purge')) {
      throw opError('invalid_params', '--dry-run previews a purge only; a plain forget has no dry run, so nothing was forgotten.',
        idArg ? `Run gbrain forget ${idArg} --purge --dry-run to preview a purge, or gbrain forget ${idArg} to forget the fact.` : 'Run gbrain forget --help for the forget and purge forms.');
    }
    const cfg = loadConfig();
    if (isThinClient(cfg)) throw purgeHostOnly(idArg);
    const requestId = parseWriteRequestId(flagValue(args, '--request-id'));
    const invoke = invoker(engine, flagValue(args, '--source') ?? null);
    if (args.includes('--status')) {
      if (!requestId) throw opError('invalid_params', '--status needs --request-id.', 'Pass the request id the purge printed.');
      const status = await invoke({ status: true, request_id: requestId, ...(args.includes('--continue') ? { continue: true } : {}) });
      out(status, `Purge ${requestId}: ${status.completion} (${status.state})\n${((status.effects as Array<{ kind: string; state: string }>) ?? []).map(e => `  effect ${e.kind}: ${e.state}`).join('\n')}\n${((status.next as string[] | undefined) ?? []).map(n => `Next: ${n}\n`).join('')}`);
      setCliExitVerdict(Number(status.exit_code ?? 0));
      return;
    }
    const match = flagValue(args, '--match');
    if (match !== undefined) {
      const found = await invoke({ match });
      const rows = (found.candidates as Array<{ id: number; entity_slug: string | null; visibility: string; expired: boolean; fact: string }>) ?? [];
      out(found, rows.length ? `${rows.map(c => `  #${c.id} ${c.entity_slug ?? '(no entity)'} [${c.visibility}${c.expired ? ', expired' : ''}] ${c.fact}`).join('\n')}\nPick one id: gbrain forget <id> --purge\n` : 'No fact in this source contains that text.\n');
      return;
    }
    if (!idArg) { process.stderr.write(USAGE); setCliExitVerdict(1); return; }
    const reason = flagValue(args, '--reason');
    const scanLimit = flagValue(args, '--reason-scan-limit');
    const base = { id: Number(idArg), ...(reason !== undefined ? { reason } : {}), ...(args.includes('--all-subjects') ? { all_subjects: true } : {}),
      ...(scanLimit !== undefined ? { reason_scan_limit: Number(scanLimit) } : {}) };
    const expect = args.includes('--yes') ? flagValue(args, '--expect') : undefined;
    const dry = await invoke({ ...base, dry_run: true });
    if (!Array.isArray(dry.would_delete)) {
      throw opError('owner_unavailable', 'The running GBrain owner is older than this command and cannot list what the purge would delete, so nothing was purged.',
        'Restart it (the gbrain serve that holds this brain), then run the dry run again.');
    }
    if (args.includes('--dry-run')) {
      dry.next = [...(dry.next as string[] | undefined) ?? [], `Without a terminal, show the user everything listed under "Would delete" (would_delete in JSON). Once they agree to exactly that, run ${confirmCommand(idArg, args, dry)}. It refuses if anything changed since.`];
      out(dry, renderPurgeReceipt(dry));
      return;
    }
    const token = String(dry.confirm_token);
    if ((io.interactive ?? isInteractive)() && !args.includes('--yes')) {
      process.stdout.write(renderPurgeReceipt(dry));
      const prompt = `\nType ${token} to purge fact ${idArg} from live stores (anything else cancels): `;
      const answer = io.readToken ? await io.readToken(prompt) : await readLine({ prompt, output: process.stderr }).then(r => r.kind === 'line' ? r.text : null);
      if (answer === null || answer.trim() !== token) {
        process.stderr.write('Not purged.\n');
        setCliExitVerdict(CONFIRMATION_REQUIRED_EXIT_CODE);
        return;
      }
    } else if (!args.includes('--yes') || !requestId || !expect) {
      throw opError('confirmation_required', 'A purge without a terminal needs --yes, --request-id and --expect.',
        `Show the user everything the dry run lists (gbrain forget ${idArg} --purge --dry-run), then, once they agree to exactly that, run the command it prints: gbrain forget ${idArg} --purge --yes --expect <expected_revision> --request-id <new uuid>. Reuse that request id to retry.`,
        { fix: { argv: ['gbrain', 'forget', idArg, '--purge', ...(args.includes('--all-subjects') ? ['--all-subjects'] : []), '--source', String(dry.source_id), '--dry-run', '--json'], consent: [], actor: 'agent', requires_exclusive: false,
          why: 'Prints what the purge would remove, residuals first, without changing anything.' } });
    }
    const done = await invoke({ ...base, confirm: token, expected_revision: expect ?? dry.expected_revision, request_id: requestId ?? dry.request_id,
      ...(args.includes('--vacuum') ? { vacuum: true } : {}) });
    out(done, renderPurgeReceipt(done));
    if (!json && Array.isArray(done.stale_compiled_views) && done.stale_compiled_views.length > 0) {
      const { formatStaleCompiledViewsWarning } = await import('../core/context/compiled-core.ts');
      process.stderr.write(formatStaleCompiledViewsWarning(done.stale_compiled_views as Array<{ path: string; command: string; cwd: string }>));
    }
    setCliExitVerdict(Number(done.exit_code ?? 0));
  } catch (error) {
    const code = (error as { canonical?: string; code?: string }).canonical ?? (error as { code?: string }).code;
    const unconfirmed = code === 'confirmation_required' || code === 'revision_conflict';
    if (!await reportPersistenceCliError(error, json)) throw error;
    // Not confirmed, or changed since the dry run the user saw: 3 (ask the user). A pending write blocks the sweep: 75 (retry later with the same request id).
    if (unconfirmed) setCliExitVerdict(CONFIRMATION_REQUIRED_EXIT_CODE);
    else if (code === 'purge_blocked_pending_recovery') setCliExitVerdict(75);
  }
}
