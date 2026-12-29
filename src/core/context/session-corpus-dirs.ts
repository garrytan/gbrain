/**
 * Where a brain's captured session files are (#13376). `gbrain config set dream.synthesize.session_corpus_dir` writes
 * the database, which the sweep, serve and doctor read. The session hooks never open the database: they write to the
 * folder `config.json` names, else to the default one. So the host brain reads both folders.
 */
import { realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { HOST_BRAIN_ID } from '../brain-registry.ts';
import { resolveBrainId } from '../brain-resolver.ts';
import { getCliOptions } from '../cli-options.ts';
import { configDir, loadConfigFileOnly, type GBrainConfig } from '../config.ts';
import type { BrainEngine } from '../engine.ts';

const absolute = (value: unknown): string | null => typeof value === 'string' && isAbsolute(value.trim()) ? value.trim() : null;
const identity = (dir: string): string => { try { return realpathSync(dir); } catch { return resolve(dir); } };

/** Which brain this process has open: the `host` one that `config.json` and the hooks belong to, a `mounted` one, or `another` database: the environment names it and `config.json` doesn't, or that file can't be read. */
type Opened = 'host' | 'mounted' | 'another';
function openedBrain(file: GBrainConfig | null): Opened {
  try { if (resolveBrainId(getCliOptions().brain ?? null) !== HOST_BRAIN_ID) return 'mounted'; } catch { return 'mounted'; }
  const named = file?.database_url ?? file?.database_path;
  return [process.env.GBRAIN_DATABASE_URL, process.env.DATABASE_URL].every(url => !url || url === named) ? 'host' : 'another';
}

/** Set once per open engine: a serve keeps its database for life, whatever the selection says later. */
const opened = new WeakMap<object, Opened>();

/** The folder the setting names, then the hooks' folder when that is another one. A mounted brain never reads the host's private sessions: without a folder in its own settings it has none. */
export async function sessionCorpusDirs(engine: Pick<BrainEngine, 'getConfig'>): Promise<string[]> {
  const inDatabase = absolute(await engine.getConfig('dream.synthesize.session_corpus_dir'));
  const byDefault = join(configDir(), 'transcripts', 'corpus');
  let file: GBrainConfig | null = null, unreadable = false;
  try { file = loadConfigFileOnly(); } catch { unreadable = true; } // silent-read-ok: with an unreadable config.json only the setting's folder is read
  let brain = opened.get(engine);
  if (!brain) {
    brain = openedBrain(file);
    if (!unreadable) opened.set(engine, brain);
  }
  if (brain === 'mounted') return inDatabase ? [inDatabase] : [];
  if (brain === 'another' || unreadable) return [inDatabase ?? byDefault];
  const hooks = absolute(file?.dream?.synthesize?.session_corpus_dir) ?? byDefault;
  return inDatabase && identity(inDatabase) !== identity(hooks) ? [inDatabase, hooks] : [hooks];
}
