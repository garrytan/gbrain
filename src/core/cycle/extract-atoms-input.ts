/**
 * #6503: the extract_atoms input cap and what a cut item becomes.
 *
 * The model reads at most `cycle.extract_atoms.max_input_chars` characters of
 * an item (`cycle.extract_atoms.max_source_chars` is the older spelling of the
 * same knob). Before this module the cut was silent and the item was then
 * stamped complete on its full content hash, so the tail was never read and a
 * re-extraction could retire the atoms an earlier, larger-cap extraction had
 * produced from it. A cut item now gets a *partial disposition*: its head is
 * extracted once and the atoms are published, but no completion stamp is
 * written and no absent atom is retired. The disposition is recorded under
 * (content hash, cap) in `extract_atoms_page_state` /
 * `extract_atoms_transcript_state` (`partial_input_chars`) or, on a managed
 * brain, in the item's `managed-atoms` checkpoint (`partial`), so discovery
 * skips the item (it is not re-spent) until the cap rises or the content
 * changes. `releasePartialDispositions` runs before discovery with the current
 * cap and clears the records a raised cap supersedes.
 */
import type { BrainEngine } from '../engine.ts';
import type { SqlEngine } from '../persistence/model.ts';
import { extractableCorpusText } from '../context/ambient-recall-strip.ts';
import { AtomPageStateError, type AtomPageInput } from './extract-atoms-page-state.ts';
import { EXTRACTION_PIPELINE_VERSION, planExtraction, type ExtractionPlan, type StoredWatermark } from '../extraction-watermark.ts';
import { PROTECTED_PAIRS, renderFactsRegion, sanitizeRemoteBody } from '../remote-body.ts';
import { sanitizeText } from '../batch-rows.ts';
import { stripMaterializedMarkers } from '../timeline-marker.ts';
import { protectedRegions } from '../fence-scan.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { ATOMS_TRANSCRIPT_READ_OP } from '../op-checkpoint.ts';
import { createHash } from 'node:crypto';

export const DEFAULT_EXTRACT_MAX_INPUT_CHARS = 50_000;
export const EXTRACT_MAX_INPUT_CHARS_KEY = 'cycle.extract_atoms.max_input_chars';

/**
 * The input cap: `max_source_chars` (floor 500) is read first so the newer
 * `max_input_chars` (floor 1000: below that the extractor sees a fragment too
 * small to yield atoms and every item burns budget for nothing) wins when both
 * are set. Fail-soft to the default on any config-read failure.
 */
export async function resolveExtractAtomsInputCap(engine: BrainEngine): Promise<number> {
  let cap = DEFAULT_EXTRACT_MAX_INPUT_CHARS;
  try {
    const legacy = Number(await engine.getConfig('cycle.extract_atoms.max_source_chars'));
    if (Number.isFinite(legacy) && legacy >= 500) cap = Math.floor(legacy);
    const configured = Number(await engine.getConfig(EXTRACT_MAX_INPUT_CHARS_KEY));
    if (Number.isFinite(configured) && configured >= 1_000) cap = Math.floor(configured);
  } catch { /* keep the default */ }
  return cap;
}

export type ExtractAtomsItem =
  | { kind: 'transcript'; filePath: string; content: string; contentHash: string; transcriptKey?: string }
  | ({ kind: 'page' } & AtomPageInput);

export interface ExtractAtomsInput {
  /** Exactly the text the model receives; quote provenance verifies against it. */
  promptContent: string;
  /** The model does not read the whole item (a head, an appended tail or its newest window): partial disposition. */
  truncated: boolean;
  /** Characters of the text the cap applied to (post paste-strip for a transcript). */
  inputChars: number;
  /** The watermark plan (extraction-watermark.ts), stored once the item's extraction succeeded. */
  plan?: ExtractionPlan;
  /** A page's whole model input under this extractor version, stored with a complete scan (GST-4020: an edit that leaves it unchanged reuses the atoms). */
  inputSha256?: string;
  /** Pre-#10886 digests (both stripped and unstripped under the v1 prefix), matched read-only against existing checkpoints on upgrade. */
  legacyInputSha256s?: string[];
}

