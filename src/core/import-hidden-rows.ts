import type { SettledPageFacts } from './facts/page-save-facts.ts';
import type { BrainEngine } from './engine.ts';
import type { Page } from './types.ts';
import { factsFenceView, FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseAllFactsFencesFor, parseFactsFenceFor, hasRepeatedFactsFenceMarker, renderFactsTable, restoreHiddenFactRows, settleRepeatedHiddenRows, replaceOrInsertFactsFence, type FactsFenceParseResult, type ParsedFact } from './facts-fence.ts';
import { FenceRewriteRefusal, fenceRewriteWarnings, stripStrikethrough } from './fence-shared.ts';
import { loadFenceChunkOverlay } from './eligibility/fence-overlay.ts';
import { bodyUnread, fenceBody, pageBodyOverCeilingError } from './page-body/page-shape.ts';
import { segmentedFactsFenceView } from './page-body/segment-facts.ts';
import { extractRawRows, primaryFence, rowNumOf, type RawFence } from './fence-repair/raw-rows.ts';
import { fenceMessage } from './fence-repair/reasons.ts';
import { fenceOperationError, scanCanonicalFences, targetFenceRefusal } from './fence-repair/refusal.ts';
import { cellValid } from './fence-repair/schema.ts';
import type { FenceSection } from './fence-repair/types.ts';
import { locateOutsideCode, protectedRegions } from './fence-scan.ts';
import { opError, type OperationError } from './ops/contract.ts';
import { PROTECTED_PAIRS, renderFactsRegion } from './remote-body.ts';
import { isInt4RowRef } from './facts/supersede-resolve.ts';
import { appendFactCells } from './facts/fence-in-place.ts';

const factsDefect = (body: string, section: FenceSection, slug: string) =>
  scanCanonicalFences(section === 'body' ? { slug, compiled_truth: body } : { slug, compiled_truth: '', timeline: body }).defects.find(defect => defect.fence === 'facts');

/**
 * The rows of a stored facts fence that does not parse, once its only damage (a confidence of one wrong word, missing
 * last cells) is mended. Null when it then still does not parse: a claim split by a stray `|` never reads as a shorter one.
 */
function mendedFacts(stored: string, table: RawFence, slug: string): ParsedFact[] | null {
  let text = stored;
  for (const row of [...table.rows].reverse()) {
    const missing = table.columns.length - row.cells.length;
    if (missing > 0) text = `${text.slice(0, row.end)}${row.closed ? '' : ' |'}${' |'.repeat(missing)}${text.slice(row.end)}`;
    const confidence = row.byColumn.get('confidence');
    if (confidence && /^\S+$/.test(confidence.text) && !cellValid('facts', 'confidence', confidence.text)) {
      text = `${text.slice(0, confidence.start)}1.0${text.slice(confidence.end)}`;
    }
  }
  const { facts, warnings } = parseFactsFenceFor(text, { slug });
  return warnings.length ? null : facts;
}

/**
 * Whether `sent` still holds what remote reads left out of a stored section whose facts fence does not parse: that text
 * unchanged, or a table that parses with every row (a confidence or an empty cell may change) and every other line of the stored one (its repair).
 */
function keepsUnreadableFacts(stored: string, section: FenceSection, slug: string, sent: string, incoming: FactsFenceParseResult): boolean {
  const { regions, truncatedAt } = protectedRegions(stored, PROTECTED_PAIRS);
  const hidden = regions.filter(region => region.pair === 0).map(region => stored.slice(region.start, region.end));
  if (truncatedAt !== -1) hidden.push(stored.slice(truncatedAt).trimEnd());
  if (hidden.every(text => sent.includes(text))) return true;
  const table = primaryFence(extractRawRows(stored, section), 'facts');
  if (truncatedAt !== -1 || !table?.end || incoming.warnings.length > 0) return false;
  const rowLines = new Set([table.header, ...table.separators, ...table.rows].map(row => row?.line));
  const sentLines = new Set(sent.split('\n').map(line => line.trim()));
  if (!stored.slice(table.regionStart, table.regionEnd).split('\n')
    .every((line, i) => rowLines.has(table.begin.line + i) || !line.trim() || sentLines.has(line.trim()))) return false;
  const byRow = new Map(incoming.facts.map(fact => [fact.rowNum, new Map<string, unknown>(Object.entries(fact))]));
  return mendedFacts(stored, table, slug)?.every(fact => Object.entries(fact)
    .every(([field, value]) => field === 'confidence' || value === undefined || byRow.get(fact.rowNum)?.get(field) === value)) ?? false;
}

