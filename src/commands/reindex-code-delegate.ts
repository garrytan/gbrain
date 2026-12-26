import type { GBrainConfig } from '../core/config.ts';
import { loadMounts } from '../core/brain-registry.ts';
import { resolveBrainId } from '../core/brain-resolver.ts';
import { getCliOptions } from '../core/cli-options.ts';
import { maybeDelegateLocalAdministration, persistenceConfigForBrain } from '../core/persistence/local-client.ts';
import { persistenceResidentOwner } from '../core/persistence/resident-owner.ts';
import { opError } from '../core/ops/contract.ts';
import { readFix } from '../core/ops/op-fix.ts';
import { reportPersistenceCliError } from './persistence-delegate.ts';
import { setCliExitVerdict, writeStdoutFinal } from '../core/cli-force-exit.ts';
import { BUDGET_STOP_EXIT_CODE } from '../core/exit-codes.ts';
import { DEFAULT_PAID_CAP_USD } from '../core/consent.ts';
import { consentGate } from '../core/consent-cli.ts';
import { CapFlagError, mergeCapFlag, parseCapFlag, type CapFlag } from '../core/budget/cap-flag.ts';
import { formatUsdAmount } from '../core/budget/format-usd.ts';
import type { ReindexCodeOpts, ReindexCodeResult } from './reindex-code.ts';

const invalid = (message: string, suggestion: string) => opError('invalid_params', message, suggestion,
  { fix: readFix('Prints the gbrain reindex-code flags.', { argv: ['gbrain', 'reindex-code', '--help'] }) });

export function parseReindexCodeDelegateArgs(args: string[]): ReindexCodeOpts {
  const options: ReindexCodeOpts = {};
  let cap: CapFlag | undefined;
  const booleans = { '--force': 'force', '--no-embed': 'noEmbed', '--dry-run': 'dryRun', '--yes': 'yes', '-y': 'yes', '--json': 'json' } as const;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const key = booleans[arg as keyof typeof booleans];
    if (key) { options[key] = true; continue; }
    const capMatch = /^(--max-usd|--max-cost|--max-cost-usd)(?:=(.*))?$/.exec(arg ?? '');
    const flag = capMatch ? capMatch[1]! : arg;
    if (!capMatch && !['--source', '--workers', '--concurrency'].includes(flag ?? '')) throw invalid('Unsupported owner-delegated reindex-code option. Run gbrain reindex-code --help.',
      `Remove ${(arg ?? '').split('=')[0]}; while the running serve holds the brain, reindex-code accepts --source, --workers, --max-usd, --max-cost, --max-cost-usd, --force, --no-embed, --dry-run, --yes and --json.`);
    const value = capMatch && capMatch[2] !== undefined ? capMatch[2] : args[++i];
    if (!value || value.startsWith('-')) throw invalid(`${flag} requires a value.`,
      `Give ${flag} its value right after it, e.g. ${flag} ${flag === '--source' ? 'default' : flag === '--workers' || flag === '--concurrency' ? '4' : '2'}.`);
    if (flag === '--source') options.sourceId = value;
    else if (flag === '--workers' || flag === '--concurrency') {
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 64) throw invalid('workers must be an integer from 1 to 64.', `Pass ${flag} as a whole number from 1 to 64, e.g. ${flag} 4.`);
      options.workers = Number(value);
    } else {
      try {
        const parsed = parseCapFlag(flag!, value);
        if (parsed.usd === null) throw new CapFlagError('Owner-delegated reindex requires a positive numeric cost cap.');
        cap = mergeCapFlag(cap, parsed);
        options.maxCostUsd = cap.usd!;
      } catch (err) {
        if (!(err instanceof CapFlagError)) throw err;
        throw invalid(err.message, `Pass ${flag} as a positive dollar amount, e.g. ${flag} 2, or use --no-embed for the free text-only rebuild.`);
      }
    }
  }
  return options;
}

