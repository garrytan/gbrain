/**
 * #13438: with fact extraction turned off, a transcript that was started waits for nothing, so it goes at the ceiling an
 * untried one goes at. SessionEnd's cleanup cannot do that: the setting is in the database, which the hook never opens.
 *
 * Deleting is final, so only a file that is certainly this brain's own capture goes. A corpus directory may be shared with
 * a brain that still reads, and the database may name a person's own folder.
 */
import { readdirSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { configDir, loadConfig } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import { CORPUS_UNINGESTED_RETENTION_FACTOR, corpusFileActive, corpusFileStarted, corpusRetentionDays, corpusSpoolDir, readCorpusFailure, readCorpusProgressFile } from './corpus-segments.ts';
import { resolveCorpusFileSource } from './corpus-source.ts';

export async function releaseStartedTranscripts(engine: BrainEngine, dir: string, now: number): Promise<void> {
  const cfg = loadConfig();
  const configured = cfg?.dream?.synthesize?.session_corpus_dir;
  const captured = configured && isAbsolute(configured) ? configured : join(configDir(), 'transcripts', 'corpus');
  if (resolve(captured) !== resolve(dir)) return;
  const ceiling = corpusRetentionDays(cfg) * CORPUS_UNINGESTED_RETENTION_FACTOR * 24 * 60 * 60 * 1000;
  for (const [location, base] of [['spool', corpusSpoolDir(dir)], ['legacy', dir]] as const) {
    let names: string[];
    try {
      names = readdirSync(base).filter((name) => name.endsWith('.txt'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw e;
    }
    for (const name of names) {
      const full = join(base, name);
      const before = statSync(full, { throwIfNoEntry: false });
      if (!before || now - before.mtimeMs <= ceiling || !corpusFileStarted(full)) continue;
      const reader = readCorpusProgressFile(full)?.source?.incarnation ?? readCorpusFailure(full)?.source_incarnation;
      const owner = reader ? await resolveCorpusFileSource(engine, dir, name, location, { readOnly: true }) : null;
      if (!owner?.ok || owner.incarnation !== reader) continue;
      // A resumed session can have written the file again during the lookup. Nothing here waits from this check to the delete.
      const after = statSync(full, { throwIfNoEntry: false });
      if (after?.ino === before.ino && after.size === before.size && after.mtimeMs === before.mtimeMs && !corpusFileActive(full)) rmSync(full, { force: true });
    }
  }
}
