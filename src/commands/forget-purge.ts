/**
 * `gbrain forget <id> --purge` (#5575 C1, DX-11, DX-12): the CLI front of the
 * owner-only `purge_fact` operation.
 *
 *   gbrain forget <id> --purge [--dry-run] [--yes --request-id <uuid> [--expected-revision <revision>]] [--reason <text>]
 *                              [--all-subjects] [--vacuum] [--reason-scan-limit <n>] [--source <id>] [--json]
 *   gbrain forget --purge --match "<text>"            # list candidate ids; never purges
 *   gbrain forget --purge --status --request-id <uuid> [--continue [--dry-run]] [--match "<text>"] # completion of an earlier purge;
 *                              --continue resumes its derivation sweep, --match searches every place for the purged text again
 *
 * It always runs the dry run first. On a terminal it prints that receipt
 * (residuals first) and asks the user to type the fact's 8-character token;
 * without a terminal it needs --yes, an explicit --request-id and, to delete
 * timeline entries linked to the fact, the --expected-revision the dry run
 * printed. That revision travels with the real call, so the owner (this process
 * or the resident owner behind its 0600 socket) purges exactly what the user
 * saw; if it changed since, nothing is purged and the new preview is printed. Exit codes: 10 committed with effects still
 * pending; 19 the fact is deleted and its text elsewhere is not proven gone (no retry changes that; the message names what
 * was found); 75 the same after something was cut short, or a pending write blocks the purge (retry with the same request
 * id); 3 not confirmed.
 */

import type { BrainEngine } from '../core/engine.ts';
import { loadConfig, isThinClient } from '../core/config.ts';
import { opError } from '../core/ops/contract.ts';
import { isInteractive, readLine } from '../core/interaction.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { CONFIRMATION_REQUIRED_EXIT_CODE } from '../core/exit-codes.ts';
import { shellQuote } from '../core/shell-quote.ts';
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
       gbrain forget <fact-id> --purge [--dry-run] [--yes --request-id <uuid> [--expected-revision <revision>]] [--reason <text>] [--all-subjects] [--vacuum] [--reason-scan-limit <n>] [--source <id>] [--json]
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
    if (delegated.handled) return delegated.result as Record<string, unknown>;
    const connected = typeof engine === 'function' ? await engine() : engine;
    const sourceId = await resolveSourceId(connected, source);
    const { submitPurgeFactMutation } = await import('../core/facts/purge.ts');
    return await submitPurgeFactMutation({ engine: connected, config: cfg ?? { engine: 'pglite' as const }, remote: false, dryRun: false, sourceId,
      logger: { info: console.log, warn: console.warn, error: console.error } }, params, { startWorker: true });
  };
}

type Report = { items?: unknown[]; store: string; status: string; removed?: number; remaining?: number; reason?: string; detail?: string };

