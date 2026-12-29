import { createHash } from 'node:crypto';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseFactsFenceFor, renderFactsTable } from './facts-fence.ts';
import { parseTakesFence, renderTakesFence, TAKES_FENCE_BEGIN, TAKES_FENCE_END } from './takes-fence.ts';
import { sanitizeText } from './batch-rows.ts';
import { stripMaterializedMarkers } from './timeline-marker.ts';
import { protectedRegions, type FencePair } from './fence-scan.ts';
import { parseRowCells } from './fence-shared.ts';
import { normalizeLoweredClaim } from './facts/withdrawal-schema.ts';

// Index 0 is the facts pair: its world rows are re-rendered, never dropped.
export const PROTECTED_PAIRS: readonly FencePair[] = [
  { begin: FACTS_FENCE_BEGIN, end: FACTS_FENCE_END },
  { begin: TAKES_FENCE_BEGIN, end: TAKES_FENCE_END },
];

/**
 * Strict protected-body boundary shared by remote reads and chunk creation.
 * GST-3058: `owner` is the brain owner's own read: every region as stored, except takes regions when the owner's
 * credential names a holders list (`keepTakes` false), which are dropped as for any remote reader so a page it reads
 * still round-trips through put_page (preserveProtectedTakes re-appends the stored fence).
 * #5567 materialized-timeline marker lines are dropped unless the caller
 * round-trips the body (`keepMaterializedMarkers`).
 * `openTakes` keeps, of a takes region, the rows with these numbers that the world holds: for a file that everybody
 * who reads the page gets.
 */
export function sanitizeRemoteBody(body: string, opts: { includeWithdrawn?: boolean; keepMaterializedMarkers?: boolean; omitRows?: ReadonlySet<number>; openTakes?: ReadonlySet<number>; owner?: { keepTakes: boolean } } = {}): string {
  if (typeof body !== 'string') return '';
  // Parse the same free-text bytes storage accepts. Removing NUL after fence
  // detection could turn an unrecognized marker into a protected stored fence.
  body = sanitizeText(body);
  if (!opts.keepMaterializedMarkers) body = stripMaterializedMarkers(body);
  // Never hides less than the lexical marker scan; see protectedRegions.
  const { regions, truncatedAt } = protectedRegions(body, PROTECTED_PAIRS);
  const output: string[] = [];
  let cursor = 0;
  for (const region of regions) {
    output.push(body.slice(cursor, region.start));
    cursor = region.end;
    const text = body.slice(region.start, region.end);
    if (opts.owner) { if (region.pair === 0 || opts.owner.keepTakes) output.push(text); }
    else if (region.pair === 0) output.push(renderFactsRegion(text, opts.includeWithdrawn, opts.omitRows));
    else if (opts.openTakes?.size) output.push(renderOpenTakes(text, opts.openTakes));
  }
  output.push(truncatedAt === -1 ? body.slice(cursor) : body.slice(cursor, truncatedAt));
  return output.join('');
}

/**
 * GST-3058: whether a world-only remote read of `body` (sanitizeRemoteBody as get_page applies it to a non-owner)
 * would strip anything `body` holds: a takes fence, a facts row that is not world, or one of `omitRows` (rows held
 * from world-only readers). The room marker reads every whole body get_page returns through it (access/room.ts), so a
 * read that carries more than the room would read is never marked readable for the room.
 */
export function remoteReadStrips(body: string, omitRows?: ReadonlySet<number>): boolean {
  const opts = { includeWithdrawn: true, keepMaterializedMarkers: true };
  return sanitizeRemoteBody(body, { ...opts, omitRows }) !== sanitizeRemoteBody(body, { ...opts, owner: { keepTakes: true } });
}

/** What sanitizeRemoteBody puts in place of one protected facts region: its world rows rendered (less `omitRows`), or nothing. */
export function renderFactsRegion(region: string, includeWithdrawn = false, omitRows?: ReadonlySet<number>): string {
  try {
    const parsed = parseFactsFenceFor(region, { reader: true });
    if (parsed.warnings.length === 0) return renderFactsTable(parsed.facts.filter(row => row.visibility === 'world' && (includeWithdrawn || !row.forgotten) && !omitRows?.has(row.rowNum)));
  } catch {
    // A protected block that cannot be parsed is omitted, never echoed.
  }
  return '';
}

/**
 * `body` with everything sanitizeRemoteBody leaves out blanked, each character but a newline: what derived links and
 * mentions read, so offsets stay those of the stored text. A table that can't be read is blanked whole.
 */
export function blankHiddenText(body: string): string {
  const { regions, truncatedAt } = protectedRegions(body, PROTECTED_PAIRS);
  if (!regions.length && truncatedAt === -1) return body;
  const blank = (text: string) => text.replace(/[^\r\n]/g, ' ');
  const output: string[] = [];
  let cursor = 0;
  for (const { start, end, pair } of regions) {
    const region = body.slice(start, end);
    output.push(body.slice(cursor, start), pair === 0 ? blankHiddenRows(region, blank) : blank(region));
    cursor = end;
  }
  output.push(truncatedAt === -1 ? body.slice(cursor) : body.slice(cursor, truncatedAt) + blank(body.slice(truncatedAt)));
  return output.join('');
}

