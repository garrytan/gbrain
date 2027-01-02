/** `gbrain sources add <id> --kind <service>` for a service that a collector reads (`src/core/connectors/collectors.ts`). */
import type { CollectorAdded } from '../core/connectors/collector-add.ts';
import { COLLECTORS, type ListedCollector } from '../core/connectors/collectors.ts';
import type { Collector, CollectorSourceSpec } from '../core/connectors/saving.ts';
import type { GBrainConfig } from '../core/config.ts';
import type { BrainEngine } from '../core/engine.ts';
import { getCliOptions } from '../core/cli-options.ts';
import { writeStdoutFinal } from '../core/cli-force-exit.ts';
import { OperationError } from '../core/ops/contract.ts';
import { maybeDelegateLocalAdministration } from '../core/persistence/local-client.ts';
import { isValidSourceId } from '../core/source-id.ts';

type Collectors = Readonly<Record<string, ListedCollector>>;
const OWN_FLAGS = ['kind', 'name', 'json', 'dry-run'];
const SWITCHES = ['json', 'dry-run'];

/** The service, when `args` of `gbrain sources` add a source that a collector reads. The bot for a Slack channel keeps its own way in. */
export function collectorToAdd(args: readonly string[], collectors: Collectors = COLLECTORS): string | null {
  const valueOf = (flag: string) => {
    const at = args.findIndex(arg => arg === flag || arg.startsWith(`${flag}=`));
    return at === -1 ? undefined : args[at] === flag ? args[at + 1] : args[at]!.slice(flag.length + 1);
  };
  const kind = valueOf('--kind');
  if (args[0] !== 'add' || kind === undefined || !Object.hasOwn(collectors, kind)) return null;
  return kind === 'slack' && valueOf('--channels') !== undefined ? null : kind;
}

const usage = (service: string, flags: readonly string[]) => `gbrain sources add <id> --kind ${service}${flags.map(flag => ` [--${flag} <value>]`).join('')} [--name <name>] [--dry-run] [--json]`;
const invalid = (message: string, service: string, flags: readonly string[]) => new OperationError('invalid_params', message, `Usage: ${usage(service, flags)}`);

function parse(args: readonly string[], service: string, accepted: readonly string[]) {
  const ids: string[] = [];
  const values: Record<string, string> = {};
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) { ids.push(arg); continue; }
    const [flag, ...rest] = arg.slice(2).split('=') as [string, ...string[]];
    if (!OWN_FLAGS.includes(flag) && !accepted.includes(flag)) throw invalid(`--${flag} is not a flag of ${service}.`, service, accepted);
    if (Object.hasOwn(values, flag)) throw invalid(`--${flag} is there twice.`, service, accepted);
    const value = SWITCHES.includes(flag) ? 'true' : rest.length ? rest.join('=') : args[++i];
    if (!value || (!rest.length && value.startsWith('--')) || (SWITCHES.includes(flag) && rest.length)) throw invalid(SWITCHES.includes(flag) ? `--${flag} takes no value.` : `--${flag} needs a value.`, service, accepted);
    values[flag] = value;
  }
  if (ids.length !== 1 || !isValidSourceId(ids[0]!)) throw invalid(ids.length > 1 ? `One ID is enough, not ${ids.join(' and ')}.` : 'The source needs an ID of 1 to 32 lower-case letters, digits and inner hyphens.', service, accepted);
  const { kind: _, name, json, 'dry-run': dryRun, ...flags } = values;
  return { id: ids[0]!, name, json: json === 'true', dryRun: dryRun === 'true', flags };
}

/** Asks the service first, so a wrong key or flag makes nothing. Then the process that holds the brain makes the source, or this one. */
export async function runCollectorAdd(service: string, args: readonly string[], config: GBrainConfig, getEngine: () => Promise<BrainEngine>, collectors: Collectors = COLLECTORS,
  out: (text: string) => Promise<void> = writeStdoutFinal): Promise<void> {
  const { everyMinutes, load } = collectors[service]!;
  const { setup }: Collector = await load();
  if (!setup) throw new OperationError('invalid_params', `A source for ${service} isn't made with this command.`, `Connect ${service} with its own command; it makes the source.`);
  if (args.includes('--help') || args.includes('-h')) { console.log(`${usage(service, setup.flags)}\n\nMakes the source for your ${service} account. Run again with the same ID and other values, it changes them.`); return; }
  const { id, name, json, dryRun, flags } = parse(args, service, setup.flags);
  const spec: CollectorSourceSpec = { ...await setup.spec(flags), sourceId: id, ...(name ? { name } : {}) };
  const who = `${service} account ${spec.account.label ?? spec.account.id}`;
  const shown = { id, kind: service, account: spec.account, owner_only: spec.ownerOnly };
  const say = (result: Record<string, unknown>, text: string) => out(json ? `${JSON.stringify(result, null, 2)}\n` : `${text}\n`);
  if (dryRun) return say({ dry_run: true, ...shown, settings: spec.settings ?? {} }, `Dry run: the source ${id} would read the ${who}. Nothing was made.`);
  const delegated = await maybeDelegateLocalAdministration('collector_add', { spec }, config, { timeoutMs: getCliOptions().timeoutMs ?? undefined });
  const { source, created, changed } = delegated.handled ? delegated.result as unknown as CollectorAdded
    : await (await import('../core/connectors/collector-add.ts')).addCollectorSource(await getEngine(), spec);
  await say({ ...shown, owner_only: source.ownerOnly, settings: source.settings, created, changed },
    `${created ? `The source ${id} reads the ${who}.` : changed ? `The source ${id} has the new settings.` : `The source ${id} is there already, with these settings.`}
  Now: gbrain sync --source ${id}
  After that autopilot reads it every ${everyMinutes} minutes.${source.ownerOnly ? '\n  Only you can read it.' : ''}`);
}