const EMPTY_FENCE_HEADING_LINE_RE = [
  /^ {0,3}##[ \t]+facts[ \t]*$/i,
  /^ {0,3}##[ \t]+takes[ \t]*$/i,
] as const;
const SECTION_END_HEADING_RE = /^ {0,3}#{1,2}(?:[ \t]|$)/;

function trimTrailingNewlines(s: string): string {
  let end = s.length;
  while (end > 0) {
    const ch = s.charCodeAt(end - 1);
    if (ch === 10 || ch === 13) end--;
    else break;
  }
  return end === s.length ? s : s.slice(0, end);
}

function replaceLeadingNewlines(s: string, replacement: string): string {
  let start = 0;
  while (start < s.length) {
    const ch = s.charCodeAt(start);
    if (ch === 10 || ch === 13) start++;
    else break;
  }
  return start === 0 ? s : replacement + s.slice(start);
}

/** Whether a gap text introduces visible content before the next level-1/2 ATX heading (or defers to what follows). */
function gapHasVisibleInSection(gap: string, visibleAfter: boolean): boolean {
  let i = 0;
  while (i < gap.length) {
    const ch = gap.charCodeAt(i);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) i++;
    else break;
  }
  if (i === gap.length) return visibleAfter;
  const lineStart = gap.lastIndexOf('\n', i) + 1;
  const nextNl = gap.indexOf('\n', i);
  let lineEnd = nextNl === -1 ? gap.length : nextNl;
  if (lineEnd > lineStart && gap.charCodeAt(lineEnd - 1) === 13) lineEnd--;
  return !SECTION_END_HEADING_RE.test(gap.slice(lineStart, lineEnd));
}

interface DigestChunk {
  text: string;
  hasNonWs: boolean;
  prevNonWsIdx: number;
  endNewline: boolean;
  candidate: { pair: 0 | 1; offset: number } | null;
}

/**
 * Normalize a page body for atom-input digesting as a world reader sees it, while dropping
 * any `## Facts` / `## Takes` heading whose fence rendered empty AND whose remaining Markdown
 * section contains no visible prose or rows (e.g. when accepting the first take appends
 * `## Takes\n\n<takes fence>`). Uses a chunk array with cached per-chunk metadata and linear
 * newline trimming so every pathological input shape stays strictly O(n).
 */
