/**
 * What `gbrain doctor` says about a brain on the opt-in rust-next engine, beside the `connection` check: whether every save reached its folder,
 * which files aren't read, what lacks an embedding, whether the timer, Google and the chats keep up, and how old the newest backup is. On other engines it's silent.
 * It reads what `gbrain sources status` shows and the files that the commands leave in the brain's folder, and changes nothing.
 */
import type { Check } from '../../doctor.ts';
import { doctorVerify, agentFix } from '../check-fix.ts';
import { entryChecks, type DoctorContext, type DoctorEntry } from '../context.ts';
import { loadConfig, type GBrainConfig } from '../../../core/config.ts';
import type { Went } from '../../../cli/rust-next/autopilot.ts';
import type { GoogleRun } from '../../../core/rust-next/google-settings.ts';
import { aboutBackups } from '../../../core/rust-next/backup-settings.ts';
import { isRustNext } from '../../../core/rust-next/kind.ts';
import { COLLECTOR_KIND } from '../../../core/connectors/collector-config.ts';

/** The timer runs every five minutes; after this long it stands still. */
const STILL_MS = 3 * 3_600_000;
const SHOWN = 5;

/** The brain's config if it is a rust-next one that this run is about. */
function rustNextDoctorConfig(ctx: Pick<DoctorContext, 'engine' | 'connectError'>): GBrainConfig | null {
  if (ctx.engine || ctx.connectError !== undefined) return null;
  // silent-read-ok: a config that can't be read is reported by the connection check of every engine.
  try { const config = loadConfig(); return isRustNext(config) ? config : null; } catch { return null; }
}

const joined = (all: string[]) => `${all.slice(0, SHOWN).join('; ')}${all.length > SHOWN ? `; and ${all.length - SHOWN} more` : ''}`;
const statusFix = (check: string) => agentFix(['gbrain', 'sources', 'status'], 'Shows every source with each of its files and saves.', check);

function aboutBackup(config: GBrainConfig, dir: string, last: Went | undefined): Check {
  const name = 'rust_backup';
  try {
    const { says, late, off, newest, lacks } = aboutBackups(config, dir);
    // One that lacks something ends as failed too, and says no more than the backup does.
    const isOlder = newest < Date.parse(last?.at ?? '') - (last?.seconds ?? 0) * 1000 - 5000;
    const failed = !off && last?.ok === false && isOlder ? `; the last try, at ${last.at}, failed: ${(last.said ?? '').split('\n').slice(0, 2).join(' ').slice(0, 300)}` : '';
    if (lacks.length) return { name, status: 'warn', message: `${says}${failed}. ${joined(lacks)}`, details: { problems: lacks }, fix_unavailable_reason: 'no_safe_automatic_fix' };
    if (!late && !failed) return { name, status: 'ok', message: says, ...(off ? { severity: 'info' as const, readiness_state: 'disabled_by_choice' as const } : {}) };
    return { name, status: 'warn', message: `${says}${failed}`, fix: agentFix(['gbrain', 'engine', 'backup'], 'Backs up the whole brain now, also while it is in use.', name) };
  } catch (e) {
    const { message, suggestion } = e as Error & { suggestion?: string };
    return { name, status: 'warn', message: `${message}${suggestion ? ` ${suggestion}` : ''}`, fix_unavailable_reason: 'no_safe_automatic_fix' };
  }
}

/** Sources that came with a moved brain and that a collector filled there. None runs on this engine yet, and a sync says nothing about them. */
export async function notCollectedHere(sources: ReadonlyArray<{ id: string }>, configThen: (id: string) => Promise<Record<string, unknown>>): Promise<string[]> {
  const says: string[] = [];
  for (const { id } of sources) {
    let was: Record<string, unknown>;
    try { was = await configThen(id); } catch (e) { return [...says, `${id}: whether something has to be collected for it can't be read: ${(e as Error).message}`]; }
    const { kind, service } = was;
    if (kind === COLLECTOR_KIND) says.push(`${id}: nothing new from ${service} is saved here, because the Rust engine doesn't collect from it yet. Its pages stay. gbrain engine back takes you back to the old brain, which reads what came since. gbrain sources archive ${id} ends this reminder and hides its pages from search`);
  }
  return says;
}