/** The refusal of a save that would delete a stored facts fence gbrain cannot read. Only the server's log names its rows and line. */
function unreadableFactsRefusal(stored: string, section: FenceSection, slug: string, sourceId: string): OperationError {
  const defect = factsDefect(stored, section, slug);
  console.warn(`[gbrain] Refused a save of ${slug} (source ${sourceId}): it leaves out the page's Facts table, which gbrain cannot read. Nothing was changed. `
    + `${defect ? `${fenceMessage(defect)} ` : ''}Preview the repair with: gbrain repair fences --source ${sourceId} --slug ${slug}`);
  return opError('invalid_params', `gbrain cannot read the Facts table stored on ${slug}, so reads leave the whole table out and saving this content would delete it. Nothing was written. `
    + 'Ask the owner to repair the table on the brain host, where the server log and `gbrain repair fences` name the row and line. Then read the page again and save it.',
    'Ask the owner to repair the Facts table on the brain host, then read the page again and save it with a new request_id.',
    { docs: 'docs/guides/write-refusals.md#unreadable_facts_table' });
}

/**
 * #13277: a stored facts table that also holds text a person typed. A remote read renders its world rows and leaves the
 * text out, so a writer that sends back exactly that table changed nothing in it: `incoming` with the stored table put
 * back byte for byte, or null when the writer's table differs in any way from the one it read.
 */
function keepStoredTableAsRead(incoming: string, stored: string, held?: ReadonlySet<number>): string | null {
  const block = (body: string) => {
    const { beginIdx, endIdx } = locateOutsideCode(body, FACTS_FENCE_BEGIN, FACTS_FENCE_END);
    return beginIdx === -1 || endIdx < beginIdx ? null : { start: beginIdx, end: endIdx + FACTS_FENCE_END.length, text: body.slice(beginIdx, endIdx + FACTS_FENCE_END.length) };
  };
  const [sent, kept] = [block(incoming), block(stored)];
  if (!sent || !kept || hasRepeatedFactsFenceMarker(incoming)) return null;
  return sent.text.replace(/\r\n/g, '\n') === renderFactsRegion(kept.text, true, held) ? incoming.slice(0, sent.start) + kept.text + incoming.slice(sent.end) : null;
}

/** Reads leave a person's own line out of the table, so a writer that sends a table with one put it there and can move it. */
function sentTextRefusal(error: OperationError, slug: string): OperationError {
  const where = error.message.slice(0, error.message.indexOf('. ') + 2);
  error.message = `${where}Page ${slug} was not saved: the Facts table you sent contains a line that is not a fact. Move that line outside the table, below its end marker, and save the page again.`;
  return error;
}

/** The same words whether or not the table also holds rows this writer cannot read. */
function typedTextRefusal(error: OperationError, slug: string): OperationError {
  const where = error.message.slice(0, error.message.indexOf('. ') + 2);
  error.message = `${where}Page ${slug} was not saved: its Facts table contains a line gbrain cannot read as a fact (text typed inside the table), and this write changes that table. `
    + 'To save the rest of the page, send the table back exactly as you read it. To change the table, ask the user to move that line outside it first.';
  return error;
}

/**
 * #2044 / #4548: row-level, visibility-aware fence merge for one page
 * column on the remote write-back boundary. Restores non-'world' fence
 * rows that are missing from the incoming body (a remote get_page/fetch
 * stripped them before the caller ever saw them, so their absence is not
 * an intentional delete). World-visible rows are never restored — the
 * caller saw those in full, so an edit/deletion is honored as written.
 * See restoreHiddenFactRows() in facts-fence.ts for the merge rules
 * (stable rowNums, collision renumbering, idempotence, warnings gate).
 *
 * Returns the (possibly merged) body. Emits console.warn for a
 * caller-authored row renumbered off a hidden rowNum. A fence that does not
 * parse cannot be merged: the write is refused when it would drop a stored
 * fence gbrain cannot read, or a hidden row beside an incoming one.
 */
