import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import { serializePageToMarkdown } from '../markdown.ts';
import { opError } from '../ops/contract.ts';
import { resolveLinksFenceTargets, resolveLinkTargetWithAliases, slugsWithFormerNames } from '../engine-sql/links-fence-targets.ts';
import { wholeBodySnapshot } from './segmented-apply.ts';
import { pageIdentityError } from './page-identity.ts';
import { preparePageMutation } from './page-prepare.ts';
import type { PreparedMutation } from './coordinator.ts';
import type { WriteRequest } from './model.ts';
import { LINKS_FENCE_ORIGIN_FIELD, LinksFenceRewriteRefusal, MANAGED_LINK_SOURCES, linksFenceSection, readPageLinksFence, removeLinksFenceRows,
  renderLinksFence, replaceOrInsertLinksFence, upsertLinksFenceRow, type LinksFenceRow } from '../links-fence.ts';
import { formerRowNames, linksFenceProjectionRows, oldNameLinks, projectLinksFence } from '../links-fence-projection.ts';
import { removeManualTransitions } from '../link-temporal-apply.ts';
import { relationSemantics } from '../link-validity.ts';
import { refreshRelationships, type RelationshipKey } from '../link-relationships.ts';
import { executeRawJsonb } from '../sql-query.ts';
import { enforcedMemberReadsEnds } from '../access/enforced-view.ts';
import { isQuarantined } from '../quarantine.ts';
import { authorizePageVisibility, pageNotVisibleError, readsToReadersOfPageSql, remoteWriteTargetHidden } from './page-visibility.ts';

const optional = (value: unknown) => typeof value === 'string' && value ? value : undefined;

/** Edges from $1 to the page $3 of source $2, optionally of one type ($5) and provenance ($6). */
const RELATIONSHIP = `l.from_page_id=$1 AND l.to_page_id=t.id AND t.source_id=$2 AND t.slug=$3
  AND ($5::text IS NULL OR l.link_type=$5) AND ($6::text IS NULL OR l.link_source=$6)`;
/** A database-only edge: not projected from a links fence, and of a provenance no reconciliation producer owns ($4). */
const DATABASE_ONLY = `l.origin_field IS DISTINCT FROM '${LINKS_FENCE_ORIGIN_FIELD}' AND l.link_source <> ALL($4::text[])`;
const FENCED = `l.origin_field='${LINKS_FENCE_ORIGIN_FIELD}' AND l.origin_page_id=$1`;

type FencedEdge = { to_page_id: number; to: string; type: string; source: string; context: string | null; deleted: boolean; shared: boolean };
type Statement = { to_page_id: number; type: string; source: string | null; kind: string; on: string };
type StoredFence = { edges: FencedEdge[]; statements: Statement[] };
const relationship = (row: { to_page_id: number; type: string }) => `${Number(row.to_page_id)}\u0000${row.type}`;

/**
 * The edges page `pageId`'s links fence projected that are still stored, and the page's manual dated statements.
 * `sharedSql` judges an edge's target `t` against the page `f` in the same statement that reads its name.
 */
async function storedFenceState(engine: BrainEngine, pageId: number, sharedSql = 'TRUE'): Promise<StoredFence> {
  const [edges, statements] = await Promise.all([
    engine.executeRaw<FencedEdge>(
      `SELECT l.to_page_id, t.slug AS to, l.link_type AS type, l.link_source AS source, l.context,
          t.deleted_at IS NOT NULL AS deleted, COALESCE(${sharedSql}, FALSE) AS shared
        FROM links l JOIN pages t ON t.id=l.to_page_id JOIN pages f ON f.id=l.from_page_id
        WHERE l.from_page_id=$1 AND l.origin_page_id=$1 AND l.origin_field=$2 ORDER BY t.slug, l.link_type, l.link_source`, [pageId, LINKS_FENCE_ORIGIN_FIELD]),
    engine.executeRaw<Statement>(
      `SELECT to_page_id, link_type AS type, link_source AS source, kind, occurred_on::text AS on FROM link_transitions
        WHERE origin_page_id=$1 AND from_page_id=$1 AND producer='manual' ORDER BY to_page_id, link_type, link_source, kind, occurred_on`, [pageId]),
  ]);
  return { edges, statements };
}