async function runRustEngine(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = entryChecks(ctx);
  const config = rustNextDoctorConfig(ctx);
  // The `connection` check says it when the engine wasn't asked or doesn't answer.
  if (!config || ctx.fastMode) return checks;
  const [{ rustNextConfig, converse, ask }, { all: allSources, notAddedHere, uncommitted, troubles }, { modelOf, lastRun }, { lastRounds }, { archiveState }, { googleSettings, linkedGoogle, configThere }] = await Promise.all([
    import('../../../cli/rust-next/client.ts'), import('../../../cli/rust-next/sources.ts'), import('../../../cli/rust-next/embed.ts'), import('../../../cli/rust-next/autopilot.ts'), import('../../../cli/rust-next/archive.ts'), import('../../../core/rust-next/google-settings.ts'),
  ]);

  let all: Awaited<ReturnType<typeof allSources>>, dir: string;
  try {
    const at = rustNextConfig(config);
    [dir, all] = [at.dir, await allSources(at)];
  } catch { return checks; } // silent-read-ok: the connection check reports it.
  if (!all) return checks; // an engine from before `gbrain sources`
  const sources = all.filter(s => !s.archived);

  const stuck = sources.flatMap(s => troubles({ ...s, unread: undefined, not_pushed_because: null }).map(t => `${s.id}: ${t}`));
  checks.push(stuck.length === 0
    ? { name: 'rust_saves', status: 'ok', message: `Every save is in its folder (${sources.length} sources)` }
    : { name: 'rust_saves', status: 'fail', message: joined(stuck), details: { problems: stuck }, fix: statusFix('rust_saves') });

  const unread = sources.flatMap(s => {
    const open = s.path ? uncommitted(s.path) : 0;
    return [...troubles({ unread: s.unread, not_pushed_because: s.not_pushed_because }), ...(open ? [`${open} changed pages aren't committed, so they aren't read`] : [])].map(t => `${s.id}: ${t}`);
  });
  checks.push(unread.length === 0
    ? { name: 'rust_files', status: 'ok', message: 'Every page in the folders is read' }
    : { name: 'rust_files', status: 'warn', message: joined(unread), details: { problems: unread }, fix: statusFix('rust_files') });

  const model = modelOf(config);
  if ('off' in model) checks.push({ name: 'rust_embeddings', status: 'ok', severity: 'info', readiness_state: 'disabled_by_choice', message: `Search goes by words alone: ${model.off}` });
  else {
    const engine = await converse(rustNextConfig(config));
    try {
      const { passages } = (await engine.ask({ op: 'left', column: model.column })).left as { passages: number };
      const last = lastRun(dir);
      const why = last?.state === 'failed' ? `: the last try failed: ${last.why}` : last?.state === 'needs_approval' ? ', which costs enough that it waits for your yes' : '';
      checks.push(passages === 0
        ? { name: 'rust_embeddings', status: 'ok', message: `Every passage has its embedding (${model.model})` }
        : { name: 'rust_embeddings', status: 'warn', message: `${passages} passages have no embedding yet${why}`, details: { passages, last_run: last },
          fix: { argv: ['gbrain', 'embed', '--dry-run'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Says how many there are and what they cost; `gbrain embed` makes them.', verify: doctorVerify('rust_embeddings') } });
    } catch (e) {
      const { message, suggestion } = e as Error & { suggestion?: string };
      checks.push({ name: 'rust_embeddings', status: 'warn', message: `${message}${suggestion ? ` ${suggestion}` : ''}`, fix_unavailable_reason: 'no_safe_automatic_fix' });
    } finally { engine.close(); }
  }

  const { backup, ...others } = lastRounds(dir);
  const rounds = Object.entries(others);
  let chats: ReturnType<typeof archiveState>['last'], noChats: string[] = [];
  try { chats = archiveState(dir).last; } catch (e) { noChats = [(e as Error).message]; }
  let google: Array<{ id: string; last?: GoogleRun | string }>;
  try { google = linkedGoogle(dir).map(({ id }) => ({ id, last: googleSettings(dir, id)!.last })); } catch (e) { google = [{ id: '', last: (e as Error).message }]; }
  const newest = Math.max(...rounds.map(([, r]) => Date.parse(r.at)));
  const behind = [
    ...rounds.filter(([, r]) => !r.ok).map(([name, r]) => `${name} failed at ${r.at}: ${(r.said ?? '').split('\n').slice(0, 2).join(' ').slice(0, 300)}`),
    ...(rounds.length > 0 && Date.now() - newest > STILL_MS ? [`gbrain autopilot has done nothing since ${new Date(newest).toISOString()}`] : []),
    ...google.flatMap(({ id, last: ran }) => {
      if (typeof ran === 'string') return [ran];
      return ran ? [...Object.entries(ran.errors).map(([what, text]) => `${id}: ${what} failed: ${text}`), ...(ran.failing.length ? [`${id}: ${ran.failing.length} items can't be saved, such as ${ran.failing[0]!.item}: ${ran.failing[0]!.why}`] : [])] : [`${id}: not read yet`];
    }),
    ...(await notAddedHere(config, rustNextConfig(config), sources)).map(({ id, says }) => `${id}: ${says}`),
    ...await notCollectedHere(sources, async id => {
      const { was } = (await ask(rustNextConfig(config), { op: 'filled', source: id, of: [] })).filled as { was: { config?: unknown } | null };
      return configThere(was?.config);
    }),
    ...noChats,
    ...(chats?.failed ? [`${chats.failed} days of chats couldn't be saved at ${chats.at}`] : []),
  ];
  checks.push(behind.length > 0
    ? { name: 'rust_upkeep', status: 'warn', message: joined(behind), details: { problems: behind }, fix: agentFix(['gbrain', 'autopilot', '--status'], 'Says whether the timer runs, and shows its log.', 'rust_upkeep') }
    : rounds.length > 0
      ? { name: 'rust_upkeep', status: 'ok', message: `gbrain autopilot keeps this brain up to date, last at ${new Date(newest).toISOString()}` }
      : { name: 'rust_upkeep', status: 'ok', severity: 'info', readiness_state: 'disabled_by_choice', message: 'gbrain autopilot has never run here. Folders are followed while gbrain serve or a command runs; `gbrain autopilot --install` also reads Google, backs up the brain once a day, and saves chats once `gbrain transcripts archive on` was run' });
  checks.push(aboutBackup(config, dir, backup));
  return checks;
}

export const rustEngineEntry: DoctorEntry = {
  name: 'rust_saves',
  emits: ['rust_saves', 'rust_files', 'rust_embeddings', 'rust_upkeep', 'rust_backup'],
  run: runRustEngine,
};