function mergeHiddenFactRowsIntoBody(
  slug: string,
  sourceId: string,
  section: 'body' | 'timeline',
  incomingBody: string,
  sentBody: string,
  existingBody: string | null | undefined,
  repeated: boolean,
  held?: ReadonlySet<number>,
  kept?: { count: number; renumbered: number },
  rowCounter?: { max: number },
  legacyPage = false,
  extraReferenced?: ReadonlySet<number>,
  ownerRemoteWriter = false,
  existingDeleted = false,
  settled?: SettledPageFacts | null,
): string {
  if (!existingBody) return incomingBody;
  const incomingFacts = parseFactsFenceFor(incomingBody, { slug });
  const existingFacts = parseAllFactsFencesFor(existingBody, { slug });
  if (settled?.gone.size) existingFacts.facts = existingFacts.facts.filter(f => !settled.gone.has(f.rowNum));
  const location = { fence: 'facts' as const, section, rows: [], columns: [], line: null };
  if (repeated) {
    if (fenceRewriteWarnings(existingFacts).length) throw targetFenceRefusal({ ...location, reason: 'repeated_marker' }, slug, sourceId);
    if (fenceRewriteWarnings(incomingFacts).length || hasRepeatedFactsFenceMarker(incomingBody)) {
      throw fenceOperationError({ ...location, reason: fenceRewriteWarnings(incomingFacts).length ? 'unparseable' : 'repeated_marker' }, slug, sourceId);
    }
    const distinct = settleRepeatedHiddenRows(incomingFacts.facts, existingFacts.facts, { held, minNextRowNum: rowCounter?.max, edits: true, extraReferenced });
    if ('refused' in distinct || (distinct.moved > 0 && !isInt4RowRef(distinct.max))) {
      throw targetFenceRefusal({ ...location, reason: 'row_collision' }, slug, sourceId);
    }
    existingFacts.facts = distinct.facts;
    if (rowCounter) rowCounter.max = distinct.max;
  } else if (legacyPage) {
    if (fenceRewriteWarnings(existingFacts).length) throw targetFenceRefusal({ ...location, reason: 'unparseable' }, slug, sourceId);
    if ((incomingFacts.rewriteWarnings?.length ?? 0) > 0
      || (incomingFacts.warnings.length > 0 && existingFacts.facts.some(f => f.visibility !== 'world' || held?.has(f.rowNum)))) {
      throw fenceOperationError({ ...location, reason: 'unparseable' }, slug, sourceId);
    }
    for (const f of existingFacts.facts) {
      if (f.visibility !== 'world' && incomingFacts.facts.some(c => c.rowNum === f.rowNum && c.claim === f.claim && c.visibility === 'world')) {
        throw targetFenceRefusal({ ...location, reason: 'row_collision' }, slug, sourceId);
      }
    }
  } else if (existingFacts.warnings.length === 0 && incomingFacts.warnings.length === 0) {
    const incomingLossy = (incomingFacts.rewriteWarnings?.length ?? 0) > 0;
    const existingLossy = (existingFacts.rewriteWarnings?.length ?? 0) > 0;
    if (!ownerRemoteWriter) {
      if (incomingLossy && (!existingLossy || existingDeleted)) throw sentTextRefusal(fenceOperationError({ ...location, reason: 'unparseable' }, slug, sourceId), slug);
      if (existingLossy && !existingDeleted) {
        const kept = incomingLossy ? null : keepStoredTableAsRead(incomingBody, existingBody, held);
        if (kept === null) throw typedTextRefusal(targetFenceRefusal({ ...location, reason: 'target_fence_malformed' }, slug, sourceId), slug);
        return kept;
      }
    } else if (incomingLossy) {
      const incomingByRowNum = new Map(incomingFacts.facts.map((f) => [f.rowNum, f]));
      const needsRestore = existingFacts.facts.some((h) => {
        if (h.visibility === 'world' && !held?.has(h.rowNum)) return false;
        const inc = incomingByRowNum.get(h.rowNum);
        return !inc || inc.claim !== h.claim || h.visibility === 'world';
      });
      if (needsRestore) throw fenceOperationError({ ...location, reason: 'unparseable' }, slug, sourceId);
      return incomingBody;
    }
  }
  const existingForRestore = (ownerRemoteWriter || existingDeleted) && existingFacts.warnings.length === 0
    && (existingFacts.rewriteWarnings?.length ?? 0) > 0 && (incomingFacts.rewriteWarnings?.length ?? 0) === 0
    ? { facts: existingFacts.facts, warnings: existingFacts.warnings }
    : existingFacts;
  const merge = restoreHiddenFactRows(incomingFacts, existingForRestore, held, rowCounter?.max ?? 0, settled?.apart);
  if (merge && merge.renumbered.some(r => !isInt4RowRef(r.to))) {
    throw targetFenceRefusal({ ...location, reason: 'row_collision' }, slug, sourceId);
  }
  if (merge && rowCounter) {
    for (const r of merge.merged) if (r.rowNum > rowCounter.max) rowCounter.max = r.rowNum;
  }
  if (merge) {
    if (kept) {
      const active = merge.restored.filter(f => f.visibility !== 'world' && f.active);
      kept.count += active.length;
      kept.renumbered += merge.renumbered.filter(r => active.some(f => f.rowNum === r.from)).length;
    }
    if (merge.renumbered.length > 0) {
      console.warn(
        `[gbrain] #2044 merge on ${slug}: ${merge.renumbered.length} incoming fact row(s) reused ` +
        `row number(s) belonging to privacy-hidden row(s) and were renumbered ` +
        `(${merge.renumbered.map((r) => `#${r.from}->#${r.to}`).join(', ')}); ` +
        `the hidden row(s) keep their original numbers.`,
      );
    }
    // Shared #4756 placement rule (the column is already split at the
    // sentinel here, so this is dedup, not a behaviour change for the importer).
    return replaceOrInsertFactsFence(incomingBody, renderFactsTable(merge.merged));
  }
  if (existingFacts.warnings.length > 0) {
    if (!keepsUnreadableFacts(existingBody, section, slug, sentBody, incomingFacts)) throw unreadableFactsRefusal(existingBody, section, slug, sourceId);
  } else if (incomingFacts.warnings.length > 0 && ((!ownerRemoteWriter && !existingDeleted && (existingFacts.rewriteWarnings?.length ?? 0) > 0)
    || existingFacts.facts.some(f => (f.visibility !== 'world' || held?.has(f.rowNum)) && !incomingFacts.facts.some(c => c.rowNum === f.rowNum && c.claim === f.claim)))) {
    throw fenceOperationError(factsDefect(incomingBody, section, slug) ?? { ...location, reason: 'unparseable' }, slug, sourceId);
  }
  return incomingBody;
}