function sanitizeAtomPageBody(raw: string, omitRows?: ReadonlySet<number>): string {
  if (typeof raw !== 'string') return '';
  const body = stripMaterializedMarkers(sanitizeText(raw));
  const { regions, truncatedAt } = protectedRegions(body, PROTECTED_PAIRS);
  const gaps: string[] = [];
  const repls: string[] = [];
  let cursor = 0;
  for (const region of regions) {
    gaps.push(body.slice(cursor, region.start));
    cursor = region.end;
    const text = body.slice(region.start, region.end);
    repls.push(region.pair === 0 ? renderFactsRegion(text, false, omitRows) : '');
  }
  gaps.push(truncatedAt === -1 ? body.slice(cursor) : body.slice(cursor, truncatedAt));

  const sectionEmptyAfter = new Array<boolean>(regions.length);
  let visible = false;
  for (let k = regions.length - 1; k >= 0; k--) {
    visible = gapHasVisibleInSection(gaps[k + 1]!, visible);
    sectionEmptyAfter[k] = !visible;
    if (repls[k]!.trim().length > 0) visible = true;
  }

  const chunks: DigestChunk[] = [];
  let lastNonWsIdx = -1;
  let trailingNewline = false;

  const analyzeChunk = (text: string, prevIdx: number, prevNewline: boolean): DigestChunk => {
    let end = text.length;
    let sawNewline = false;
    while (end > 0) {
      const ch = text.charCodeAt(end - 1);
      if (ch === 10 || ch === 13) { sawNewline = true; end--; }
      else if (ch === 32 || ch === 9) end--;
      else break;
    }
    if (end === 0) {
      return { text, hasNonWs: false, prevNonWsIdx: prevIdx, endNewline: prevNewline || sawNewline, candidate: null };
    }
    let candidate: { pair: 0 | 1; offset: number } | null = null;
    const nl = text.lastIndexOf('\n', end - 1);
    if (nl >= 0 || prevIdx === -1 || prevNewline) {
      const offset = nl + 1;
      const line = text.slice(offset, end);
      if (EMPTY_FENCE_HEADING_LINE_RE[0].test(line)) candidate = { pair: 0, offset };
      else if (EMPTY_FENCE_HEADING_LINE_RE[1].test(line)) candidate = { pair: 1, offset };
    }
    return { text, hasNonWs: true, prevNonWsIdx: prevIdx, endNewline: sawNewline, candidate };
  };

  const pushChunk = (text: string) => {
    if (!text.length) return;
    const entry = analyzeChunk(text, lastNonWsIdx, trailingNewline);
    chunks.push(entry);
    if (entry.hasNonWs) lastNonWsIdx = chunks.length - 1;
    trailingNewline = entry.endNewline;
  };

  const syncTailState = () => {
    if (!chunks.length) {
      lastNonWsIdx = -1;
      trailingNewline = false;
      return;
    }
    const top = chunks[chunks.length - 1]!;
    lastNonWsIdx = top.hasNonWs ? chunks.length - 1 : top.prevNonWsIdx;
    trailingNewline = top.endNewline;
  };

  let strippedHeading = false;
  for (let k = 0; k < regions.length; k++) {
    let before = gaps[k]!;
    if (strippedHeading) {
      before = replaceLeadingNewlines(before, chunks.length > 0 ? '\n\n' : '');
      strippedHeading = false;
    }
    pushChunk(before);
    const replacement = repls[k]!;
    if (replacement === '') {
      if (sectionEmptyAfter[k] && lastNonWsIdx >= 0 && trailingNewline) {
        const cand = chunks[lastNonWsIdx]!.candidate;
        if (cand && cand.pair === regions[k]!.pair) {
          chunks.length = lastNonWsIdx + 1;
          const popped = chunks.pop()!;
          const prefix = trimTrailingNewlines(popped.text.slice(0, cand.offset));
          if (prefix.length === 0) {
            while (chunks.length > 0) {
              const top = chunks[chunks.length - 1]!;
              const trimmed = trimTrailingNewlines(top.text);
              if (trimmed.length === 0) {
                chunks.pop();
                continue;
              }
              if (trimmed.length !== top.text.length) {
                const baseIdx = top.prevNonWsIdx;
                const baseNl = baseIdx >= 0 ? chunks[baseIdx]!.endNewline : false;
                chunks[chunks.length - 1] = analyzeChunk(trimmed, baseIdx, baseNl);
              }
              break;
            }
            syncTailState();
          } else {
            syncTailState();
            pushChunk(prefix);
          }
          strippedHeading = true;
          continue;
        }
      }
    } else {
      pushChunk(replacement);
    }
  }
  let tail = gaps[regions.length]!;
  if (strippedHeading) {
    tail = tail.trim() === '' ? '' : replaceLeadingNewlines(tail, chunks.length > 0 ? '\n\n' : '');
  }
  if (tail.length > 0) pushChunk(tail);
  return trimTrailingNewlines(chunks.map(c => c.text).join(''));
}

