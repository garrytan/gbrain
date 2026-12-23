/**
 * dropped-command-read.ts — #13131: read, once and only when the owner asks, the slash-command text that scrubber
 * rules version 1 cut out of session files it then recorded as extracted. Which turns those are is
 * `droppedCommandTurns` (corpus-segments.ts); retention keeps their files until every one of them is in
 * `.progress` `command_args_read`, written here after its last window succeeded or when the owner releases it.
 *
 * A file is never reopened: only the dropped turns are sent, through the same claim, capture gate, source
 * resolution, writer preflight and pipeline as the corpus sweep, so no sweep ever pays for them by itself.
 */

import { rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import type { CapabilityReport } from '../capability.ts';
import { MAX_TURN_TEXT_CHARS } from '../facts/extract.ts';
import { acquireCorpusClaim, CORPUS_CLAIM_SUFFIX, corpusTurnAt, corpusWriterPreflight } from '../sweep.ts';
import { CORPUS_SPOOL_SUBDIR, corpusFileCompletion, corpusFileFinished, corpusSpoolDir, droppedCommandTurns, listDroppedCommandFiles } from './corpus-segments.ts';
import {
  acquireCorpusLease, adoptFinishedCorpusFile, corpusFactTime, corpusFileStat, markCommandArgsRead, planCorpusWindows, readCorpusProgress, releaseCorpusLease, type CorpusWindow,
} from './corpus-windows.ts';
import type { CorpusTurn } from './corpus-turns.ts';
import { speakerOf } from './session-speaker.ts';

export interface DroppedCommandFile {
  /** Path under the corpus directory. */
  file: string;
  name: string;
  full: string;
  location: 'spool' | 'legacy';
  turns: number;
  model_calls: number;
}

export interface DroppedCommandPlan {
  files: DroppedCommandFile[];
  /** Files that could not be checked: kept, and not read or released here. */
  unchecked: string[];
  turns: number;
  model_calls: number;
  model: string;
  /** Upper estimate of one extraction call per window with the output cap fully used; null when the model has no known price. */
  estimated_max_usd: number | null;
}

export interface DroppedCommandOutcome {
  turns: number;
  model_calls: number;
  facts_inserted: number;
  facts_duplicate: number;
  /** Files with turns left, and why; they stay kept. */
  left: Array<{ file: string; reason: string }>;
}

/** The windows of only the dropped turns, with their tags removed whatever the scrubber mode is. */
function windowsOf(turns: CorpusTurn[]): CorpusWindow[] {
  return planCorpusWindows(turns, { turn: 0, offset: 0 }, MAX_TURN_TEXT_CHARS, new Set(), { scrubberMode: 'on' });
}

/** What reading the dropped text would take. No model call, no write. */
export async function planDroppedCommands(engine: BrainEngine, corpusDir: string): Promise<DroppedCommandPlan> {
  const files: DroppedCommandFile[] = [];
  const unchecked: string[] = [];
  const texts: string[] = [];
  for (const [base, location] of [[corpusSpoolDir(corpusDir), 'spool'], [corpusDir, 'legacy']] as const) {
    const label = (name: string) => location === 'spool' ? join(CORPUS_SPOOL_SUBDIR, name) : name;
    const found = listDroppedCommandFiles(base);
    unchecked.push(...found.unchecked.map(label));
    for (const { name, full, turns } of found.files) {
      const windows = windowsOf(turns).filter((w) => w.text);
      texts.push(...windows.map((w) => w.text));
      files.push({ file: label(name), name, full, location, turns: turns.length, model_calls: windows.length });
    }
  }
  const { buildExtractorSystem, getFactsExtractionMaxTokens, getFactsExtractionModel } = await import('../facts/extract.ts');
  const { canonicalLookup } = await import('../model-pricing.ts');
  const { estimateTokens } = await import('../chunkers/token-estimate.ts');
  const model = await getFactsExtractionModel(engine);
  const price = canonicalLookup(model);
  const input = texts.reduce((n, t) => n + estimateTokens(t), 0) + texts.length * estimateTokens(buildExtractorSystem(true));
  const output = texts.length * await getFactsExtractionMaxTokens(engine);
  return {
    files, unchecked, model, model_calls: texts.length,
    turns: files.reduce((n, f) => n + f.turns, 0),
    estimated_max_usd: price ? (input * price.input + output * price.output) / 1_000_000 : null,
  };
}

/** Why nothing can be read right now, or null. */
export async function droppedCommandsRefusal(engine: BrainEngine, capabilities?: CapabilityReport): Promise<'keyless' | 'extraction_disabled' | null> {
  const { extractionAvailableForEngine } = await import('../facts/extraction-availability.ts');
  if (!(await extractionAvailableForEngine(engine, capabilities))) return 'keyless';
  const { isFactsExtractionEnabled } = await import('../facts/extract.ts');
  return await isFactsExtractionEnabled(engine) ? null : 'extraction_disabled';
}

interface HeldFile {
  /** The dropped turns as they stand now. */
  turns: () => CorpusTurn[];
  mark: (hashes: string[]) => Promise<boolean>;
}

/** Run `work` on `f` under the sweep's claim and progress lease; a string is why the file is left. */
async function underClaim(f: DroppedCommandFile, work: (file: HeldFile) => Promise<string | null>): Promise<string | null> {
  const claim = f.full + CORPUS_CLAIM_SUFFIX;
  if (!(await acquireCorpusClaim(claim))) return 'corpus_in_progress';
  try {
    // Marks live in `.progress`; a file finished before that existed gets one that records its current turns as done.
    // Only the finished snapshot: turns a resumed session added since the plan still wait for the sweep.
    if (!(await readCorpusProgress(f.full))) {
      const seen = corpusFileStat(await stat(f.full));
      if (!corpusFileFinished(corpusFileCompletion(f.full, f.name)) || !(await adoptFinishedCorpusFile(f.full, seen))) return 'corpus_changed';
    }
    const lease = await acquireCorpusLease(f.full);
    if (!lease) return 'corpus_in_progress';
    try {
      return await work({ turns: () => droppedCommandTurns(f.full, f.name), mark: (hashes) => markCommandArgsRead(f.full, lease, hashes) });
    } finally {
      await releaseCorpusLease(f.full, lease).catch(() => {});
    }
  } finally {
    await rm(claim, { force: true }).catch(() => {});
  }
}

const failureReason = (e: unknown): string => {
  const { code, reason, name } = (e ?? {}) as { code?: unknown; reason?: unknown; name?: unknown };
  return [code, reason, name].find((v): v is string => typeof v === 'string') ?? 'error';
};

/** Paid: extract the dropped turns of `files`. A turn counts as read only after its last window succeeded. */
export async function readDroppedCommands(engine: BrainEngine, corpusDir: string, files: DroppedCommandFile[], log: (line: string) => void): Promise<DroppedCommandOutcome> {
  const { runFactsPipeline } = await import('../facts/backstop.ts');
  const { storedFactRefusals } = await import('../persistence/facts-maintenance.ts');
  const { applyCaptureGate, captureLaneForFile, resolveCaptureGate } = await import('./capture-consent.ts');
  const { resolveCorpusFileSource } = await import('./corpus-source.ts');
  const gate = await resolveCaptureGate(engine);
  const writerRefused = await corpusWriterPreflight(engine, log);
  const out: DroppedCommandOutcome = { turns: 0, model_calls: 0, facts_inserted: 0, facts_duplicate: 0, left: [] };
  let stopped: string | null = null;

  for (const f of files) {
    const reason = stopped ?? await underClaim(f, async (held) => {
      // Writeback off or unknown reads nothing and retires nothing here: letting the text go is the owner's call.
      const decision = gate[captureLaneForFile(f.name)];
      if (decision.action !== 'extract') return decision.reason;
      const applied = await applyCaptureGate(f.full, decision);
      if (applied.action !== 'extract') return applied.reason;
      const source = await resolveCorpusFileSource(engine, corpusDir, f.name, f.location);
      if (!source.ok) return source.reason;
      const bound = (await readCorpusProgress(f.full))?.source;
      if (bound && (bound.id !== source.sourceId || bound.incarnation !== source.incarnation)) return 'corpus_source_changed';
      if (await writerRefused(source.sourceId)) return 'writer_coordinator_required';

      const turns = held.turns();
      const turnAt = corpusTurnAt(f.name, corpusFactTime((await stat(f.full)).mtimeMs), log);
      // A window the model declined, or whose facts a page refused, leaves its turns unread; the other windows of the file still run.
      let declined: string | null = null;
      const unread = new Set<string>();
      let next = 0;
      for (const win of windowsOf(turns)) {
        const end = win.endOffset === null ? win.endTurn + 1 : win.endTurn;
        if (win.text) {
          out.model_calls++;
          const r = await runFactsPipeline(win.text, {
            engine, sourceId: source.sourceId, sessionId: `sweep:corpus:${f.name}`, source: 'sweep:corpus',
            ...speakerOf(f.full), mode: 'inline', remote: false, turnAt, reAdmitFileRefusals: true,
          }).catch((e: unknown): Partial<Awaited<ReturnType<typeof runFactsPipeline>>> => {
            const stored = storedFactRefusals(e);
            if (!stored) throw e;
            return stored;
          });
          // The facts of a page deleted since have nowhere to go, so they hold nothing (as in the sweep, #13277).
          const refused = r.fence_refused || r.refused?.some(({ slug }) => !r.refused_gone?.includes(slug));
          for (const p of r.refused_fences ?? []) log(`[sweep] ${f.file}: repair ${p.slug}: ${p.where}`);
          const unsaved = r.skipped_reason ?? (refused ? 'facts_refused' : null);
          if (unsaved) {
            if (unsaved === 'chat_unavailable') return (stopped = unsaved);
            declined = unsaved;
            for (const t of turns.slice(next, win.endTurn + 1)) unread.add(t.sha256);
          }
          out.facts_inserted += r.inserted ?? 0;
          out.facts_duplicate += r.duplicate ?? 0;
        }
        const read = turns.slice(next, end).map((t) => t.sha256).filter((h) => !unread.has(h));
        if (read.length && !(await held.mark(read))) return 'corpus_in_progress';
        out.turns += read.length;
        next = end;
      }
      return declined;
    }).catch((e: unknown) => {
      const why = failureReason(e);
      if (why === 'ambient_capture_off') stopped = why;
      log(`[sweep] ${f.file}: ${why}: ${e instanceof Error ? e.message : String(e)}`);
      return why;
    });
    if (reason) out.left.push({ file: f.file, reason });
  }
  return out;
}

/** The owner's word that the dropped text can go: marks it, deletes nothing. The files then age out like any other. */
export async function releaseDroppedCommands(files: DroppedCommandFile[]): Promise<Pick<DroppedCommandOutcome, 'turns' | 'left'>> {
  const out: Pick<DroppedCommandOutcome, 'turns' | 'left'> = { turns: 0, left: [] };
  for (const f of files) {
    const reason = await underClaim(f, async (held) => {
      const turns = held.turns();
      if (turns.length && !(await held.mark(turns.map((t) => t.sha256)))) return 'corpus_in_progress';
      out.turns += turns.length;
      return null;
    }).catch(failureReason);
    if (reason) out.left.push({ file: f.file, reason });
  }
  return out;
}