/**
 * Whether a stored page has facts its remote writer may not see (a row that is not `world`, any row with `restoreHeld`) or a
 * facts fence that cannot be read: a write too large to merge as strings would delete them.
 */
export async function holdsHiddenFactRows(engine: BrainEngine, page: Page, restoreHeld?: boolean): Promise<boolean> {
  const view = bodyUnread(page) ? await segmentedFactsFenceView(engine, page) : factsFenceView(page);
  return [view.body, view.timeline].some(fence => fenceRewriteWarnings(fence).length > 0 || fence.facts.some(fact => restoreHeld || fact.visibility !== 'world'))
    || Object.values(view.repeated).some(Boolean);
}

/**
 * The remote write-back merge of both page columns against the stored page (mergeHiddenFactRowsIntoBody), in place. With
 * `restoreHeld` (GST-2891: the writer's fact reads were world-only) the world rows held from it are restored too.
 * A page over the size read back as strings is refused when it holds a row this would restore.
 * `sent` is the content before the import normalized its fences, so a stored fence sent back unchanged is recognized.
 * `settled` names the rows not to restore and those to keep apart from the writer's (facts/page-save-facts.ts).
 * Returns the private rows kept as stored (left out or reworded) and the reworded rows renumbered beside them (GST-3064).
 */