/**
 * Bind the cut once. Pastes are stripped from a transcript first (#5812), the
 * cap is applied UTF-8-safely (#4529/#4540: a bare slice can split a
 * surrogate pair), and `truncated` is measured on the text the cap applied to.
 * Large pages A7: a page whose stored watermark still matches its body reads
 * the text appended since (`watermark`); a tail read is partial input too, so
 * the #6503 disposition holds (no completion stamp, nothing retired).
 * A page is read as a world reader sees it (`sanitizeRemoteBody` over its
 * canonical body: the takes fence, facts rows other than world, withdrawn rows
 * and `omitRows`, the world rows held from world readers (GST-2891), removed),
 * so neither the prompt, the atoms nor a verified quote can carry a row a
 * remote read of the page hides; the cap and the watermark stay bound to that
 * exact text while `inputSha256` normalizes empty `## Facts` / `## Takes`
 * sections (`sanitizeAtomPageBody`) so adding or editing hidden fences reuses
 * unchanged atoms without invalidating stored watermarks.
 * `shorten` fits a page over the cap to it: a mail thread clips each long
 * message, so the replies around one are still read (#13077).
 */
export function extractAtomsInput(item: ExtractAtomsItem, maxInputChars: number, watermark: StoredWatermark | null = null,
  omitRows?: ReadonlySet<number>, shorten?: (text: string) => string): ExtractAtomsInput {
  if (item.kind === 'page') {
    const rawSanitized = sanitizeRemoteBody(item.content, { omitRows });
    const plan = planExtraction(rawSanitized, watermark, { cap: maxInputChars, pipeline: 'extract_atoms', emptyTail: 'head', shorten });
    const digestBody = sanitizeAtomPageBody(item.content, omitRows);
    const inputSha256 = atomInputDigest(digestBody);
    const legacySet = new Set([legacyAtomInputDigest(digestBody), legacyAtomInputDigest(`${digestBody}\n`), legacyAtomInputDigest(rawSanitized)]);
    const legacyInputSha256s = [...legacySet];
    return { promptContent: plan.text, truncated: plan.mode !== 'full', inputChars: rawSanitized.length, plan, inputSha256, legacyInputSha256s };
  }
  const text = extractableCorpusText(item.filePath, item.content);
  const plan = planExtraction(text, watermark, { cap: maxInputChars, pipeline: 'extract_atoms', emptyTail: 'head' });
  // A session goes on where this read ended, so what it did not get to is read with the next text.
  if (plan.mode === 'head' && plan.truncated?.reason !== 'no_new_text') plan.next = { bytes: Buffer.byteLength(plan.text), sha256: createHash('sha256').update(plan.text).digest('hex') };
  return { promptContent: plan.text, truncated: plan.mode !== 'full', inputChars: text.length, plan };
}

type TranscriptItem = Extract<ExtractAtomsItem, { kind: 'transcript' }>;
const transcriptReadKey = (sourceId: string, item: TranscriptItem) => createHash('sha256').update(JSON.stringify([sourceId, item.transcriptKey ?? item.filePath])).digest('hex');

