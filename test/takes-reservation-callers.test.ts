/**
 * W9F item 4: `parseTakesFence` returns reservation rows in `reservedRowNums`,
 * never in `takes`, and every re-render goes through `renderTakesFence` with
 * them. This census names every caller and why it is right about
 * reservations; a new caller fails until someone reviews it here.
 */
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = join(import.meta.dir, '..');
const REVIEWED: Record<string, string> = {
  'src/core/belief/backfill.ts': 'reads historical takes only and skips reservation rows (TAKE_RESERVATION_SOURCE); it renders nothing',
  'src/core/belief/purge.ts': 'collects historical take claims to redact; a reservation carries no claim, and it renders nothing',
  'src/core/brain-copy/bring-back.ts': 'gives takes that others don\'t get numbers past the file\'s rows and reservations, and renders with those reservations; otherwise it only compares the takes of two brains',
  'src/core/closed-text.ts': 'finds the rows of a table that not every reader gets; a reservation is no take, so its line counts as closed, and it renders nothing',
  'src/core/connectors/fence-carry.ts': 'compares the takes of two pages before one hands its records over; a reservation carries no claim to hand over, and it renders nothing',
  'src/core/cycle/concept-publication.ts': 'compares rows of fence blocks it copies verbatim, reservations included',
  'src/core/cycle/extract-takes.ts': 'projects takes only; a reserved number has no take, so rebuild prunes its stale index row',
  'src/core/cycle/grade-takes.ts': 'looks up live fence rows by number; a reserved number is not a gradeable take',
  'src/core/engine-sql/page-move.ts': 'gives takes that move onto a page free numbers past the fence\'s rows and reservations, and never pairs a take with a reservation; it renders nothing',
  'src/core/extract-takes-from-pages.ts': 'dedupes held claims against live takes only',
  'src/core/facts/purge-overlay.ts': 're-renders through renderTakesFence with the fence\'s reservations plus the purged rows\' numbers, so a purged number is never reused (like takes remove)',
  'src/core/facts/purge.ts': 'lists the takes a fact purge would remove; a reservation is not in `.takes` and carries no claim, so it is never listed, and it renders nothing',
  'src/core/facts/purge-verify.ts': 'reads the live takes of a page file, and of its last commit, to tell whether one is a purged fact; a reservation carries no claim, and it renders nothing',
  'src/core/fence-repair/content.ts': 'reads warnings only (clean or not)',
  'src/core/fence-repair/import-step.ts': 'hidden rows feed allocation, which nextFreeRowNum already bases on every raw fence row',
  'src/core/fence-repair/page-checks.ts': 'a reserved number used twice in one fence is a parser collision warning',
  'src/core/fence-repair/refusal.ts': 'same warning and collision checks as page-checks',
  'src/core/generations/fence-lost.ts': 'reads the reserved numbers of the recorded fence and of the page, so a removed take is never listed as lost; it renders nothing',
  'src/core/generations/fence-restore.ts': 'names the active claims a restore brings back or ends; a reservation carries no claim, and recorded fences are copied verbatim, reservations included',
  'src/core/google/own-text.ts': 'asks only whether a page has a take, which keeps the page of a deleted item; a reservation is no take, and nothing is re-rendered',
  'src/core/page-body/segment-takes.ts': 'parses a segmented body\'s fence for extract-takes and the canonical projection, which project takes only; it never re-renders, so a reservation stays a reservation',
  'src/core/persistence/canonical-projections.ts': 'projects takes only, so a reservation projects no row and its old row is deleted',
  'src/core/persistence/kept-import-file.ts': 'compares a fence with its own renderTakesFence output, reservations passed, to decide whether a file may be updated; what it writes is the imported page\'s text, never this rendering',
  'src/core/persistence/revert-rows.ts': 'adds an older version\'s takes to the page\'s table: a number the page reserves is never brought back or given out again, and renderTakesFence gets the page\'s reservations',
  'src/core/persistence/takes-prepare.ts': 'allocates with nextFreeRowNum, re-renders through upsertTakeRow/supersedeRow/replaceFence, and remove adds the reservation',
  'src/core/remote-body.ts': 'writes the takes everybody may read into the file of a copy on another engine, which numbers its own; Postgres is only read, so the reservations stay in the page they are in',
  'src/core/repair/accepted-takes.ts': 'reads the archived row at a removed take\'s number (reservations are never takes) and requires the live fence to reserve that number; it re-renders with renderTakesFence keeping every other reservation',
  'src/core/repair/agent-session-facts.ts': 'marks previewed take rows inactive and re-renders through replaceFence, which keeps the reservations of the body it replaces',
  'src/core/repair/lost-fence-rows.ts': 'reads a lost take\'s cell from page history (reservations are never takes), numbers it past the live fence\'s rows and reservations and every stored take, and re-renders through replaceFence, which keeps the reservations',
  'src/core/repair/connector-fences.ts': 'moves fence blocks verbatim, reservations included',
  'src/core/repair/take-supersession.ts': 're-renders through replaceFence, which keeps the reservations of the body it replaces',
  'src/core/shared-skills/migration-projection.ts': 'compares stored takes with fence takes; neither holds a reservation',
  'src/core/trust/held-removals.ts': 'looks up the live fence row at a held take\'s number; a reserved number has no take, so the accept deletes the held row',
  'src/core/trust/hidden-inputs.ts': 'reads the claims of live rows to compare them with text a model got or wrote; a reservation carries no claim, and no fence is re-rendered',
  'src/core/takes-write.ts': 'replaceFence, upsertTakeRow and supersedeRow keep reservations; round-trip checks count takes only',
};

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith('.ts') ? [path] : [];
  });
}

test('every parseTakesFence caller is reviewed for reservation rows', () => {
  // test-reads-source-ok[structural]: a census of call sites, like canonical-writer-inventory.
  const callers = sources(join(root, 'src')).map(path => relative(root, path))
    .filter(path => path !== 'src/core/takes-fence.ts' && readFileSync(join(root, path), 'utf8').includes('parseTakesFence('))
    .sort();
  expect(callers).toEqual(Object.keys(REVIEWED).sort());
});
