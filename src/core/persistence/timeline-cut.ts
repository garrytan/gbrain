/**
 * A file read in by a sync or an import that lost most of its Timeline: an agent that read only the start of a long file
 * and wrote that back, or an overwritten copy. The file still counts, because Git is the system of record; the page's
 * version from before stays in its history. This tells the owner which page, how many entries went, and the command that
 * brings that version back: the sync says it once, and `gbrain doctor` for 30 days while the Timeline is still that short.
 */
import { commandOnThisBrain, type Action, type Notice } from '../agent-output.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import type { BrainEngine } from '../engine.ts';
import { rowIdOfText } from '../engine-sql/text-row-id.ts';
import { sourceMirrorReadOnly } from './mirror-read-only.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

export const TIMELINE_CUT_OP = 'timeline-cut';
export const TIMELINE_CUT_DAYS = 30;
/** Tidying a page takes a handful of entries away. Ten gone, with fewer than half left, is a file that was cut short. */
export const TIMELINE_CUT_MIN = 10;

const cutSql = (before: string, now: string) => `(${before} - ${now} >= ${TIMELINE_CUT_MIN} AND ${now} * 2 < ${before})`;
const entriesSql = (page: string) => `(SELECT count(*) FROM timeline_entries t WHERE t.page_id = ${page} AND t.event_page_id IS NULL)`;
/** The version the running transaction kept of a page, or for a page that was deleted the last one from before that: reverting to a deleted version deletes the page. */
const versionBeforeSql = (page: string) => `(SELECT max(v.id) FROM page_versions v WHERE v.page_id = ${page} AND v.is_deleted IS NOT TRUE
  AND v.id <= (SELECT min(w.id) FROM page_versions w WHERE w.page_id = ${page} AND w.snapshot_at = now()))`;
const beforeSql = (row: string) => `(${row}.completed_keys->0->>'before')::int`;

/**
 * Runs in the transaction that publishes the file, after its Timeline rows are written. A second cut before the first
 * is made good keeps the older, longer version.
 */
export async function recordTimelineCut(tx: Raw, pageId: number, before: number): Promise<void> {
  await tx.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
    SELECT '${TIMELINE_CUT_OP}', $1::int::text, jsonb_build_array(jsonb_build_object('before', $2::int, 'version', v.id)), now()
    FROM (SELECT ${versionBeforeSql('$1::int')} AS id) v
    WHERE v.id IS NOT NULL AND ${cutSql('$2::int', entriesSql('$1::int'))}
    ON CONFLICT (op, fingerprint) DO UPDATE SET updated_at = now(),
      completed_keys = CASE WHEN ${cutSql(beforeSql('op_checkpoints'), beforeSql('EXCLUDED'))} THEN op_checkpoints.completed_keys #- '{0,told}' ELSE EXCLUDED.completed_keys END`, [pageId, before]);
}

export interface TimelineCut { source_id: string; slug: string; before: number; now: number; version_id: number; revision: string; /** gbrain never writes this source's files, so the command mends the page only. */ mirror: boolean; /** Stored in segments, which `revert` refuses. */ large: boolean }

const CUTS = (where: string) => `SELECT o.fingerprint, p.source_id, p.slug, ${beforeSql('o')} AS before, e.n::int AS now, v.id AS version_id, p.knowledge_revision::text AS revision,
    (v.body_storage = 'segmented' OR p.body_storage = 'segmented') AS large
  FROM op_checkpoints o JOIN pages p ON p.id = ${rowIdOfText('o.fingerprint')} JOIN page_versions v ON v.id = (o.completed_keys->0->>'version')::int AND v.page_id = p.id
  CROSS JOIN LATERAL (SELECT ${entriesSql('p.id')} AS n) e
  WHERE o.op = '${TIMELINE_CUT_OP}' AND p.deleted_at IS NULL AND ${cutSql(beforeSql('o'), 'e.n')} AND ${where}`;

async function asCuts(engine: BrainEngine, rows: readonly TimelineCut[]): Promise<TimelineCut[]> {
  const mirrors = new Map<string, boolean>();
  for (const { source_id } of rows) if (!mirrors.has(source_id)) mirrors.set(source_id, await sourceMirrorReadOnly(engine, source_id));
  return rows.map(row => ({ source_id: row.source_id, slug: row.slug, before: Number(row.before), now: Number(row.now), version_id: Number(row.version_id), revision: row.revision, mirror: mirrors.get(row.source_id)!, large: !!row.large }));
}

/** Pages whose Timeline a file cut short in the last 30 days and is still that short, those of `sourceIds` when given. */
export async function listTimelineCuts(engine: BrainEngine, sourceIds: readonly string[] | null = null): Promise<TimelineCut[]> {
  return asCuts(engine, await engine.executeRaw<TimelineCut>(`${CUTS(`o.updated_at > now() - interval '${TIMELINE_CUT_DAYS} days' AND ($1::text[] IS NULL OR p.source_id = ANY($1::text[]))`)} ORDER BY p.source_id, p.slug`, [sourceIds && [...sourceIds]]));
}

