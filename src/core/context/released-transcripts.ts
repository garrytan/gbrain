/**
 * #13438: with fact extraction turned off, a transcript that was started waits for nothing, so it goes at the ceiling an
 * untried one goes at. SessionEnd's cleanup cannot do that: the setting is in the database, which the hook never opens.
 *
 * Deleting is final, so only a file that is certainly this brain's own capture goes. A corpus directory may be shared with
 * a brain that still reads, and a folder the user chose holds their own files, so nothing goes there (#13401). One with
 * slash-command text an earlier gbrain left out stays until the owner lets it go (#13131).
 */
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { configDir, loadConfig } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import { CORPUS_UNINGESTED_RETENTION_FACTOR, corpusFileStarted, corpusRetentionDays, corpusSpoolDir, holdsDroppedCommandText, readCorpusFailure, readCorpusProgressFile } from './corpus-segments.ts';
import { isFactsExtractionEnabled } from '../facts/extract.ts';
import { acquireCorpusClaim, CORPUS_CLAIM_SUFFIX } from '../sweep.ts';
import { isOwnCorpusFolder, resolveCorpusFileSource } from './corpus-source.ts';

/** The brain that read a part of `full`, or tried to; null when nothing says so, or while a run may still be reading it. */
function reader(full: string): string | null {
  const progress = readCorpusProgressFile(full);
  if (progress === null || progress?.lease) return null;
  return progress?.source?.incarnation ?? readCorpusFailure(full)?.source_incarnation ?? null;
}

export async function releaseStartedTranscripts(engine: BrainEngine, dir: string, now: number): Promise<void> {
  const cfg = loadConfig();
  const configured = cfg?.dream?.synthesize?.session_corpus_dir;
  const captured = configured && isAbsolute(configured) ? configured : join(configDir(), 'transcripts', 'corpus');
  if (resolve(captured) !== resolve(dir) || !isOwnCorpusFolder(dir, configDir())) return;
  const ceiling = corpusRetentionDays(cfg) * CORPUS_UNINGESTED_RETENTION_FACTOR * 24 * 60 * 60 * 1000;
  for (const [location, base] of [['spool', corpusSpoolDir(dir)], ['legacy', dir]] as const) {
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base).filter((entry) => entry.endsWith('.txt'))) {
      const full = join(base, name);
      const before = statSync(full, { throwIfNoEntry: false });
      if (!before || now - before.mtimeMs <= ceiling || !corpusFileStarted(full) || holdsDroppedCommandText(full, name)) continue;
      const incarnation = reader(full);
      const owner = incarnation ? await resolveCorpusFileSource(engine, dir, name, location, { readOnly: true }) : null;
      if (!owner?.ok || owner.incarnation !== incarnation || !(await acquireCorpusClaim(full + CORPUS_CLAIM_SUFFIX))) continue;
      try {
        // The person may have turned extraction on again since this sweep began.
        if (await isFactsExtractionEnabled(engine)) return;
        // A resumed session writes the file without the claim. Nothing here waits between this check and the delete.
        const after = statSync(full, { throwIfNoEntry: false });
        if (after?.ino === before.ino && after.size === before.size && after.mtimeMs === before.mtimeMs && reader(full) === incarnation) rmSync(full, { force: true });
      } finally {
        rmSync(full + CORPUS_CLAIM_SUFFIX, { force: true });
      }
    }
  }
}