/** How far the last extraction read a saved session, which grows at its end like a page. A failed read starts at the head. */
export async function readTranscriptWatermark(engine: BrainEngine, sourceId: string, item: TranscriptItem): Promise<StoredWatermark | null> {
  try {
    const [row] = await engine.executeRaw<{ version: number; bytes: number; sha256: string }>(`SELECT (c.completed_keys->0->>'version')::int AS version,
        (c.completed_keys->0->>'bytes')::float8 AS bytes, c.completed_keys->0->>'sha256' AS sha256
      FROM op_checkpoints c JOIN sources s ON s.id=$3 AND s.incarnation::text=c.completed_keys->0->>'incarnation' WHERE c.op=$1 AND c.fingerprint=$2`,
    [ATOMS_TRANSCRIPT_READ_OP, transcriptReadKey(sourceId, item), sourceId]);
    return row ? { pipelineVersion: Number(row.version), bytes: Number(row.bytes), sha256: row.sha256 } : null;
  } catch (err) {
    rethrowCapabilityRefusal(err);
    console.error(`[extract_atoms] could not read how far a saved session was read (reading its head): ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** Fail-soft: without the record the next extraction reads the head again. */
export async function commitTranscriptPlan(engine: BrainEngine, sourceId: string, item: TranscriptItem, plan: ExtractionPlan): Promise<void> {
  try {
    await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint, completed_keys, updated_at)
      SELECT $1, $2, jsonb_build_array($4::text::jsonb || jsonb_build_object('incarnation', s.incarnation::text)), now() FROM sources s WHERE s.id=$3
      ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys, updated_at=now()`,
    [ATOMS_TRANSCRIPT_READ_OP, transcriptReadKey(sourceId, item), sourceId, JSON.stringify({ version: EXTRACTION_PIPELINE_VERSION.extract_atoms, ...plan.next })]);
  } catch (err) {
    rethrowCapabilityRefusal(err);
    console.error(`[extract_atoms] could not record how far a saved session was read: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The digest of a page's model input, domain-separated from pre-#10886 unstripped digests. */
export function atomInputDigest(body: string): string {
  return createHash('sha256').update(`extract_atoms:${EXTRACTION_PIPELINE_VERSION.extract_atoms}:v2\0${body}`).digest('hex');
}

/** Pre-#10886 digest (over raw sanitizeRemoteBody), matched read-only against existing checkpoints on upgrade. */
export function legacyAtomInputDigest(body: string): string {
  return createHash('sha256').update(`extract_atoms:${EXTRACTION_PIPELINE_VERSION.extract_atoms}\0${body}`).digest('hex');
}

/** The one stderr line per cut item; names the knob that raises the cap. Null for a complete appended-tail read. */
export function inputTruncatedLine(originLabel: string, input: ExtractAtomsInput, maxInputChars: number): string | null {
  const cut = input.plan?.truncated;
  if (input.plan && !cut) return null;
  const session = !input.inputSha256;
  if (cut?.kind === 'tail_window') {
    return `[extract_atoms] ${originLabel}: ${cut.total_chars} chars ${session ? 'were not read yet' : 'were appended since the last extraction'}; the model read ${cut.processed_chars < maxInputChars * 0.9 - 1 ? `${cut.processed_chars} of them, with long messages cut` : `the newest ${cut.processed_chars}`}. `
      + `Atoms are kept, the item is not marked complete${session ? '. To read more at once' : ", and doctor's extraction_input_truncated lists it"}: gbrain config set ${EXTRACT_MAX_INPUT_CHARS_KEY} <n>`;
  }
  // Below the cap only when long messages were clipped and the thread then fit.
  const clipped = input.promptContent.length < maxInputChars - 1;
  const read = clipped ? input.promptContent.length : maxInputChars;
  return `[extract_atoms] ${originLabel}: input truncated to ${read} of ${input.inputChars} chars; the model did not read ${clipped ? 'the rest of its long messages' : 'the tail'}. ` +
    `Atoms from ${clipped ? 'the text it read' : 'the head'} are kept, the item is not marked complete and is skipped until ${session ? 'the session goes on or ' : ''}the cap rises: gbrain config set ${EXTRACT_MAX_INPUT_CHARS_KEY} <n>`;
}

/**
 * Clear the partial dispositions a raised cap supersedes, so the items they
 * covered are offered again by this run's discovery. Rows recorded at or
 * above the current cap stay (the model would read the same text again).
 * Fail-soft: a failed release leaves the items skipped, never re-spent.
 */
export async function releasePartialDispositions(engine: BrainEngine, sourceId: string, maxInputChars: number): Promise<void> {
  try {
    await engine.executeRaw(
      `UPDATE extract_atoms_page_state scan SET partial_input_chars=NULL, updated_at=now()
         FROM sources s WHERE s.id=$1 AND scan.source_incarnation=s.incarnation AND scan.partial_input_chars < $2`,
      [sourceId, maxInputChars]);
    await engine.executeRaw(
      `UPDATE extract_atoms_transcript_state SET partial_input_chars=NULL, updated_at=now()
        WHERE source_id=$1 AND partial_input_chars < $2`,
      [sourceId, maxInputChars]);
    await engine.executeRaw(
      `DELETE FROM op_checkpoints WHERE op='managed-atoms' AND completed_keys->0->>'sourceId'=$1
         AND (completed_keys->0->>'partial')::integer < $2`,
      [sourceId, maxInputChars]);
  } catch (err) {
    console.error(`[extract_atoms] partial-disposition release failed (cut items stay skipped): ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Stamp the transcript-side tombstone (v146). The file-backed mirror of the
 * page scan state: transcripts have no frontmatter, and their discovery is
 * gated only by `atomsExistingForHashes` and this table, so a transcript that
 * yields no atom row has nothing else to mark it done and would be
 * re-attempted every cycle. The row is (source_id, file_path, content_hash)-
 * keyed, so an edited transcript is a different row and re-eligibilizes.
 * Fail-soft: the transcript stays rediscoverable.
 */
export async function stampTranscriptTombstone(engine: BrainEngine, sourceId: string, filePath: string, contentHash: string): Promise<void> {
  try {
    await engine.executeRaw(
      `INSERT INTO extract_atoms_transcript_state (source_id, file_path, content_hash, fail_count, tombstoned, updated_at)
       VALUES ($1, $2, $3, 0, TRUE, now())
       ON CONFLICT (source_id, file_path, content_hash) DO UPDATE SET tombstoned = TRUE, updated_at = now()`,
      [sourceId, filePath, contentHash.slice(0, 16)]);
  } catch { /* fail-soft: transcript stays rediscoverable */ }
}

/**
 * Record an unmanaged item's partial disposition under its current content
 * and the cap it was read under. The page row is pinned to the page identity
 * discovery read (the same predicate `writeAtomPageState` uses), so a page
 * that changed under the run records nothing and stays retryable.
 */
export async function recordPartialDisposition(engine: SqlEngine, sourceId: string, item: ExtractAtomsItem, maxInputChars: number): Promise<void> {
  if (item.kind === 'transcript') {
    await engine.executeRaw(
      `INSERT INTO extract_atoms_transcript_state (source_id, file_path, content_hash, fail_count, tombstoned, partial_input_chars, updated_at)
       VALUES ($1, $2, $3, 0, FALSE, $4, now())
       ON CONFLICT (source_id, file_path, content_hash) DO UPDATE SET partial_input_chars=EXCLUDED.partial_input_chars, updated_at=now()`,
      [sourceId, item.filePath, item.contentHash.slice(0, 16), maxInputChars]);
    return;
  }
  if (!item.identity) throw new AtomPageStateError('unpinned');
  const rows = await engine.executeRaw(
    `INSERT INTO extract_atoms_page_state (source_incarnation, page_id, content_hash, fail_count, tombstoned, partial_input_chars)
      SELECT s.incarnation, p.id, p.content_hash, 0, false, $7::integer
      FROM pages p JOIN sources s ON s.id=p.source_id
      WHERE p.id=$1 AND s.incarnation=$2::uuid AND p.source_id=$3 AND p.slug=$4
        AND p.content_hash=$5 AND p.knowledge_revision=$6::uuid AND p.deleted_at IS NULL
      FOR SHARE OF p, s
      ON CONFLICT (source_incarnation, page_id, content_hash) DO UPDATE
        SET partial_input_chars=EXCLUDED.partial_input_chars, updated_at=now()
      RETURNING page_id`,
    [item.identity.pageId, item.identity.sourceIncarnation, sourceId, item.slug, item.contentHash, item.identity.revision, maxInputChars])
    .catch((error: unknown) => {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      throw new AtomPageStateError(code === '42P01' ? 'schema' : code === '42501' ? 'denied' : 'storage');
    });
  if (!rows.length) throw new AtomPageStateError('changed');
}