/** `gbrain revert` of a page to the version before a write, refused once the page changes again. */
export const revertArgv = (slug: string, sourceId: string, versionId: number, revision: string): string[] =>
  ['gbrain', 'revert', slug, String(versionId), '--source-id', sourceId, '--expected-revision', revision];

const command = (cut: TimelineCut) => commandOnThisBrain(...revertArgv(cut.slug, cut.source_id, cut.version_id, cut.revision).slice(1));
const SHOWN = 5;

/** The sentence both the sync and the doctor say. */
export function timelineCutText(cuts: readonly TimelineCut[]): string {
  const one = cuts.length === 1, small = cuts.filter(cut => !cut.large), large = cuts.filter(cut => cut.large), mirrors = [...new Set(small.filter(cut => cut.mirror).map(cut => cut.source_id))];
  const names = (list: readonly TimelineCut[], say: (cut: TimelineCut) => string, between: string) => list.slice(0, SHOWN).map(say).join(between);
  return `${one ? 'A file' : `${cuts.length} files`} came in without most of ${one ? 'its' : 'their'} Timeline: ${names(cuts, cut => `${cut.slug} (${cut.before - cut.now} of ${cut.before} entries gone)`, ', ')}`
    + `${cuts.length > SHOWN ? ` and ${cuts.length - SHOWN} more` : ''}. The ${one ? 'page is' : 'pages are'} now as the ${one ? 'file says' : 'files say'}, and the text from before is kept in ${one ? 'its' : 'their'} history.`
    + `${small.length ? ` If that wasn't on purpose, this brings back the whole page as it was${mirrors.length ? '' : ', in the file too'}: ${names(small, command, ' ; ')}` : ''}`
    + `${mirrors.length ? ` . GBrain never writes the files of ${mirrors.join(', ')} (a read-only mirror), so there the file stays short: restore it in the repository it comes from.` : ''}`
    + `${large.length ? `${small.length && !mirrors.length ? ' .' : ''} ${small.length ? '' : 'If that wasn\'t on purpose: '}GBrain can't yet bring back a page as large as ${names(large, cut => cut.slug, ', ')} by command: put the file from before back, from the repository's history or a backup, and sync.` : ''}`;
}

/** The command for the first page that has one; a page stored in segments has none yet. */
export function timelineCutFix(cuts: readonly TimelineCut[]): Action {
  const cut = cuts.find(item => !item.large);
  if (!cut) return { argv: ['gbrain', 'history', cuts[0]!.slug, '--source-id', cuts[0]!.source_id], consent: [], actor: 'agent', requires_exclusive: false,
    why: `Lists the versions of ${cuts[0]!.slug} with their dates, read-only, to find the file from before in the repository's history or a backup. GBrain can't yet revert a page this large.` };
  return { argv: revertArgv(cut.slug, cut.source_id, cut.version_id, cut.revision), consent: ['destructive'], actor: 'user', requires_exclusive: false,
    why: `Puts ${cut.slug} back to its text from before the file came in, with all ${cut.before} Timeline entries. Text written into the file since then goes into the page's history.` };
}

/** What a sync says once about each page of the source whose file came in without most of its Timeline. */
export async function timelineCutNotice(engine: BrainEngine, sourceId: string): Promise<Notice | null> {
  try {
    const cuts = await asCuts(engine, await engine.executeRaw<TimelineCut>(`WITH c AS MATERIALIZED (${CUTS(`o.completed_keys->0->'told' IS NULL AND p.source_id = $1`)}),
      told AS (UPDATE op_checkpoints o SET completed_keys = jsonb_set(o.completed_keys, '{0,told}', 'true') FROM c WHERE o.op = '${TIMELINE_CUT_OP}' AND o.fingerprint = c.fingerprint)
      SELECT * FROM c ORDER BY slug`, [sourceId]));
    return cuts.length ? { code: 'timeline_cut_by_file', kind: 'info', why: timelineCutText(cuts), fix: timelineCutFix(cuts) } : null;
  } catch (error) { // silent-read-ok: `gbrain doctor` names the same pages
    rethrowCapabilityRefusal(error);
    return null;
  }
}

/** The version this transaction's write keeps of the page before it, and the revision the write leaves; null where `revert` refuses, for a page stored in segments. */
export async function pageBeforeWrite(tx: Raw, page: { source_id: string; slug: string }): Promise<{ version_id: number; revision: string } | null> {
  const [row] = await tx.executeRaw<{ version_id: number; revision: string }>(`SELECT b.version_id, p.knowledge_revision::text AS revision
    FROM pages p CROSS JOIN LATERAL (SELECT ${versionBeforeSql('p.id')} AS version_id) b JOIN page_versions v ON v.id = b.version_id
    WHERE p.source_id = $1 AND p.slug = $2 AND p.body_storage IS DISTINCT FROM 'segmented' AND v.body_storage IS DISTINCT FROM 'segmented'`, [page.source_id, page.slug]);
  return row ? { version_id: Number(row.version_id), revision: row.revision } : null;
}