function blankHiddenRows(region: string, blank: (text: string) => string): string {
  let open = new Set<number>();
  try {
    const { facts, warnings } = parseFactsFenceFor(region, { reader: true });
    const hidden = new Set(facts.filter(row => row.visibility !== 'world' || row.forgotten).map(row => row.rowNum));
    if (!warnings.length) open = new Set(facts.map(row => row.rowNum).filter(n => !hidden.has(n)));
  } catch {
    // A table that cannot be parsed is blanked, never echoed.
  }
  return region.split('\n').map(line => {
    const number = parseRowCells(line)?.[0] ?? '';
    return /^\d+$/.test(number) && open.has(Number(number)) ? line : blank(line);
  }).join('\n');
}

/** Whether a remote read of `body` leaves out more than single rows: a table it can't read, or all that comes after a marker nothing closes. */
export function remoteReadCuts(body: string): boolean {
  const text = sanitizeText(body);
  const { regions, truncatedAt } = protectedRegions(text, PROTECTED_PAIRS);
  if (truncatedAt !== -1) return true;
  return regions.some(({ start, end, pair }) => {
    const region = text.slice(start, end);
    try {
      return (pair === 0 ? parseFactsFenceFor(region, { reader: true }) : parseTakesFence(region)).warnings.length > 0;
    } catch { return true; }
  });
}

function renderOpenTakes(region: string, open: ReadonlySet<number>): string {
  const { takes, warnings } = parseTakesFence(region);
  const shown = warnings.length ? [] : takes.filter(t => t.holder === 'world' && open.has(t.rowNum));
  return shown.length ? renderTakesFence(shown) : '';
}

/**
 * #10922: world-visible body as it read before active facts-fence withdrawals hid `forgotten` rows, or null when no
 * world row on the page was withdrawn (less `omitRows`). Used to prove a quote was actually removed by a withdrawal
 * rather than by a prose edit coinciding with an unrelated source-wide withdrawal.
 */
export function bodyBeforeWithdrawals(body: string, omitRows?: ReadonlySet<number>): string | null {
  if (typeof body !== 'string') return null;
  const clean = stripMaterializedMarkers(sanitizeText(body));
  const { regions, truncatedAt } = protectedRegions(clean, PROTECTED_PAIRS);
  const output: string[] = [];
  let cursor = 0;
  let hasWithdrawnWorld = false;
  for (const region of regions) {
    output.push(clean.slice(cursor, region.start));
    cursor = region.end;
    if (region.pair !== 0) continue;
    try {
      const parsed = parseFactsFenceFor(clean.slice(region.start, region.end), { reader: true });
      if (parsed.warnings.length !== 0) continue;
      const world = parsed.facts.filter(row => row.visibility === 'world' && !omitRows?.has(row.rowNum));
      if (world.some(row => row.forgotten)) hasWithdrawnWorld = true;
      output.push(renderFactsTable(world.map(row => (row.forgotten ? { ...row, active: true, forgotten: false } : row))));
    } catch {
      // Unparseable facts fence contributes nothing.
    }
  }
  if (!hasWithdrawnWorld) return null;
  output.push(truncatedAt === -1 ? clean.slice(cursor) : clean.slice(cursor, truncatedAt));
  return output.join('');
}

/**
 * #10922: world facts-fence rows in `body` whose claim fingerprint matches one of `hashes` (the exact normalized and
 * raw hashes `overlayWithdrawalBody` checks). Used when a withdrawn or purged row was already removed from the current
 * page body before an empty rescan and must be verified against a prior `page_versions` snapshot.
 */
/** The withdrawal/purge fingerprint forms of `claim` (current normalized, v1 lowered, raw). */
export function claimWithdrawalHashes(claim: string): string[] {
  if (!claim) return [];
  const lowered = claim.trim().toLowerCase().replace(/\s+/g, ' ');
  return [
    createHash('sha256').update(normalizeLoweredClaim(lowered)).digest('hex'),
    createHash('sha256').update(lowered).digest('hex'),
    createHash('sha256').update(claim).digest('hex'),
  ];
}

export function claimMatchesWithdrawalHashes(claim: string, hashes: ReadonlySet<string>): boolean {
  if (!claim || !hashes.size) return false;
  return claimWithdrawalHashes(claim).some(hash => hashes.has(hash));
}

export function withdrawnClaimsMatchingHashes(body: string, hashes: ReadonlySet<string>): Array<{ text: string; matchedHashes: string[] }> {
  if (typeof body !== 'string' || !hashes.size || !body.includes(FACTS_FENCE_BEGIN)) return [];
  const clean = stripMaterializedMarkers(sanitizeText(body));
  const { regions } = protectedRegions(clean, PROTECTED_PAIRS);
  const matched: Array<{ text: string; matchedHashes: string[] }> = [];
  for (const region of regions) {
    if (region.pair !== 0) continue;
    try {
      const parsed = parseFactsFenceFor(clean.slice(region.start, region.end), { reader: true });
      if (parsed.warnings.length !== 0) continue;
      for (const row of parsed.facts) {
        if (row.visibility !== 'world') continue;
        const matchedHashes = claimWithdrawalHashes(row.claim).filter(hash => hashes.has(hash));
        if (!matchedHashes.length) continue;
        matched.push(
          { text: row.claim, matchedHashes },
          { text: renderFactsTable([{ ...row, active: true, forgotten: false }]), matchedHashes },
        );
      }
    } catch {
      // Unparseable facts fence contributes nothing.
    }
  }
  return matched;
}
