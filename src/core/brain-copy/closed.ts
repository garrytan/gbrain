/**
 * A brain that is being moved to the Rust engine, or was, takes no saves: two brains that both take them would soon be two different ones. The lock is in
 * the database itself, so it also stops a gbrain that has been running since before the move. Reading goes on. Nothing of it is in the schema: it's one
 * function with its triggers, made when a move begins and gone when the brain opens again.
 */
import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import { gbrainApplicationName } from '../db.ts';
import { opError } from '../ops/contract.ts';
import { CONTENTION_CODES, runPersistenceEffects } from '../persistence/effects.ts';
import { drainForGraduation } from '../persistence/graduation-drain.ts';
import { hostIdFor } from '../persistence/identity.ts';
import { FATES } from './tables.ts';

/** `closing`: a move over has begun. `moved`: the other brain is the one in use. `returning`: what was saved there is on its way back. */
export interface Closed { state: 'closing' | 'moved' | 'returning'; to: string; since: string; of?: Record<string, unknown> }

/** New requests and jobs, and who takes one up. A job of a closed brain could be paid for and not saved. */
const QUEUES = ['persistence_requests', 'minion_jobs'];
/** Whoever writes a file, commits, pushes or pulls takes one of these first. The files are the other brain's now. */
const HANDS_ON_FILES = ['persistence_effects', 'gbrain_cycle_locks'];
const WAIT_FOR_JOBS_MS = 60_000;
const WAIT_FOR_SAVES_MS = 60_000;
const LOCK_ATTEMPTS = 12;

const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;
const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

async function schemaOf(engine: BrainEngine): Promise<string> {
  const [row] = await engine.executeRaw<{ schema: string }>("SELECT n.nspname AS schema FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = 'pages'::regclass");
  return quoted(row!.schema);
}

export async function readClosed(engine: BrainEngine): Promise<Closed | null> {
  const [row] = await engine.executeRaw<{ state: string | null }>(`SELECT obj_description(p.oid, 'pg_proc') AS state FROM pg_proc p
    WHERE p.proname = 'gbrain_closed' AND p.pronamespace = (SELECT relnamespace FROM pg_class WHERE oid = 'pages'::regclass)`);
  return row?.state ? JSON.parse(row.state) as Closed : null;
}

const SAYS: Record<Closed['state'], string> = {
  closing: 'brain_moved: this brain is being moved to the Rust engine, so nothing is saved in it until that is done. This was not saved. If the move was stopped, run the same gbrain engine move again, or gbrain engine back to open this brain as it was.',
  moved: 'brain_moved: this brain was moved to the Rust engine, so nothing is saved in it any more. This was not saved. Restart this gbrain so that it uses the new brain, or run gbrain engine back to return to this one.',
  returning: 'brain_moved: what was saved on the Rust engine is on its way back into this brain, so nothing else is saved in it until that is done. This was not saved. If it was stopped, run gbrain engine back again.',
};

/** Writes the state, and the one connection name that may save in spite of it. */
async function write(tx: BrainEngine, schema: string, closed: Closed, through?: string): Promise<void> {
  await tx.executeRaw(`CREATE OR REPLACE FUNCTION ${schema}.gbrain_closed() RETURNS trigger LANGUAGE plpgsql AS $gbrain$ BEGIN
    ${through ? `IF current_setting('application_name', true) = ${literal(through)} THEN RETURN NEW; END IF;` : ''}
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = ${literal(SAYS[closed.state])};
  END $gbrain$`);
  await tx.executeRaw(`COMMENT ON FUNCTION ${schema}.gbrain_closed() IS ${literal(JSON.stringify(closed))}`);
}