/** A relationship whose dated statements predate per-row sources and cannot be given to its kept rows exactly. */
function linkDatesUnattributed(edge: FencedEdge, rows: number, operation: string, reason: 'several_rows' | 'dates_do_not_fit') {
  const link = `${edge.to} (${edge.type || 'untyped'})`;
  const why = reason === 'several_rows'
    ? `The link to ${link} has ${rows} rows on this page and dated statements stored before each row kept its own dates, so gbrain cannot tell which row each date belongs to.`
    : `The link to ${link} has dated statements stored before each row kept its own dates, and they do not fit its one row (more than one start or end, or an end before the start).`;
  const fix = `Add the page's ## Links section with edit_page, one row per source of ${edge.to} with that row's own valid_from and valid_until, then submit ${operation} again.`;
  return opError('link_dates_unattributed', `${why} Nothing was changed. ${fix}`, fix, { reason });
}

/**
 * The edges a links fence of page `pageId` projected that are still stored, as fence rows carrying their own dates. A
 * rewrite that drops the page's links section leaves exactly these (an absent fence retires nothing); a link the user
 * withdrew (remove_link, an empty section, a row deleted from the section) has no edge any more and is not among them.
 * Each row gets the statements stored with its source. Statements stored before rows had sources (link_source NULL)
 * belong to the row when it is the relationship's only row and they fit it; otherwise the write refuses
 * `link_dates_unattributed` instead of guessing. Statements of a source with no kept row belonged to a removed row and
 * are not rendered.
 */
function keptLinksFenceRows({ edges, statements }: StoredFence): LinksFenceRow[] {
  return edges.map(edge => {
    const siblings = edges.filter(other => relationship(other) === relationship(edge)).length;
    const related = statements.filter(statement => relationship(statement) === relationship(edge));
    if (siblings > 1 && related.some(statement => statement.source === null)) throw linkDatesUnattributed(edge, siblings, 'add_link', 'several_rows');
    const own = related.filter(statement => statement.source === edge.source || statement.source === null);
    const starts = own.filter(statement => statement.kind === 'start'), ends = own.filter(statement => statement.kind === 'end');
    if (starts.length > 1 || ends.length > 1 || (starts[0] && ends[0] && ends[0].on < starts[0].on)) throw linkDatesUnattributed(edge, 1, 'add_link', 'dates_do_not_fit');
    return { to: edge.to, type: edge.type, source: edge.source, context: edge.context ?? '',
      ...(starts[0] ? { validFrom: starts[0].on } : {}), ...(ends[0] ? { validUntil: ends[0].on } : {}) };
  });
}

/**
 * remove_link on a page whose links section is gone removes rows by (to, type, source). When the relationship keeps
 * other rows and has statements stored before rows had sources, those statements cannot be split between the removed
 * row and the kept ones, so the removal refuses `link_dates_unattributed`.
 */
async function assertRemovalAttributable(engine: BrainEngine, pageId: number, removal: { to: string; linkType?: string; linkSource?: string }) {
  const { edges, statements } = await storedFenceState(engine, pageId);
  const removed = (edge: FencedEdge) => edge.to === removal.to
    && (removal.linkType === undefined || edge.type === removal.linkType)
    && (removal.linkSource === undefined || edge.source === removal.linkSource);
  for (const edge of edges.filter(removed)) {
    const siblings = edges.filter(other => relationship(other) === relationship(edge));
    if (siblings.some(other => !removed(other)) && statements.some(statement => statement.source === null && relationship(statement) === relationship(edge))) {
      throw linkDatesUnattributed(edge, siblings.length, 'remove_link', 'several_rows');
    }
  }
}

/**
 * The name whose rows the request edits, and which of the page's old names count as it: an old-name row is the same link
 * only when `oldNameLinks` says so. `remove_link` of an old name edits only the rows written under it, because the page
 * that name now opens may have a link of its own. A local `add_link` an older version queued was accepted for the name
 * as written, so it follows no old name (`enforcedMember`), and its reply, `reported`, says nothing about the page the name now opens.
 */