export async function mergeHiddenFactRows(engine: BrainEngine, slug: string, parsed: { compiled_truth: string; timeline: string }, existing: Page,
  restoreHeld?: boolean, ownerRemoteWriter = false, sent: { compiled_truth: string; timeline: string } = { ...parsed }, settled?: SettledPageFacts | null): Promise<{ count: number; renumbered: number }> {
  const kept = { count: 0, renumbered: 0 };
  if (bodyUnread(existing)) {
    if (await holdsHiddenFactRows(engine, existing, restoreHeld)) throw pageBodyOverCeilingError(existing, 'save');
    return kept;
  }
  const existingDeleted = existing.deleted_at != null;
  const stored = fenceBody(existing);
  const held = restoreHeld ? (await loadFenceChunkOverlay(engine, { sourceId: existing.source_id, slug, ...stored }, { hideHeld: true }))?.held : undefined;
  const columns = ['compiled_truth', 'timeline'] as const;
  const repeatedCols = columns.map(column => hasRepeatedFactsFenceMarker(stored[column]));
  const legacy = repeatedCols.some(Boolean);
  const rowCounter = legacy ? { max: 0 } : undefined;
  const pageReferenced = legacy ? new Set<number>() : undefined;
  if (rowCounter) {
    for (const column of columns) {
      for (const f of parseAllFactsFencesFor(stored[column], { slug }).facts) {
        rowCounter.max = Math.max(rowCounter.max, f.rowNum);
        if (f.supersededBy != null) pageReferenced!.add(f.supersededBy);
      }
      for (const f of parseFactsFenceFor(parsed[column], { slug }).facts) {
        rowCounter.max = Math.max(rowCounter.max, f.rowNum);
        if (f.supersededBy != null) pageReferenced!.add(f.supersededBy);
      }
    }
  }
  for (let i = 0; i < columns.length; i++) {
    const column = columns[i]!;
    parsed[column] = mergeHiddenFactRowsIntoBody(slug, existing.source_id, column === 'timeline' ? 'timeline' : 'body',
      parsed[column], sent[column], stored[column], repeatedCols[i]!, held, kept, rowCounter, legacy, pageReferenced, ownerRemoteWriter, existingDeleted, settled);
  }
  if (legacy) {
    const seenRowNums = new Set<number>();
    for (const column of columns) {
      for (const fact of parseFactsFenceFor(parsed[column], { slug }).facts) {
        if (seenRowNums.has(fact.rowNum)) {
          throw targetFenceRefusal({ fence: 'facts', section: column === 'timeline' ? 'timeline' : 'body', reason: 'row_collision', rows: [], columns: [], line: null }, slug, existing.source_id);
        }
        seenRowNums.add(fact.rowNum);
      }
    }
  }
  return kept;
}

/**
 * Puts back the facts a restore withheld that a file leaves out or changes: they stay on their page until the owner decides.
 * Every row of the file stays as it is, and a withheld row goes in as it was written. One whose number the file gives to
 * another row, in either section, gets the next free one. A table that cannot take a row refuses the file.
 */
