/** `gbrain sources add <id> --kind <service>` for a service that a collector reads (`src/core/connectors/collectors.ts`). */
import type { CollectorAdded } from '../core/connectors/collector-add.ts';
import { COLLECTORS, type Collectors } from '../core/connectors/collectors.ts';
import type { Collector, CollectorSourceSpec } from '../core/connectors/saving.ts';
import type { GBrainConfig } from '../core/config.ts';
import type { BrainEngine } from '../core/engine.ts';
import { getCliOptions } from '../core/cli-options.ts';
import { writeStdoutFinal } from '../core/cli-force-exit.ts';
import { OperationError } from '../core/ops/contract.ts';
import { maybeDelegateLocalAdministration } from '../core/persistence/local-client.ts';
import { isRustNext } from '../core/rust-next/kind.ts';
import { isValidSourceId } from '../core/source-id.ts';

const OWN_FLAGS = ['kind', 'name', 'json', 'dry-run'];
const SWITCHES = ['json', 'dry-run'];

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

async function setupOf(service: string, collectors: Collectors) {
  const { setup }: Collector = await collectors[service]!.load();
  if (!setup) throw new OperationError('invalid_params', `A source for ${service} isn't made with this command.`, `Connect ${service} with its own command; it makes the source.`);
  return setup;
}

/** What `--help` says about one service. */
export async function collectorAddHelp(service: string, collectors: Collectors = COLLECTORS): Promise<string> {
  return `${usage(service, (await setupOf(service, collectors)).flags)}\n\nMakes the source for your ${service} account. Run again with the same ID and other values, it changes them.`;
}

/** Asks the service first, so a wrong key or flag makes nothing. Then the process that holds the brain makes the source, or this one. */
export async function runCollectorAdd(service: string, args: readonly string[], config: GBrainConfig, getEngine?: () => Promise<BrainEngine>, collectors: Collectors = COLLECTORS,
  out: (text: string) => Promise<void> = writeStdoutFinal): Promise<void> {
  const { everyMinutes } = collectors[service]!;
  const setup = await setupOf(service, collectors);
  const { id, name, json, dryRun, flags } = parse(args, service, setup.flags);
  const spec: CollectorSourceSpec = { ...await setup.spec(flags), sourceId: id, ...(name ? { name } : {}) };
  const who = `${service} account ${spec.account.label ?? spec.account.id}`;
  const shown = { id, kind: service, account: spec.account, owner_only: spec.ownerOnly };
  const say = (result: Record<string, unknown>, text: string) => out(json ? `${JSON.stringify(result, null, 2)}\n` : `${text}\n`);
  if (dryRun) return say({ dry_run: true, ...shown, settings: spec.settings ?? {} }, `Dry run: the source ${id} would read the ${who}. Nothing was made.`);
  const make = async (): Promise<CollectorAdded> => {
    const { addCollectorSource, addToStore } = await import('../core/connectors/collector-add.ts');
    if (isRustNext(config)) {
      const store = new (await import('../cli/rust-next/collector-store.ts')).RustCollectorStore(config);
      return addToStore(store, spec, (source, settings) => store.configureEmpty(source, settings), collectors);
    }
    const delegated = await maybeDelegateLocalAdministration('collector_add', { spec }, config, { timeoutMs: getCliOptions().timeoutMs ?? undefined });
    return delegated.handled ? delegated.result as unknown as CollectorAdded : addCollectorSource(await getEngine!(), spec, collectors);
  };
  const { source, created, changed } = await make();
  await say({ ...shown, owner_only: source.ownerOnly, settings: source.settings, created, changed },
    `${created ? `The source ${id} reads the ${who}.` : changed ? `The source ${id} has the new settings.` : `The source ${id} is there already, with these settings.`}
  Now: gbrain sync --source ${id}
  After that autopilot reads it every ${everyMinutes} minutes.${source.ownerOnly ? '\n  Only you can read it.' : ''}`);
}