async function editedLinkTarget(engine: BrainEngine, row: WriteRequest, link: { to: string; canonicalTo: string; targetAliases: string[] },
  rows: readonly LinksFenceRow[]): Promise<{ target: string; reported: string; aliases: string[]; sameLink: (row: LinksFenceRow) => boolean }> {
  const { to, canonicalTo, targetAliases } = link;
  const queuedBefore = !row.authority.remote && row.authority.enforcedMember === undefined;
  const reported = queuedBefore ? to : canonicalTo;
  if (queuedBefore || (row.operation === 'remove_link' && canonicalTo !== to)) return { target: to, reported, aliases: [], sameLink: () => false };
  if (!rows.some(r => targetAliases.includes(r.to))) return { target: canonicalTo, reported, aliases: [], sameLink: () => false };
  const [targets, { edges, statements }] = await Promise.all([
    resolveLinksFenceTargets(engine, row.source_id, rows.map(r => r.to)), storedFenceState(engine, Number(row.page_id))]);
  const sameLink = oldNameLinks(rows, targets, edges.map(e => ({ to_page_id: e.to_page_id, link_type: e.type, link_source: e.source })),
    statements.map(s => ({ to_page_id: s.to_page_id, link_type: s.type, link_source: s.source, kind: s.kind, occurred_on: s.on })), await formerRowNames(engine, row.source_id, rows, targets));
  return { target: canonicalTo, reported, aliases: targetAliases, sameLink };
}

/**
 * `add_link` / `remove_link` on a managed brain (G5): the authored edge lives in the from page's links fence
 * (links-fence.ts), written through the page-mutation door like add_timeline_entry. The preparer upserts or
 * removes the fence row at the snapshot's revision (a segmented page is read back whole) and publishes the page.
 * The publication projects the fence (canonical-projections.ts) and the apply projects it once more, so a fence
 * the write left unchanged (an idempotent add) still has its edges. `add_link` drops the database-only twin of
 * the edge it fences (same endpoints, type and provenance, no origin); on a page with no links fence, the section it
 * creates lists the edges a dropped section left first, each with its own dates (`keptLinksFenceRows`). Before any of
 * that is read, a remote writer is checked against every target those edges name: one it cannot read, or a deleted
 * one, refuses with the same slug-free page_not_found as for a missing page. `remove_link`
 * deletes the removed rows' own dated statements, whatever their source, and also the matching database-only edges
 * written before the fence existed, with their manual dated statements, so a removal only moves the database toward
 * git; edges a reconciliation producer derives from the page text stay, and the result names them
 * (`derived_from_text`, with `derived_message` saying to edit the page text instead).
 */