/** Two commands with a config.json of their own each can be at work on one brain at once. Each goes on only from the state that it read or wrote itself: otherwise one of them would open the brain under the other, and what is saved then would be in no brain that is in use. */
async function isStill(tx: BrainEngine, was: Closed | null): Promise<boolean> {
  await tx.executeRaw("SELECT pg_advisory_xact_lock(hashtext('gbrain:closed'))");
  const is = await readClosed(tx);
  return is?.state === was?.state && is?.since === was?.since;
}
const changed = () => opError('config_error', 'Another gbrain engine move or back changed the state of this brain meanwhile, so this one stopped.', 'Let the other one finish. If there is none, run the command again.');

/** What became of the state `was` meanwhile. Another move since then is somebody else's, and nobody goes on from that. */
export async function readAgain(engine: BrainEngine, was: Closed | null): Promise<Closed | null> {
  const is = await readClosed(engine);
  if (is && is.since !== was?.since) throw changed();
  return is;
}

/** Closing and opening wait for whoever is in a table, but not for long: everybody after them would wait too. */
async function withLocks<T>(engine: BrainEngine, what: (tx: BrainEngine) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await engine.transaction(async tx => {
        // Whoever waited for a lock has to see what the one before it did.
        await tx.executeRaw('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
        await tx.executeRaw("SET LOCAL lock_timeout = '5s'");
        await tx.executeRaw('SET LOCAL statement_timeout = 0');
        return what(tx);
      });
      // capability-refusal-ok: only a lock that wasn't free and a role that may not are handled, everything else is thrown again.
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === '42501') throw opError('config_error', `This database role may not close the brain for saves: ${(e as Error).message}`, 'Use the role that owns gbrain\'s tables.');
      if ((code !== '55P03' && code !== '40P01') || attempt === LOCK_ATTEMPTS) throw e;
      await new Promise(r => setTimeout(r, 250 * attempt));
    }
  }
}

/** Goes on from the state `was` to the next one, or refuses. */
export async function markClosed(engine: BrainEngine, closed: Closed, was: Closed | null, through?: string): Promise<void> {
  const schema = await schemaOf(engine);
  await withLocks(engine, async tx => {
    if (!await isStill(tx, was)) throw changed();
    await write(tx, schema, closed, through);
  });
}

/** Lets this process save in a closed brain, and nobody else. */
export async function letThrough(engine: BrainEngine, closed: Closed, was: Closed): Promise<void> {
  const name = gbrainApplicationName();
  if (engine.kind === 'pglite') await engine.executeRaw(`SET application_name = ${literal(name)}`);
  const [row] = await engine.executeRaw<{ name: string }>("SELECT current_setting('application_name', true) AS name");
  if (row?.name !== name) {
    throw opError('config_error', 'The connection to Postgres goes through a pooler that hides who is connected, so this command can\'t be told from other writers.', 'Set database_url under moved_from in config.json to the direct address of the database, and run it again.');
  }
  await markClosed(engine, closed, was, name);
}

/** False, and nothing done, if the brain isn't in the state `was` any more. */
export async function openIfStill(engine: BrainEngine, was: Closed | null): Promise<boolean> {
  const schema = await schemaOf(engine);
  return withLocks(engine, async tx => {
    if (!await isStill(tx, was)) return false;
    await tx.executeRaw(`DROP FUNCTION IF EXISTS ${schema}.gbrain_closed() CASCADE`);
    return true;
  });
}
export async function openAgain(engine: BrainEngine, was: Closed | null): Promise<void> {
  if (!await openIfStill(engine, was)) throw changed();
}

const activeJobs = (engine: BrainEngine) => engine.executeRaw<{ id: number; name: string }>("SELECT id, name FROM minion_jobs WHERE status = 'active' AND lock_until > now() ORDER BY id LIMIT 20");

/** Where this brain commits what it saves, it does so a little later, and the other brain needs the files committed. It pushes them itself, once it knows that
 * nobody took anything out of the remote. What Git refuses is named when the files are looked at. */
