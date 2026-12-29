/**
 * What `gbrain doctor` says about a brain on the opt-in rust-next engine, instead of the database checks: whether the engine answers, whether every save
 * reached its folder, which files aren't read, what lacks an embedding, and whether the timer, Google and the chats keep up. On other engines it's silent.
 * It reads what `gbrain sources status` shows and the files that the commands leave in the brain's folder, and changes nothing.
 */
import type { Check } from '../../doctor.ts';
import { doctorVerify, agentFix } from '../check-fix.ts';
import type { DoctorContext, DoctorEntry } from '../context.ts';
import { loadConfig, type GBrainConfig } from '../../../core/config.ts';
import type { GoogleRun } from '../../../core/rust-next/google-settings.ts';
import { isRustNext } from '../../../core/rust-next/kind.ts';

/** The timer runs every five minutes; after this long it stands still. */
const STILL_MS = 3 * 3_600_000;
const SHOWN = 5;

/** The brain's config if it is a rust-next one that this run is about. */
export function rustNextDoctorConfig(ctx: Pick<DoctorContext, 'engine' | 'connectError'>): GBrainConfig | null {
  if (ctx.engine || ctx.connectError !== undefined) return null;
  // silent-read-ok: a config that can't be read is reported by the connection check of every engine.
  try { const config = loadConfig(); return isRustNext(config) ? config : null; } catch { return null; }
}

const joined = (all: string[]) => `${all.slice(0, SHOWN).join('; ')}${all.length > SHOWN ? `; and ${all.length - SHOWN} more` : ''}`;
const statusFix = (check: string) => agentFix(['gbrain', 'sources', 'status'], 'Shows every source with each of its files and saves.', check);

async function runRustEngine(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  const config = rustNextDoctorConfig(ctx);
  if (!config) return checks;
  if (ctx.fastMode) {
    checks.push({ name: 'connection', status: 'warn', message: 'The rust-next engine wasn\'t asked (--fast).', readiness_state: 'unknown', fix: agentFix(['gbrain', 'doctor', '--json'], 'Asks the engine too.', 'connection') });
    return checks;
  }
  const [{ rustNextConfig, converse }, { all: allSources, uncommitted, troubles }, { modelOf, lastRun }, { lastRounds }, { archiveState }, { googleSettings, linkedGoogle }] = await Promise.all([
    import('../../../cli/rust-next/client.ts'), import('../../../cli/rust-next/sources.ts'), import('../../../cli/rust-next/embed.ts'), import('../../../cli/rust-next/autopilot.ts'), import('../../../cli/rust-next/archive.ts'), import('../../../core/rust-next/google-settings.ts'),
  ]);

  let all: Awaited<ReturnType<typeof allSources>>, dir: string;
  try {
    const at = rustNextConfig(config);
    [dir, all] = [at.dir, await allSources(at)];
  } catch (e) {
    const { message, suggestion } = e as Error & { suggestion?: string };
    checks.push({ name: 'connection', status: 'fail', message: `${message}${suggestion ? ` ${suggestion}` : ''}`, readiness_state: 'unknown', fix_unavailable_reason: 'no_safe_automatic_fix' });
    return checks;
  }
  const sources = all.filter(s => !s.archived);
  checks.push({ name: 'connection', status: 'ok', message: `Connected, ${all.reduce((n, s) => n + s.pages, 0)} pages (rust-next)`, details: { engine: 'rust-next' } });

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

  const rounds = Object.entries(lastRounds(dir));
  const chats = archiveState(dir).last;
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
    ...(chats?.failed ? [`${chats.failed} days of chats couldn't be saved at ${chats.at}`] : []),
  ];
  checks.push(behind.length > 0
    ? { name: 'rust_upkeep', status: 'warn', message: joined(behind), details: { problems: behind }, fix: agentFix(['gbrain', 'autopilot', '--status'], 'Says whether the timer runs, and shows its log.', 'rust_upkeep') }
    : rounds.length > 0
      ? { name: 'rust_upkeep', status: 'ok', message: `gbrain autopilot keeps this brain up to date, last at ${new Date(newest).toISOString()}` }
      : { name: 'rust_upkeep', status: 'ok', severity: 'info', readiness_state: 'disabled_by_choice', message: 'gbrain autopilot has never run here. Folders are followed while gbrain serve or a command runs; `gbrain autopilot --install` also reads Google and saves chats' });
  return checks;
}

export const rustEngineEntry: DoctorEntry = {
  name: 'rust_saves',
  emits: ['connection', 'rust_saves', 'rust_files', 'rust_embeddings', 'rust_upkeep'],
  run: runRustEngine,
};