export async function prepareManualLinkMutation(engine: BrainEngine, row: WriteRequest, config: GBrainConfig): Promise<PreparedMutation> {
  const stored = await engine.readPageSnapshot(row.slug, { sourceId: row.source_id });
  if (!stored || stored.page.id !== row.page_id) throw pageIdentityError(stored != null, 'The accepted page was replaced by another page.');
  const p = row.intent!;
  const snapshot = (await wholeBodySnapshot(engine, stored, row.operation))!;
  const section = linksFenceSection(snapshot.page);
  const to = String(p.to).toLowerCase();
  const resolvedTarget = await resolveLinkTargetWithAliases(engine, row.source_id, to);
  const canonicalTo = resolvedTarget?.slug ?? to;
  const targetAliases = resolvedTarget?.aliases ?? [];
  const targetHidden = async (ex: BrainEngine, resolvedSlug: string) =>
    await remoteWriteTargetHidden(ex, row.authority, row.source_id, resolvedSlug)
    || (resolvedSlug !== to && await remoteWriteTargetHidden(ex, row.authority, row.source_id, to));
  const enforcedMember = row.authority.enforcedMember;
  const assertEnforcedEnds = async (ex: BrainEngine) => {
    if (enforcedMember != null && !await enforcedMemberReadsEnds(ex, enforcedMember, row.source_id, [row.slug, String(p.to)])) throw pageNotVisibleError();
  };
  await assertEnforcedEnds(engine);
  if (row.authority.remote && await targetHidden(engine, canonicalTo)) {
    if (row.operation === 'remove_link') {
      return { observedRevision: snapshot.revision, noop: true, apply: async () => ({ status: 'ok', removed: 0 }) };
    }
    throw pageNotVisibleError();
  }
  // GST-1158 OV3: a proposed link publishes only while its target exists and the person it was proposed for may read it,
  // so a page deleted or turned private after the owner's yes never lands in a shared Links fence.
  if (row.operation === 'add_link' && row.authority?.attestedOp === 'memory_propose'
    && !await (await import('./memory-proposals.ts')).linkTargetReadable(engine, row.authority, row.source_id, canonicalTo)) {
    throw opError('page_not_found', `The link target ${to} was removed or is no longer readable by the person this link was proposed for.`,
      `Request ${row.request_id} for ${row.slug} in source ${row.source_id} changed nothing; a new proposal is needed if the link is still wanted.`);
  }
  // A proposed link carries the revision the owner approved against; a page that moved since then is a conflict, never a silent upsert.
  if (row.authority?.attestedOp === 'memory_propose' && typeof p.expected_revision === 'string' && stored.revision !== p.expected_revision) {
    throw opError('revision_conflict', `${row.slug} changed after the proposal was approved, so the proposed link was not written.`,
      `Request ${row.request_id} for ${row.slug} in source ${row.source_id} changed nothing; a new proposal is needed if the link is still wanted.`);
  }
  if (row.operation === 'remove_link') {
    if (p.link_type !== undefined && (typeof p.link_type !== 'string' || (p.link_type.length > 0 && p.link_type.trim() === ''))) {
      throw opError('invalid_params', 'remove_link: omit link_type for all types, pass "" for untyped edges only, or pass a non-empty link type.',
        'Omit link_type to remove all types, pass "" for untyped edges only, or pass a non-empty link type.');
    }
    if (p.link_source !== undefined && (typeof p.link_source !== 'string' || p.link_source.trim() === '')) {
      throw opError('invalid_params', 'remove_link: omit link_source for unrestricted selection or pass a non-empty value.',
        'Omit link_source to match any provenance, or pass a non-empty provenance tag such as manual.');
    }
  }
  const linkType = row.operation === 'remove_link'
    ? (typeof p.link_type === 'string' ? p.link_type : undefined)
    : optional(p.link_type);
  const linkSource = optional(p.link_source);
  const validFrom = optional(p.valid_from), validUntil = optional(p.valid_until);
  const pageId = Number(stored.page.id);
  const { state: priorState, rows: priorRows } = readPageLinksFence(snapshot.page);
  const absent = priorState === 'absent';
  const { target, reported, aliases, sameLink } = await editedLinkTarget(engine, row, { to, canonicalTo, targetAliases }, priorRows);
  // What a dropped links section left stored, which the section this write creates names again. The names go back only
  // when every reader of the page may read them, the caller included; the rows and any error come from this one read. The
  // trusted local caller may also put back a name the section had itself, so only a page renamed or merged since is refused.
  const restricted = row.authority.remote || enforcedMember != null;
  const keptFence = async (ex: BrainEngine): Promise<StoredFence> => {
    if (row.operation !== 'add_link' || !absent) return { edges: [], statements: [] };
    const stored = await storedFenceState(ex, pageId, await readsToReadersOfPageSql(ex, 't', 'f'));
    const slugs = [...new Set(stored.edges.map(edge => edge.to))];
    if (restricted && stored.edges.some(edge => edge.deleted || !edge.shared)) throw pageNotVisibleError();
    if ((await slugsWithFormerNames(ex, row.source_id, stored.edges.filter(edge => !edge.shared).map(edge => edge.to))).size) {
      const fix = `Add the page's ## Links section with edit_page, naming the links this page should show, then submit ${row.operation} again.`;
      throw opError('invalid_params', `${row.slug} lost its ## Links section, and a page it linked to was renamed and has fewer readers than ${row.slug}, so gbrain does not write that link back by itself. Nothing was changed. ${fix}`, fix);
    }
    if (row.authority.remote) for (const slug of slugs) await authorizePageVisibility(ex, row.authority, slug);
    if (slugs.length && enforcedMember != null && !await enforcedMemberReadsEnds(ex, enforcedMember, row.source_id, slugs)) throw pageNotVisibleError();
    return stored;
  };
  const storedKept = await keptFence(engine);
  const kept = keptLinksFenceRows(storedKept);
  if (row.operation === 'remove_link' && absent) await assertRemovalAttributable(engine, pageId, { to: target, linkType, linkSource });
  const current = kept.length ? replaceOrInsertLinksFence(snapshot.page[section] ?? '', renderLinksFence(kept)) : snapshot.page[section] ?? '';
  let body: string, written = '', storedSource = linkSource ?? 'manual', replaced: { valid_from?: string; valid_until?: string } | undefined;
  try {
    if (row.operation === 'add_link') {
      const added = upsertLinksFenceRow(current, { to: target, type: linkType ?? '', source: linkSource ?? 'manual', context: String(p.context ?? ''),
        ...(validFrom ? { validFrom } : {}), ...(validUntil ? { validUntil } : {}) }, aliases, sameLink, relationSemantics(linkType ?? '') === 'event');
      ({ body } = added);
      written = added.row.context;
      storedSource = added.row.source;
      if (added.replaced) replaced = { ...(added.replaced.validFrom ? { valid_from: added.replaced.validFrom } : {}), ...(added.replaced.validUntil ? { valid_until: added.replaced.validUntil } : {}) };
    } else body = removeLinksFenceRows(snapshot.page[section] ?? '', { to: target, aliases, type: linkType, source: linkSource }, sameLink).body;
  } catch (error) {
    if (!(error instanceof LinksFenceRewriteRefusal)) throw error;
    throw opError('invalid_params', error.message,
      `Request ${row.request_id} for ${row.slug} in source ${row.source_id} changed nothing. Fix the page's ## Links table with edit_page (one row per to, type and source; dates YYYY-MM-DD), then submit ${row.operation} again.`);
  }
  const page = { ...snapshot.page, [section]: body };
  const fence = await linksFenceProjectionRows(engine, row.source_id, page);
  const prepared = await preparePageMutation(engine, row, config, {
    expectedRevision: snapshot.revision, content: serializePageToMarkdown(page, snapshot.tags),
  }, undefined, { boundedChunkWrites: true });
  const targetKeys = [...new Set([canonicalTo, to, ...targetAliases, ...kept.map(link => link.to)])].map(slug => ({ sourceId: row.source_id, slug }));
  const additionalPageKeys = [...(prepared.additionalPageKeys ?? []), ...targetKeys];
  const validate = async (tx: BrainEngine) => {
    await prepared.validate?.(tx);
    await assertEnforcedEnds(tx);
    const liveTarget = await resolveLinkTargetWithAliases(tx, row.source_id, to);
    const liveCanonical = liveTarget?.slug ?? to;
    const liveAliases = liveTarget?.aliases ?? [];
    // The same names can lead to another page by now, when the first was purged.
    if ((liveTarget && resolvedTarget && liveTarget.id !== resolvedTarget.id) || liveCanonical !== canonicalTo || liveAliases.length !== targetAliases.length || liveAliases.some((a, i) => a !== targetAliases[i])) {
      throw opError('revision_conflict', `Link target ${to} changed during preparation.`,
        `Submit ${row.operation} again with a new request_id.`);
    }
    if (JSON.stringify(await keptFence(tx)) !== JSON.stringify(storedKept)) {
      throw opError('revision_conflict', `The links of ${row.slug} changed during preparation.`, `Submit ${row.operation} again with a new request_id.`);
    }
    if (row.operation === 'add_link' && resolvedTarget && !resolvedTarget.deleted && (!liveTarget || liveTarget.deleted)) {
      throw row.authority.remote
        ? pageNotVisibleError()
        : opError('page_not_found', `Page not found: ${to}`, `Submit add_link again after verifying ${to}.`);
    }
    if (row.authority.remote && await targetHidden(tx, liveCanonical)) {
      if (row.operation === 'remove_link') {
        throw opError('revision_conflict', `Link target ${to} visibility changed during preparation.`,
          'Submit remove_link again with a new request_id.');
      }
      throw pageNotVisibleError();
    }
    if (row.operation === 'add_link' && row.authority?.attestedOp === 'memory_propose'
      && !await (await import('./memory-proposals.ts')).linkTargetReadable(tx, row.authority, row.source_id, liveCanonical)) {
      throw opError('page_not_found', `The link target ${to} was removed or is no longer readable by the person this link was proposed for.`,
        `Request ${row.request_id} for ${row.slug} in source ${row.source_id} changed nothing; a new proposal is needed if the link is still wanted.`);
    }
  };
  const origin = { id: stored.page.id, source_id: row.source_id };
  // The publication projected the new fence already, unless the page is quarantined: then the stored edges are still the old fence's.
  const priorFence = isQuarantined(snapshot.page.frontmatter) ? priorRows : fence ?? [];
  if (row.operation === 'add_link') {
    return { ...prepared, additionalPageKeys, validate, apply: async tx => {
      const outcome = await prepared.apply(tx);
      // A note the row does not state stays with its edge and out of the page, unless the request replaced it under the page's own name.
      await tx.executeRaw(`DELETE FROM links l USING pages t WHERE ${RELATIONSHIP} AND ${DATABASE_ONLY} AND l.origin_page_id IS NULL
        AND ($7::boolean OR COALESCE(l.context, '') IN ('', $8))`, [pageId, row.source_id, target, MANAGED_LINK_SOURCES, linkType ?? '', storedSource, !!p.context && target === to, written]);
      if (fence) await projectLinksFence(tx, origin, fence, priorFence);
      const link = `${linkType || 'this link'} to ${to}`, ownRow = storedSource !== (linkSource ?? 'manual');
      const message = replaced
        ? `${row.slug} already had ${link} with ${[replaced.valid_from && `valid_from ${replaced.valid_from}`, replaced.valid_until && `valid_until ${replaced.valid_until}`].filter(Boolean).join(' and ')}, which this request replaced. If the earlier value was right, run add_link again with it.`
        : ownRow ? `${row.slug} already had ${link} with other dates, so these dates are in a row of their own (link_source ${storedSource}) and the earlier dates are kept. If one of the two is wrong, remove it with remove_link and its link_source.` : undefined;
      return { ...outcome, status: 'ok', ...(ownRow ? { link_source: storedSource } : {}), ...(replaced ? { replaced_dates: replaced } : {}), ...(message ? { period_message: message } : {}) };
    } };
  }
  const linksTo = (slug: string) => [pageId, row.source_id, slug, MANAGED_LINK_SOURCES, linkType ?? null, linkSource ?? null];
  return { ...prepared, additionalPageKeys, validate, apply: async tx => {
    const count = async () => Number((await tx.executeRaw<{ n: number }>(
      `SELECT count(*)::int AS n FROM links l, pages t WHERE ${RELATIONSHIP} AND ((${DATABASE_ONLY}) OR (${FENCED}))`, linksTo(reported)))[0]?.n ?? 0);
    const before = await count();
    // A page whose body dropped its whole fence keeps the fence's edges (an absent fence retires nothing), so
    // removing the relationship removes those orphans too: no row in git backs them.
    const dropped = await tx.executeRaw<{ to_page_id: number; link_type: string; link_source: string; fenced: boolean }>(`DELETE FROM links l USING pages t
      WHERE ${RELATIONSHIP} AND ((${DATABASE_ONLY}) OR ($7::boolean AND ${FENCED}))
      RETURNING l.to_page_id, l.link_type, l.link_source, l.origin_field IS NOT DISTINCT FROM '${LINKS_FENCE_ORIGIN_FIELD}' AS fenced`, [...linksTo(target), fence === null]);
    if (dropped.some(edge => !edge.fenced) && (linkSource === undefined || linkSource === 'manual')) {
      await removeManualTransitions(tx, { from: row.slug, to: target, linkType, sourceId: row.source_id, databaseOnly: true });
    }
    const removedRows = dropped.filter(edge => edge.fenced);
    // A dropped fence's removed rows take their own statements; statements stored before rows had sources go only
    // when no row of their relationship is left (assertRemovalAttributable refused the ambiguous case).
    const keys = removedRows.length ? await executeRawJsonb<RelationshipKey>(tx, `DELETE FROM link_transitions lt
        USING jsonb_to_recordset(($3::jsonb)->'rows') AS v(to_page_id integer, link_type text, link_source text)
      WHERE lt.from_page_id=$1 AND lt.origin_page_id=$1 AND lt.producer='manual' AND lt.to_page_id=v.to_page_id AND lt.link_type=v.link_type
        AND (lt.link_source=v.link_source OR (lt.link_source IS NULL AND NOT EXISTS (SELECT 1 FROM links l WHERE l.from_page_id=$1
          AND l.origin_page_id=$1 AND l.origin_field=$2 AND l.to_page_id=v.to_page_id AND l.link_type=v.link_type)))
      RETURNING lt.from_page_id, lt.to_page_id, lt.link_type`, [pageId, LINKS_FENCE_ORIGIN_FIELD],
      [{ rows: removedRows.map(({ to_page_id, link_type, link_source }) => ({ to_page_id, link_type, link_source })) }]) : [];
    if (keys.length) await refreshRelationships(tx, keys);
    const outcome = await prepared.apply(tx);
    if (fence) await projectLinksFence(tx, origin, fence, priorFence);
    const derived = await tx.executeRaw<{ link_type: string; link_source: string }>(`SELECT DISTINCT l.link_type, l.link_source FROM links l, pages t
      WHERE ${RELATIONSHIP} AND l.link_source = ANY($4::text[]) ORDER BY l.link_type, l.link_source`, linksTo(reported));
    return { ...outcome, status: 'ok', removed: before - await count(), ...(derived.length ? { derived_from_text: derived,
      derived_message: `${derived.length === 1 ? 'An edge' : `${derived.length} edges`} from ${row.slug} to ${to} ${derived.length === 1 ? 'comes' : 'come'} from the page text (links, wikilinks or frontmatter), so remove_link kept ${derived.length === 1 ? 'it' : 'them'}. Edit the text of ${row.slug} (edit_page) to remove ${derived.length === 1 ? 'it' : 'them'}.` } : {}) };
  } };
}