async function commitWhatIsOwed(engine: BrainEngine, config: GBrainConfig): Promise<void> {
  const signal = AbortSignal.timeout(WAIT_FOR_SAVES_MS);
  while (!signal.aborted) {
    if (await runPersistenceEffects(engine, config, { hostId: hostIdFor(engine), checkoutOnly: true, commitOnly: true, limit: 20, signal })) continue;
    // Another process may be at it, or in the way for a moment.
    if (!(await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE kind = 'git' AND state IN ('queued', 'running') AND (error_code IS NULL OR error_code = ANY($1::text[])) LIMIT 1", [CONTENTION_CODES])).length) return;
    await new Promise(r => setTimeout(r, 250));
  }
}

/** Finishes what a way back that was killed had still to save, so that this one sees what is there. What can't be finished is named when a save meets it. */
export const finishSaves = (engine: BrainEngine, config: GBrainConfig) => drainForGraduation(engine, { timeoutMs: WAIT_FOR_SAVES_MS, hostId: hostIdFor(engine), config });

/** Takes no new saves, finishes those that were accepted, then closes every table the move brings over. If that fails, the brain is open again. */
export async function closeForMove(engine: BrainEngine, to: string, config: GBrainConfig, waitMs = WAIT_FOR_JOBS_MS): Promise<Closed> {
  const deadline = Date.now() + waitMs;
  for (let jobs = await activeJobs(engine); jobs.length; jobs = await activeJobs(engine)) {
    if (Date.now() >= deadline) {
      throw opError('config_error', `These jobs are still running, and a closed brain can't take what they save: ${jobs.map(j => `${j.name} (${j.id})`).join(', ')}.`, 'Wait until they are done, or stop them with gbrain jobs cancel <id>, and run the command again. Nothing was changed.');
    }
    await new Promise(r => setTimeout(r, 1000));
  }
  const schema = await schemaOf(engine);
  const closed: Closed = { state: 'closing', to, since: new Date().toISOString() };
  await withLocks(engine, async tx => {
    if (!await isStill(tx, null)) throw changed();
    await write(tx, schema, closed);
    await tx.executeRaw(`CREATE OR REPLACE TRIGGER gbrain_closed BEFORE INSERT ON ${schema}.persistence_requests FOR EACH STATEMENT EXECUTE FUNCTION ${schema}.gbrain_closed()`);
  });
  try {
    const { blockers } = await finishSaves(engine, config);
    if (blockers.length) {
      throw opError('config_error', `Saves that this brain accepted aren't finished, so it can't be closed:\n${blockers.map(b => `  - ${b.detail}`).join('\n')}`, `${blockers.flatMap(b => (b.argv ? [b.argv.join(' ')] : [])).slice(0, 3).join('; ') || 'Wait a minute'}. Then run the command again. The brain is open as before.`);
    }
    await commitWhatIsOwed(engine, config);
    await withLocks(engine, async tx => {
      if (!await isStill(tx, closed)) throw changed();
      const there = new Set((await tx.executeRaw<{ name: string }>(`SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace = (SELECT relnamespace FROM pg_class WHERE oid = 'pages'::regclass) AND c.relkind IN ('r', 'p') AND NOT c.relispartition`)).map(t => t.name));
      const trigger = (when: string, table: string, each: string, name = 'gbrain_closed') => tx.executeRaw(`CREATE OR REPLACE TRIGGER ${name} BEFORE ${when} ON ${schema}.${quoted(table)} FOR EACH ${each} EXECUTE FUNCTION ${schema}.gbrain_closed()`);
      for (const [table, fate] of FATES) if (fate !== 'not_needed' && there.has(table)) await trigger('INSERT OR UPDATE OR DELETE OR TRUNCATE', table, 'STATEMENT');
      for (const table of [...QUEUES, ...HANDS_ON_FILES.filter(t => there.has(t))]) {
        await trigger('INSERT', table, 'STATEMENT');
        // A worker that finds nothing to do runs its UPDATE too, on no row.
        await trigger('UPDATE', table, 'ROW', 'gbrain_closed_row');
      }
    });
  } catch (e) {
    await openIfStill(engine, closed);
    throw e;
  }
  return closed;
}
