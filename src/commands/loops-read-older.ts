/**
 * `gbrain loops read-older`: checks mail from before automatic checking for promises (#13296). It names how many
 * threads that is and what reading them costs, and queues them only after a yes. A PGLite brain held by a running
 * `gbrain serve` is asked over its local administration socket; otherwise the command opens the brain itself.
 */
import type { GBrainConfig } from '../core/config.ts';
import type { BrainEngine } from '../core/engine.ts';
import { loadMounts } from '../core/brain-registry.ts';
import { resolveBrainId } from '../core/brain-resolver.ts';
import { formatUsdAmount } from '../core/budget/format-usd.ts';
import { getCliOptions } from '../core/cli-options.ts';
import { consentGate, engineConsentEnv } from '../core/consent-cli.ts';
import { olderMailText } from '../core/google/loops-drain.ts';
import { READ_OLDER_MAIL_ARGV, runOlderMailAdministration, type OlderMail } from '../core/google/loops-older-mail.ts';
import { jobSpendAuthorization } from '../core/minions/spend-authorization.ts';
import { opError } from '../core/ops/contract.ts';
import { maybeDelegateLocalAdministration, persistenceConfigForBrain } from '../core/persistence/local-client.ts';
import { persistenceResidentOwner } from '../core/persistence/resident-owner.ts';
import { exitCliError, usageError, writeCliError } from '../cli/cli-error.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { reportPersistenceCliError } from './persistence-delegate.ts';

type Ask = (params: Record<string, unknown>) => Promise<Record<string, unknown>>;

function sourceOf(args: string[], json: boolean): string | undefined {
  const valued = new Set(['--source', '--max-usd', '--max-cost']);
  const flags = new Set(['--dry-run', '--yes', '--json']);
  let source: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i]!.split(/=(.*)/s);
    if (flags.has(args[i]!)) continue;
    const value = valued.has(flag!) ? inline ?? args[++i] : undefined;
    if (!value || value.startsWith('--')) {
      exitCliError(usageError(`gbrain loops read-older does not take '${args[i] ?? flag}'${valued.has(flag!) ? ' without a value' : ''}.`,
        'Usage: gbrain loops read-older [--source <id>] [--dry-run | --yes] [--max-usd <n>] [--json]'), 'loops', { json });
    }
    if (flag === '--source') source = value;
  }
  return source;
}

const day = (iso: string | null) => iso?.slice(0, 10) ?? 'unknown';

