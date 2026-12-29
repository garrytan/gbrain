/**
 * Lines the owner deleted in a note's file that a sync kept, because they are more trusted than a file read
 * (trust/fence-guard.ts). Each is a pending `forget` proposal with `from_file`: it stays saved, is not written back into
 * the file (facts/unfenced-facts.ts, persistence/canonical-projections.ts) and goes only when the owner confirms it.
 * A sync never decides one, whatever it reads later.
 */
import type { Notice } from '../agent-output.ts';
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import type { TrustProposalRow } from './proposals.ts';
import type { WriteTrust } from './tier.ts';

/** Whether the write in force reads a file of the source: a sync or an import. */
export function readsFile(trust: WriteTrust | null): boolean {
  const channel = trust?.origin?.channel ?? '';
  return channel === 'import' || channel === 'managed_file_import' || channel.startsWith('managed_sync_');
}

const WAITS = (tp: string) => `${tp}.status = 'pending' AND ${tp}.action = 'forget' AND ${tp}.before_state->>'from_file' = 'true'`;
/** A fact waits after a deletion, or after the owner reworded it in the file: then its new words stand there and a `supersede_fact` proposal asks about the old ones. */
const FACT_WAITS = (tp: string) => `((${WAITS(tp)}) OR (${tp}.status = 'pending' AND ${tp}.action = 'supersede_fact' AND ${tp}.before_state->>'reworded_in_file' = 'true'))`;
/** The fact row `f` waits for the owner's decision. */
export const waitingFactSql = (f: string) => `EXISTS (SELECT 1 FROM trust_proposals wait_tp WHERE wait_tp.target_table = 'facts' AND wait_tp.target_id = ${f}.id AND ${FACT_WAITS('wait_tp')})`;

/** For a waiting proposal `tp`: the slug its note has now, and what the line says. */
export const waitingLineSql = (tp: string) => ({
  slug: `CASE ${tp}.target_table WHEN 'facts' THEN (SELECT w.source_markdown_slug FROM facts w WHERE w.id = ${tp}.target_id) WHEN 'takes' THEN (SELECT p.slug FROM takes w JOIN pages p ON p.id = w.page_id WHERE w.id = ${tp}.target_id)
    WHEN 'timeline_entries' THEN (SELECT p.slug FROM timeline_entries w JOIN pages p ON p.id = w.page_id WHERE w.id = ${tp}.target_id) END`,
  text: `CASE ${tp}.target_table WHEN 'facts' THEN (SELECT w.fact FROM facts w WHERE w.id = ${tp}.target_id) WHEN 'takes' THEN (SELECT w.claim FROM takes w WHERE w.id = ${tp}.target_id)
    WHEN 'timeline_entries' THEN (SELECT w.date::text || ' ' || w.summary FROM timeline_entries w WHERE w.id = ${tp}.target_id) END`,
});

const LINE_NAMES: Record<string, string> = { facts: 'fact', takes: 'take', timeline_entries: 'timeline line' };
export const waitingLineName = (p: Pick<TrustProposalRow, 'target_table'>): string => LINE_NAMES[p.target_table] ?? 'line';
export const isWaitingLine = (p: Pick<TrustProposalRow, 'action' | 'before_state'>): boolean => p.action === 'forget' && p.before_state.from_file === true;

/** Of the timeline rows `ids`, those that wait. */
export async function waitingTimelineRows(engine: BrainEngine, ids: readonly number[]): Promise<Set<number>> {
  if (!ids.length) return new Set();
  return new Set((await engine.executeRaw<{ id: number }>(`SELECT tp.target_id AS id FROM trust_proposals tp WHERE tp.target_table = 'timeline_entries' AND tp.target_id = ANY($1::bigint[]) AND ${WAITS('tp')}`,
    [[...ids]])).map(row => Number(row.id)));
}

/** How many live facts of each note wait: `extract_facts` leaves such a note alone, since it would expire a fact the file doesn't have. */
export async function waitingFactPages(engine: BrainEngine, sourceId: string): Promise<Map<string, number>> {
  const rows = await engine.executeRaw<{ slug: string; n: number }>(`SELECT f.source_markdown_slug AS slug, count(*)::int AS n FROM trust_proposals tp JOIN facts f ON f.id = tp.target_id
    WHERE tp.source_id = $1 AND tp.target_table = 'facts' AND ${FACT_WAITS('tp')} AND f.expired_at IS NULL AND f.row_num IS NULL AND f.source_markdown_slug IS NOT NULL GROUP BY 1`, [sourceId]);
  return new Map(rows.map(row => [row.slug, Number(row.n)]));
}

/** What a waiting proposal's line says and the note it belongs to; `back`: that fact stands in a note again, and a forget goes by its claim (about its subject, or about anyone when it has none). */
export async function readWaitingLine(engine: BrainEngine, id: number): Promise<{ slug: string | null; text: string | null; back: boolean }> {
  const { slug, text } = waitingLineSql('tp');
  const [row] = await engine.executeRaw<{ slug: string | null; text: string | null; back: boolean }>(`SELECT ${slug} AS slug, ${text} AS text,
      EXISTS (SELECT 1 FROM facts w JOIN facts b ON b.source_id = w.source_id AND b.id <> w.id AND b.expired_at IS NULL AND b.row_num IS NOT NULL
          AND (b.source_markdown_slug = w.source_markdown_slug OR b.entity_slug = w.entity_slug OR w.entity_slug IS NULL) AND gbrain_fact_fingerprint(b.fact) = gbrain_fact_fingerprint(w.fact)
        WHERE tp.target_table = 'facts' AND w.id = tp.target_id) AS back
    FROM trust_proposals tp WHERE tp.id = $1`, [id]);
  return row ?? { slug: null, text: null, back: false };
}

/** What a sync that kept lines since `since` says: how many, of which notes, and the one command per note. */
export async function deletedLinesNotice(engine: BrainEngine, sourceId: string, since: string): Promise<Notice | null> {
  try {
    const rows = await engine.executeRaw<{ slug: string; n: number }>(`SELECT ${waitingLineSql('tp').slug} AS slug, count(*)::int AS n FROM trust_proposals tp
      WHERE tp.source_id = $1 AND ${WAITS('tp')} AND tp.created_at >= $2::timestamptz GROUP BY 1 ORDER BY 1`, [sourceId, since]);
    const notes = rows.filter(row => row.slug);
    if (!notes.length) return null;
    const total = notes.reduce((sum, row) => sum + Number(row.n), 0), one = total === 1;
    return { code: 'file_lines_kept', kind: 'info',
      why: `${total} line${one ? '' : 's'} you no longer have in ${notes.slice(0, 5).map(row => `${row.slug} (${row.n})`).join(', ')}${notes.length > 5 ? ` and ${notes.length - 5} more notes` : ''} ${one ? 'is' : 'are'} still saved: a sync doesn't delete what is more trusted than the file. `
        + `${one ? 'It waits' : 'They wait'} for you and ${one ? "isn't" : "aren't"} written back into the file. To delete all of one note after one confirmation, run: gbrain trust review --accept-all --from ${sourceId} --waiting ${notes[0]!.slug}`,
      fix: { argv: ['gbrain', 'trust', 'review', '--from', sourceId, '--waiting', notes[0]!.slug], consent: [], actor: 'user', requires_exclusive: false,
        why: 'Lists the lines of that note, each with the command that deletes it and the one that keeps it; read-only.' } };
  } catch (error) { // silent-read-ok: the notice only names what `gbrain trust review` lists anyway
    rethrowCapabilityRefusal(error);
    return null;
  }
}
