/**
 * Where a brain's captured session files are (#13376).
 *
 * `gbrain config set dream.synthesize.session_corpus_dir` writes the database row the readers use. The engine-free
 * session hooks read `config.json` only, so they keep writing to the folder named there, or to the default one. A
 * lane that turns captured sessions into facts therefore looks in both; the setting adds a folder to read and never
 * takes the hooks' folder away.
 *
 * The hooks' folder belongs to the host brain: a mounted brain reads only its own folder.
 */
import { isAbsolute, join, relative } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { HOST_BRAIN_ID } from '../brain-registry.ts';
import { resolveBrainId } from '../brain-resolver.ts';
import { getCliOptions } from '../cli-options.ts';
import { loadConfig } from '../config.ts';
import { resolveGbrainHome } from '../gbrain-home.ts';
import { resolveCorpusDirValue } from './checkpoint-policy.ts';
import { corpusDirIdentity, corpusSpoolDir } from './corpus-segments.ts';
import { listCorpusSourceHolds, type CorpusSourceHolds } from './corpus-source.ts';

const CORPUS_KEY = 'dream.synthesize.session_corpus_dir';

function fileSetting(): unknown {
  // silent-read-ok: the hooks fall back to the default folder too when config.json can't be read
  try { return loadConfig()?.dream?.synthesize?.session_corpus_dir; } catch { return undefined; }
}

function servesHostBrain(): boolean {
  // silent-read-ok: when it isn't clear which brain this is, the host's private sessions stay out
  try { return resolveBrainId(getCliOptions().brain) === HOST_BRAIN_ID; } catch { return false; }
}

/** The setting's folder, then the folder the session hooks write to when that is another one. */
export async function sessionCorpusDirs(engine: Pick<BrainEngine, 'getConfig'>): Promise<string[]> {
  const fallback = join(resolveGbrainHome(), 'transcripts', 'corpus');
  const inFile = fileSetting();
  const configured = resolveCorpusDirValue(await engine.getConfig(CORPUS_KEY), inFile, fallback, isAbsolute);
  if (!servesHostBrain()) return [configured];
  const hooks = resolveCorpusDirValue(null, inFile, fallback, isAbsolute);
  return corpusDirIdentity(hooks) === corpusDirIdentity(configured) ? [configured] : [configured, hooks];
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

/**
 * The held files of each root, counted once when one root is inside another: each root's own walk leaves the other out,
 * so a mapping lands in the session records its files are read with.
 */
export function heldCorpusSessions(roots: readonly string[], soleSource: boolean): Array<{ root: string; holds: CorpusSourceHolds }> {
  const spools = new Set(roots.map(root => corpusDirIdentity(corpusSpoolDir(root))));
  const walked = roots.filter(root => !spools.has(corpusDirIdentity(root)));
  return walked.map(root => ({ root, holds: listCorpusSourceHolds(root, soleSource, { includeIngested: true, otherRoots: walked.filter(other => other !== root) }) }));
}