export async function runReadOlder(ask: Ask, args: string[], consent: { engine?: BrainEngine; serving: boolean }): Promise<void> {
  const json = args.includes('--json');
  const source = sourceOf(args, json);
  const scope = source ? { source_id: source } : {};
  const say = (status: string, text: string, extra: Record<string, unknown> = {}) => {
    process.stdout.write(json ? JSON.stringify({ ok: true, status, ...extra }, null, 2) + '\n' : `${text}\n`);
  };
  const older = await ask({ action: 'preview', ...scope }) as unknown as OlderMail;
  if (older.threads === 0) {
    say('nothing_to_read', 'No older mail is waiting to be checked for promises. New mail is checked by itself.', { ...older });
    return;
  }
  if (older.model === null) {
    setCliExitVerdict(writeCliError(opError('loops_extraction_skipped', `${older.threads} older mail thread(s) can't be checked for promises without a chat model key. Nothing was changed.`,
      'Ask the user for a chat model key (Anthropic or OpenAI, for example), then run this command again.', {
        why: 'Finding promises in mail takes one chat model call per thread.',
        fix: { argv: ['gbrain', 'providers', 'list'], consent: ['credentials'], actor: 'user', requires_exclusive: false, why: 'Shows what each provider needs.' },
      }), 'loops', { json }));
    return;
  }
  if (older.off) {
    setCliExitVerdict(writeCliError(opError('loops_extraction_skipped', `${older.threads} older mail thread(s) were never checked for promises, and reading mail is turned off. Nothing was changed.`,
      'Ask the user whether to turn it on, then run this command again.', {
        reason: 'extraction_disabled', why: '`loops.extraction_enabled` is false or `loops.extraction_max_usd_per_day` is 0, so queued mail would only wait.',
        fix: { argv: ['gbrain', 'config', 'get', 'loops.extraction_enabled'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Shows the switch; `gbrain config get loops.extraction_max_usd_per_day` shows the daily amount.' },
      }), 'loops', { json }));
    return;
  }
  const argv = [...READ_OLDER_MAIL_ARGV, ...(source ? ['--source', source] : [])];
  const text = `${olderMailText(older)} They arrived between ${day(older.oldest)} and ${day(older.newest)}.`;
  if (args.includes('--dry-run')) {
    say('dry_run', `${text}\nNothing was changed. To read them: ${argv.join(' ')} --yes`, { ...older, apply_command: `${argv.join(' ')} --yes` });
    return;
  }
  const cost = older.est_usd === null ? 'an unknown amount' : `about ${formatUsdAmount(Math.ceil(older.est_usd * 100) / 100)}`;
  // Without --max-usd the yes covers these threads, not an amount: a cap from the estimate would stop them after one failed call.
  const auth = await consentGate({
    command: 'loops read-older', effects: ['paid'], actor: 'agent', est_usd: older.est_usd, argv, args,
    preview_argv: [...argv, '--dry-run'],
    what: `Check ${older.threads} older mail thread(s) for promises`,
    why: `New mail is checked by itself; mail from before that never was. Each thread is one ${older.model} call.`,
    risk: `Spends ${cost} with ${older.model}. Nothing is sent or deleted.`,
    user_message: `Check ${older.threads} older mail thread(s) (${day(older.oldest)} to ${day(older.newest)}) for promises? It costs ${cost} with ${older.model}.`,
  }, { json, env: engineConsentEnv(consent.engine, { configuredCapUsd: Infinity }) });
  if (!auth) return;
  const { queued } = await ask({ action: 'read', ...scope, selection: older.selection,
    authorization: jobSpendAuthorization(auth, { command: 'loops read-older', of: older.threads, argv, ...(older.est_usd !== null ? { est_usd: older.est_usd } : {}) }) }) as { queued: number };
  if (queued === 0) {
    setCliExitVerdict(writeCliError(opError('preview_changed', 'The older mail changed while the user was asked, so nothing was queued.', 'Run the same command again: it counts the mail again and asks again.'), 'loops', { json }));
    return;
  }
  say('queued', `${queued} older mail thread(s) are queued. ${consent.serving ? 'The running gbrain serve reads them in the background, starting within about 30 minutes'
    : 'gbrain serve reads them in the background; to read them now, run gbrain dream --phase facts_drain'}. What they hold shows up in gbrain waiting.`, { queued });
}

/** The brain is open in this process. */
export function readOlderMail(engine: BrainEngine, args: string[]): Promise<void> {
  return runReadOlder((params) => runOlderMailAdministration(engine, params), args, { engine, serving: false });
}

/** True when a running owner answered (or refused); false leaves the command to the normal connect path. */
export async function maybeDelegateReadOlder(hostConfig: GBrainConfig | null, args: string[]): Promise<boolean> {
  const brainId = resolveBrainId(getCliOptions().brain, process.cwd());
  const config = persistenceConfigForBrain(hostConfig, brainId, brainId === 'host' ? [] : loadMounts());
  if (!config || !(await persistenceResidentOwner(config))) return false;
  try {
    await runReadOlder(async (params) => {
      const answer = await maybeDelegateLocalAdministration('loops_older_mail', params, config, { timeoutMs: 60_000 });
      if (!answer.handled) throw opError('owner_unavailable', 'The running gbrain serve stopped before it answered. Nothing was changed.', 'Run the same command again.');
      return answer.result as Record<string, unknown>;
    }, args, { serving: true });
  } catch (error) {
    if (!(await reportPersistenceCliError(error, args.includes('--json')))) throw error;
  }
  return true;
}
