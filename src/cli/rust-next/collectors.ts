/** `gbrain sync`, `gbrain sources status` and the doctor for a source of the opt-in rust-next engine that a collector fills (`src/core/connectors/collectors.ts`). */
import { takeAccountFlag } from '../../commands/connectors/account-flag.ts';
import type { GBrainConfig } from '../../core/config.ts';
import { COLLECTORS, type Collectors } from '../../core/connectors/collectors.ts';
import type { CollectorRunResult, CollectorStop } from '../../core/connectors/saving.ts';
import { isTokenProviderName } from '../../core/connectors/types.ts';
import { collectorFile, collectorState } from '../../core/rust-next/collector-settings.ts';
import { AUTOPILOT_LOOKS_SECONDS, collectorFacts, type SourceFacts } from '../../core/source-state.ts';
import { rustNextConfig } from './client.ts';

export interface CollectorRan {
  service: string;
  run: CollectorRunResult | null;
  /** Why it wasn't read now. Nothing is wrong. */
  waits?: string;
  failed?: string;
}

/** They end by themselves. */
const PASSES: ReadonlyArray<CollectorStop['reason']> = ['rate_limited', 'run_limit', 'busy', 'cancelled'];
const trouble = (run: CollectorRunResult | null) => run?.stopped && !PASSES.includes(run.stopped.reason) ? run.stopped.message : undefined;
const at = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

/** `gbrain connectors auth`, `status` and `logout` for a service that a collector reads. Its key is kept beside the brain, so none of them opens it. False: it's about something this engine doesn't have. */
export async function runRustNextSignIn(args: string[]): Promise<boolean> {
  const service = takeAccountFlag(args).rest.slice(1).find(arg => !arg.startsWith('-'));
  if (!['auth', 'status', 'logout'].includes(args[0]!) || !service || !isTokenProviderName(service) || !Object.hasOwn(COLLECTORS, service)) return false;
  await (await import('../../commands/connectors/index.ts')).runConnectors(null as never, args);
  return true;
}

/** One run of the source's collector. `onlyWhenDue`: nobody named the source, so it keeps to how often its service is read. */
export async function syncCollector(gbrain: GBrainConfig, source: string, { full, onlyWhenDue }: { full: boolean; onlyWhenDue: boolean }, collectors: Collectors = COLLECTORS): Promise<CollectorRan> {
  const { dir } = rustNextConfig(gbrain);
  let service = 'collector';
  try {
    service = collectorFile(dir, source)!.account.service;
    const { last_run: last } = collectorState(dir, source);
    if (!Object.hasOwn(collectors, service)) return { service, run: last, failed: `This version of gbrain has no collector for ${service}, so the source wasn't read. Its pages stay. Run gbrain upgrade, then gbrain sync --source ${source}.` };
    const { everyMinutes, load } = collectors[service]!;
    const next = last && Math.max(last.more ? 0 : last.startedAt + everyMinutes * 60_000, last.stopped?.reason === 'rate_limited' ? last.stopped.retryAt ?? 0 : 0);
    if (onlyWhenDue && next && next > Date.now()) return { service, run: last, waits: `not read now: its next turn is ${at(next)} UTC. To read it now: gbrain sync --source ${source}${trouble(last) ? `. Its last run failed: ${trouble(last)}` : ''}` };
    const [{ RustCollectorStore }, collector] = await Promise.all([import('./collector-store.ts'), load()]);
    const store = new RustCollectorStore(gbrain, { full });
    const run = await store.withAccount(await store.source(source), run => collector.collect(run));
    return { service, run, ...(trouble(run) ? { failed: trouble(run) } : {}) };
  } catch (e) { return { service, run: null, failed: e instanceof Error ? e.message : String(e) }; }
}

/** What a run did, or how a source stands, line by line. */
export function collectorLines({ service, run, waits, failed }: CollectorRan): string[] {
  if (waits) return [`${service}: ${waits}`];
  if (!run) return failed ? [`${service} failed: ${failed}`] : [`${service}: not read yet. \`gbrain sync\` reads it.`];
  return [
    `${service}: ${run.saved} saved, ${run.deleted} deleted${run.more ? ', and there is more to read' : ''}`,
    ...(failed ? [`  failed: ${failed}`] : run.stopped ? [`  ended early: ${run.stopped.message}${run.stopped.retryAt ? ` It goes on after ${at(run.stopped.retryAt)} UTC.` : ''}`] : []),
    ...(run.aside ? [`  ${run.aside} couldn't be saved and ${run.aside === 1 ? 'is' : 'are'} tried again later`] : []),
  ];
}

/** How the last run of a source went. */
export function collectorStands(dir: string, source: string): CollectorRan {
  try {
    const { last_run: run } = collectorState(dir, source);
    return { service: collectorFile(dir, source)!.account.service, run, ...(trouble(run) ? { failed: trouble(run) } : {}) };
  } catch (e) { return { service: 'collector', run: null, failed: e instanceof Error ? e.message : String(e) }; }
}

/** For the owner's list of sources (`src/core/source-state.ts`). Files that can't be read are what is wrong with it. */
export function collectorListed(dir: string, source: string, now: number): { name: string; facts: SourceFacts } {
  try {
    const { account: { service, label = null }, name = source } = collectorFile(dir, source)!, { last_run: run, last_good_at: good, older_items = null } = collectorState(dir, source);
    const last = run && { stopped: run.stopped?.reason ?? null, message: run.stopped?.message ?? null, finished_at: new Date(run.finishedAt).toISOString(), older_items };
    const every = Object.hasOwn(COLLECTORS, service) ? COLLECTORS[service]!.everyMinutes * 60 : AUTOPILOT_LOOKS_SECONDS;
    return { name, facts: { ...collectorFacts(service, label, last), lastGood: good === null ? null : new Date(good).toISOString(), expectedEverySeconds: every } };
  } catch { return { name: source, facts: { kind: 'other', expectedEverySeconds: AUTOPILOT_LOOKS_SECONDS, errors: [{ at: new Date(now).toISOString() }] } }; }
}