export async function keepWithheldRows(engine: BrainEngine, slug: string, parsed: { compiled_truth: string; timeline: string }, existing: Page | null): Promise<void> {
  if (!existing) return;
  const { readWithheldStatements } = await import('./belief/closed-sources.ts'), stored = fenceBody(existing), columns = ['compiled_truth', 'timeline'] as const;
  const withheld = new Set((await readWithheldStatements(engine, existing.source_id, Object.values(stored))).map(claim => claim.trim()));
  if (!withheld.size) return;
  const { preserveWithdrawnFenceRows } = await import('./facts/withdrawal.ts');
  const section = (column: typeof columns[number]) => column === 'timeline' ? 'timeline' as const : 'body' as const;
  /** The rows of a section as they are written: their number, claim and what each says but its number. A table written again keeps two digits of a confidence. */
  const rows = (text: string, column: typeof columns[number]) => extractRawRows(text, section(column)).fences.filter(f => f.kind === 'facts').flatMap(fence => fence.rows.map(row => {
    const cells = new Map([...row.byColumn].map(([name, cell]) => [name, cell.text])), claim = stripStrikethrough(cells.get('claim') ?? ''), said = new Map(cells);
    said.delete('#');
    if (Number(said.get('confidence'))) said.set('confidence', Number(said.get('confidence')).toFixed(2));
    const says = JSON.stringify([[...said].filter(([, value]) => value).sort(), row.extra.map(cell => cell.text)]);
    return { number: rowNumOf(fence, row), cells, claim, says, whole: row.extra.every(cell => !cell.text) };
  }));
  const file = columns.flatMap(column => rows(parsed[column], column)), used = new Set(file.map(row => row.number)), moved = new Map<number, number | null>();
  /** Where the row a stored number stands for is now: null when the file no longer has it or it can't be told. */
  const move = (from: number | null, to: number | null) => { if (from !== null) moved.set(from, moved.has(from) && moved.get(from) !== to ? null : to); };
  const missing: Array<ReturnType<typeof rows>[number] & { column: typeof columns[number] }> = [];
  const before = columns.map(column => rows(stored[column], column)), says = new Set(before.flat().map(row => row.says));
  // What the file's rows say once this import has crossed out the withdrawn ones, as the stored rows are.
  const after = await Promise.all(columns.map(async column => rows(await preserveWithdrawnFenceRows(engine, existing.source_id, parsed[column], slug), column)));
  const all = [...file, ...after.flat()];
  /** The number a stored row has in the file: the one row that says the same, or the row that kept its number and claim. */
  const inFile = (row: typeof file[number]): number | null => {
    const same = new Set(all.filter(other => other.says === row.says).map(other => other.number));
    if (same.has(row.number)) return row.number;
    if (same.size) return same.size === 1 && before.flat().filter(other => other.says === row.says).length === 1 ? [...same][0]! : null;
    const kept = all.filter(other => other.number === row.number);
    return kept.length && kept.every(other => other.claim.text.trim() === row.claim.text.trim() && !says.has(other.says)) ? row.number : null;
  };
  for (const [i, column] of columns.entries()) {
    const here = [...after[i]!];
    for (const row of before[i]!) {
      if (!row.claim.struck || !withheld.has(row.claim.text.trim())) {
        move(row.number, inFile(row));
        continue;
      }
      const at = here.findIndex(same => same.says === row.says);
      if (at === -1) missing.push({ ...row, column });
      else move(row.number, here.splice(at, 1)[0]!.number);
    }
  }
  let last = Math.max(0, ...[...file, ...missing].map(row => row.number ?? 0));
  for (const row of missing) {
    const number = row.number === null || used.has(row.number) ? ++last : row.number;
    used.add(number);
    move(row.number, number);
    row.cells.set('#', String(number));
  }
  for (const column of columns) {
    const add = missing.filter(row => row.column === column);
    if (!add.length) continue;
    // What a withheld row says of another one follows that one to its new number. A number that is another row's now becomes 0, which names none.
    for (const { cells } of add) cells.set('context', (cells.get('context') ?? '').replace(/(superseded by #)(\d+)/i, (whole, words: string, number: string) => {
      const to = moved.get(Number(number)) ?? null;
      return to !== null ? `${words}${to}` : used.has(Number(number)) ? `${words}0` : whole;
    }));
    try {
      if (!add.every(row => row.whole)) throw new FenceRewriteRefusal('facts', []);
      parsed[column] = appendFactCells(parsed[column], add.map(row => row.cells), { slug });
    } catch (error) {
      if (!(error instanceof FenceRewriteRefusal)) throw error;
      throw fenceOperationError(factsDefect(parsed[column], section(column), slug) ?? { fence: 'facts', section: section(column), reason: 'unparseable', rows: [], columns: [], line: null }, slug, existing.source_id);
    }
  }
}