/** Human receipt: residuals first, then each swept store. Never prints claim text. */
export function renderPurgeReceipt(r: Record<string, unknown>): string {
  const lines: string[] = [];
  lines.push(`${r.dry_run ? 'Purge dry run' : 'Purge'} for fact ${r.fact_id} (hash ${r.hash8}, subject ${r.subject}, ${r.visibility})`);
  if (typeof r.summary === 'string') lines.push(r.summary);
  lines.push('', 'Residuals (not removed by purge):');
  for (const s of (r.residuals as Report[] | undefined) ?? []) {
    lines.push(`  - ${s.store}: ${s.status}${s.reason ? ` (${s.reason})` : ''}${s.remaining ? `, ${s.remaining} found` : ''}${s.detail ? ` — ${s.detail}` : ''}`);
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
  return lines.join('\n') + '\n';
}

function renderPurgeStatus(status: Record<string, unknown>): string {
  return `Purge ${status.request_id}: ${status.completion} (${status.state})\n${((status.effects as Array<{ kind: string; state: string }>) ?? []).map(e => `  effect ${e.kind}: ${e.state}`).join('\n')}\n${status.message ? `${status.message}\n` : ''}${((status.next as string[] | undefined) ?? []).map(n => `Next: ${n}\n`).join('')}`;
}

/** Test seam: the terminal probe and the typed-token reader (defaults: isInteractive and a stderr prompt). */
export interface PurgeCliIo { interactive?: () => boolean; readToken?: (prompt: string) => Promise<string | null> }

/** #9738: the fact ids among `gbrain forget` arguments: every all-digit argument that is not the value of one of its flags (`--reason 42`). */
export async function forgetFactIds(args: readonly string[]): Promise<string[]> {
  const valueFlags = new Set([...EQUALS_READERS.forget ?? [], ...EQUALS_READERS['forget --purge'] ?? []]);
  return args.filter((arg, i) => /^\d+$/.test(arg) && !valueFlags.has(args[i - 1] ?? ''));
}

/** `gbrain forget` argv this module handles: a purge, its help, and a --dry-run (which a plain forget refuses here, since it has none). */
export function routesToForgetPurge(args: readonly string[]): boolean {
  return args.includes('--purge') || args.includes('--dry-run') || args.includes('--help') || args.includes('-h');
}

export async function runForgetPurge(engine: BrainEngine | (() => Promise<BrainEngine>), args: string[], io: PurgeCliIo = {}): Promise<void> {
  const json = args.includes('--json');
  const { reportPersistenceCliError } = await import('./persistence-delegate.ts');
  const { parseWriteRequestId } = await import('../core/persistence/preconditions.ts');
  const { purgeHostOnly } = await import('../core/facts/purge.ts');
  const out = (value: Record<string, unknown>, human: string) => process.stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : human);
  // A printed command names the source this one was given, so it can be run as it stands.
  const source = flagValue(args, '--source'), named = source === undefined ? [] : ['--source', source], from = named.map(a => ` ${shellQuote(a)}`).join('');
  let preview: (() => Promise<Record<string, unknown>>) | undefined, typed = false;
  try {
    if (args.includes('--help') || args.includes('-h')) { process.stdout.write(USAGE); return; }
    const idArg = (await forgetFactIds(args))[0];
    if (!args.includes('--purge')) {
      throw opError('invalid_params', '--dry-run previews a purge only; a plain forget has no dry run, so nothing was forgotten.',
        idArg ? `Run gbrain forget ${idArg} --purge --dry-run${from} to preview a purge, or gbrain forget ${idArg}${from} to forget the fact.` : 'Run gbrain forget --help for the forget and purge forms.');
    }
    const cfg = loadConfig();
    if (isThinClient(cfg)) throw purgeHostOnly(idArg);
    const requestId = parseWriteRequestId(flagValue(args, '--request-id'));
    const invoke = invoker(engine, flagValue(args, '--source') ?? null);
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
      out(found, rows.length ? `${rows.map(c => `  #${c.id} ${c.entity_slug ?? '(no entity)'} [${c.visibility}${c.expired ? ', expired' : ''}] ${c.fact}`).join('\n')}\nPick one id: gbrain forget <id> --purge${from}\n` : 'No fact in this source contains that text.\n');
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
      const same = [...(reason !== undefined ? ['--reason', reason] : []), ...(args.includes('--all-subjects') ? ['--all-subjects'] : []), ...(args.includes('--vacuum') ? ['--vacuum'] : []), ...(scanLimit !== undefined ? ['--reason-scan-limit', scanLimit] : []), ...named];
      return { ...dry, next: [...(dry.next as string[] | undefined) ?? [], `Without a terminal: gbrain forget ${idArg} --purge --yes --request-id ${dry.request_id} --expected-revision ${dry.expected_revision}${same.map(a => ` ${shellQuote(a)}`).join('')}`] };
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
      const prompt = `\nType ${token} to purge fact ${idArg} from live stores (anything else cancels): `;
      const answer = io.readToken ? await io.readToken(prompt) : await readLine({ prompt, output: process.stderr }).then(r => r.kind === 'line' ? r.text : null);
      if (answer === null || answer.trim() !== token) {
        process.stderr.write('Not purged.\n');
        setCliExitVerdict(CONFIRMATION_REQUIRED_EXIT_CODE);
        return;
      }
      typed = true;
    } else if (!args.includes('--yes') || !requestId) {
      throw opError('confirmation_required', 'A purge without a terminal needs --yes and --request-id.',
        `Show the user the dry run (gbrain forget ${idArg} --purge --dry-run${from}), then, with their agreement, run the command it prints. Reuse its request id to retry.`,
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
    const refused = (error as { canonical?: string; code?: string }).canonical ?? (error as { code?: string }).code;
    const now = preview && (typed || args.includes('--yes') && parseWriteRequestId(flagValue(args, '--request-id'))) && (refused === 'revision_conflict' || refused === 'confirmation_required') ? await preview().catch(() => null) : null;
    if (now && !json) process.stdout.write(renderPurgeReceipt(now));
    if (!await reportPersistenceCliError(error, json, now ? async payload => { process.stdout.write(`${JSON.stringify({ ...JSON.parse(payload) as object, preview: now }, null, 2)}\n`); } : undefined)) throw error;
    // Not confirmed: 3 (ask the user). A pending write blocks the sweep: 75 (retry later with the same request id).
    if (refused === 'confirmation_required' || now) setCliExitVerdict(CONFIRMATION_REQUIRED_EXIT_CODE);
    else if (refused === 'purge_blocked_pending_recovery') setCliExitVerdict(75);
  }
}
