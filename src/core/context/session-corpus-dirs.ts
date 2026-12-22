/**
 * Where a brain's captured session files are (#13376).
 *
 * `gbrain config set dream.synthesize.session_corpus_dir` writes the database row the readers use. The engine-free
 * session hooks read `config.json` only, so they keep writing to the folder named there, or to the default one. A
 * lane that turns captured sessions into facts therefore looks in both; the setting adds a folder to read and never
 * takes the hooks' folder away.
 *
 * `config.json`, the hooks and the default folder belong to the host brain. A mounted brain, or another database named
 * by a URL in the environment, learns only from the folder its own database names.
 */
import { stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { loadConfig, loadConfigWithEngine, type GBrainConfig } from '../config.ts';
import { resolveGbrainHome } from '../gbrain-home.ts';
import { brainOfEngine } from '../host-brain.ts';
import { resolveCorpusDirValue } from './checkpoint-policy.ts';
import { relativeEscapesRoot } from '../path-confine.ts';
import { corpusDirIdentity, corpusSpoolDir } from './corpus-segments.ts';
import { listCorpusSourceHolds, type CorpusSourceHolds } from './corpus-source.ts';

const CORPUS_KEY = 'dream.synthesize.session_corpus_dir';

function fileSetting(): unknown {
  // silent-read-ok: the hooks fall back to the default folder too when config.json can't be read
  try { return loadConfig()?.dream?.synthesize?.session_corpus_dir; } catch { return undefined; }
}

const defaultDir = (): string => join(resolveGbrainHome(), 'transcripts', 'corpus');

/** The setting's folder, then the folder the session hooks write to when that is another one. */
export async function sessionCorpusDirs(
  engine: Pick<BrainEngine, 'getConfig'>,
  read: (key: string) => Promise<string | null> = key => engine.getConfig(key),
): Promise<string[]> {
  const inDatabase = await read(CORPUS_KEY);
  if (brainOfEngine(engine) !== 'host') return inDatabase && isAbsolute(inDatabase.trim()) ? [inDatabase.trim()] : [];
  const inFile = fileSetting();
  const configured = resolveCorpusDirValue(inDatabase, inFile, defaultDir(), isAbsolute);
  const hooks = resolveCorpusDirValue(null, inFile, defaultDir(), isAbsolute);
  return corpusDirIdentity(hooks) === corpusDirIdentity(configured) ? [configured] : [configured, hooks];
}

/** The hooks' folder when this brain leaves it unread only because a database URL in the environment took the host's place. */
export function hookCorpusDirLeftUnread(engine: Pick<BrainEngine, 'getConfig'>, readDirs: readonly string[]): string | null {
  if (brainOfEngine(engine) !== 'replaced') return null;
  const hooks = resolveCorpusDirValue(null, fileSetting(), defaultDir(), isAbsolute);
  return readDirs.some(dir => corpusDirIdentity(dir) === corpusDirIdentity(hooks)) ? null : hooks;
}

type DreamSettings = NonNullable<NonNullable<GBrainConfig['dream']>['synthesize']>;
export type TranscriptDirs = Pick<DreamSettings, 'session_corpus_dir' | 'meeting_transcripts_dir'>;

/** The transcript folders atom extraction reads: `config.json` first on the host brain, the brain's own database alone on any other. */
export async function atomTranscriptDirs(engine: BrainEngine, load: () => GBrainConfig | Promise<GBrainConfig | null> | null = () => loadConfigWithEngine(engine)): Promise<TranscriptDirs> {
  if (brainOfEngine(engine) === 'host') return (await load())?.dream?.synthesize ?? {};
  const [sessions, meetings] = await Promise.all([engine.getConfig(CORPUS_KEY), engine.getConfig('dream.synthesize.meeting_transcripts_dir')]);
  return { ...(sessions ? { session_corpus_dir: sessions } : {}), ...(meetings ? { meeting_transcripts_dir: meetings } : {}) };
}

/** A brain other than the host reads no transcript outside the folders its own database names, also when an old batch still points at one. */
export function transcriptIsOutsideBrain(engine: BrainEngine, filePath: string, dirs: TranscriptDirs): boolean {
  if (brainOfEngine(engine) === 'host') return false;
  return ![dirs.session_corpus_dir, dirs.meeting_transcripts_dir].some(dir => {
    const inside = dir ? relative(resolve(dir), resolve(filePath)) : '';
    return inside !== '' && !relativeEscapesRoot(inside);
  });
}

/** `files` by the time they were last written, the oldest first. What `mayLook` leaves no time to look at comes last. */
export async function longestWaitingFirst<F extends { base: string; name: string }>(files: readonly F[], mayLook: () => boolean): Promise<F[]> {
  const age = new Map<F, number>();
  for (let i = 0; i < files.length && mayLook(); i += 64) {
    await Promise.all(files.slice(i, i + 64).map(async file => { age.set(file, (await stat(join(file.base, file.name)).catch(() => null))?.mtimeMs ?? Infinity); }));
  }
  const since = (file: F) => age.get(file) ?? Infinity;
  return [...files].sort((x, y) => since(x) < since(y) ? -1 : since(x) > since(y) ? 1 : 0);
}

export interface CorpusScan {
  /** The corpus folder whose session records name the source of the files in `base`. */
  root: string;
  /** The one directory to list. */
  base: string;
  location: 'spool' | 'legacy';
  /** What to call a file of this directory in a report: the short name, or the full path outside the first root. */
  label: (name: string) => string;
}

/** Every directory of `roots` that can hold corpus files, each once: all the captures (`sourced/`) before any loose file. */
export function corpusScans(roots: readonly string[]): CorpusScan[] {
  const seen = new Set<string>();
  const scans: CorpusScan[] = [];
  for (const location of ['spool', 'legacy'] as const) {
    for (const root of roots) {
      const base = location === 'spool' ? corpusSpoolDir(root) : root;
      const identity = corpusDirIdentity(base);
      if (seen.has(identity)) continue;
      seen.add(identity);
      scans.push({ root, base, location, label: name => root === roots[0] ? relative(root, join(base, name)) : join(base, name) });
    }
  }
  return scans;
}

/** The held files of each root, each counted once and under the root whose session records its sweep reads. */
export function heldCorpusSessions(roots: readonly string[], soleSource: boolean): Array<{ root: string; holds: CorpusSourceHolds }> {
  return roots.map(root => ({ root, holds: listCorpusSourceHolds(root, soleSource, { includeIngested: true, otherRoots: roots.filter(other => other !== root) }) }));
}