export async function maybeDelegateReindexCode(hostConfig: GBrainConfig | null, args: string[]): Promise<boolean> {
  const brainId = resolveBrainId(getCliOptions().brain, process.cwd());
  const config = persistenceConfigForBrain(hostConfig, brainId, brainId === 'host' ? [] : loadMounts());
  if (!config || !(await persistenceResidentOwner(config))) return false;
  try {
    const options = parseReindexCodeDelegateArgs(args);
    if (config.embedding_disabled === true) options.noEmbed = true;
    if (!options.noEmbed && !options.dryRun) {
      // A4: paid. The owner holds the brain, so no estimate is available here: the cap is
      // --max-cost when given, else the default: this command can neither show what the owner spends nor stop it. The owner re-checks `yes`.
      const auth = await consentGate({
        command: 'reindex-code', effects: ['paid'], actor: 'agent',
        what: 'Re-embed the code pages through the running gbrain serve',
        why: 'Rebuilds code chunks and their embeddings so code search uses current chunking; the running serve owns the brain, so it does the work.',
        risk: `Spends with the embedding provider, capped at ${options.maxCostUsd !== undefined ? formatUsdAmount(options.maxCostUsd) : `the default ${formatUsdAmount(DEFAULT_PAID_CAP_USD)}`} (no estimate while the serve holds the brain). --no-embed rebuilds text and symbol metadata for free.`,
        user_message: `Re-embed the brain's code pages (paid embeddings, at most ${options.maxCostUsd !== undefined ? formatUsdAmount(options.maxCostUsd) : formatUsdAmount(DEFAULT_PAID_CAP_USD)})? --no-embed does the free text-only rebuild instead.`,
        argv: ['gbrain', 'reindex-code', ...args.filter(a => a !== '--yes' && a !== '-y')],
        preview_argv: ['gbrain', 'reindex-code', ...args.filter(a => a !== '--yes' && a !== '-y' && a !== '--json'), '--dry-run', '--json'],
        est_usd: null,
        args: [
          ...args.filter((a, i) => {
            if (/^(--max-usd|--max-cost|--max-cost-usd)(?:=|$)/.test(a)) return false;
            const prev = args[i - 1];
            return prev !== '--max-usd' && prev !== '--max-cost' && prev !== '--max-cost-usd';
          }),
          ...(options.maxCostUsd !== undefined ? ['--max-usd', String(options.maxCostUsd)] : []),
        ],
      }, { json: options.json === true, env: { configuredCapUsd: DEFAULT_PAID_CAP_USD } });
      if (!auth) return true;
      options.yes = true;
      if (options.maxCostUsd === undefined && auth.cap_usd !== null) options.maxCostUsd = auth.cap_usd;
    }
    const delegated = await maybeDelegateLocalAdministration('writer_reindex_code', { options }, config, { timeoutMs: 86_400_000 });
    if (!delegated.handled) {
      const paid = !options.noEmbed && !options.dryRun;
      throw opError('owner_unavailable', 'The registered owner stopped before reindex admission. Retry the same command.',
        `Nothing ran: the running serve exited before admitting the reindex. Run the same command again; it opens the brain directly or delegates to the new owner.${paid ? ' Re-embedding stays paid and needs the same approval.' : ''}`,
        { fix: { argv: ['gbrain', 'reindex-code', ...args], consent: paid ? ['paid'] : [], actor: 'agent', requires_exclusive: false,
          why: 'The owner stopped before admission, so the same reindex has not run yet.' } });
    }
    const result = delegated.result as ReindexCodeResult;
    await writeStdoutFinal(options.json ? JSON.stringify(result) + '\n' :
      `reindex-code: ${result.reindexed} reindexed, ${result.skipped} skipped, ${result.failed} failed (${result.codePages} code pages)${result.status === 'budget_exhausted' ? ' [budget stopped]' : ''}.\n`);
    if (result.status === 'budget_exhausted') setCliExitVerdict(BUDGET_STOP_EXIT_CODE);
    else if (result.failed) setCliExitVerdict(1);
    return true;
  } catch (error) {
    if (await reportPersistenceCliError(error, args.includes('--json'))) return true;
    throw error;
  }
}
