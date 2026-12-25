/**
 * Projects a page's links fence (links-fence.ts) into `links` and
 * `link_transitions`, inside the caller's publication or maintenance
 * transaction. Only rows this page's fence owns are touched: edges with
 * origin_page_id = the page and origin_field = `links_fence`, and manual
 * transitions with origin_page_id = the page. Each manual transition carries the
 * source of the row whose cell stated it (link_source), and transitions are
 * compared per row, so a row whose dates changed replaces only its own
 * statements; one with no source (written before the column existed) is
 * replaced by the row that states the same date. While migration v302 has added the column but not yet swapped in the
 * identity index that includes it, statements are written without a source, as before the migration, so a second
 * row's same-date statement is not dropped in place of a stored one. Database-only manual edges
 * (origin_field NULL) and every derived producer are left alone. A target's old names resolve to it, so several rows can
 * state one edge, each with its own period; every row's dates are stored. A row under an old name counts only
 * while it is a link already stored (`oldNameLinks`). A row whose
 * target is no page of the source, live or soft-deleted, or whose type the active schema
 * pack does not declare, yields no edge and stays in the file.
 */
import type { BrainEngine } from './engine.ts';
import { executeRawJsonb } from './sql-query.ts';
import { sanitizeForJsonb } from './batch-rows.ts';
import { refreshRelationships, type RelationshipKey } from './link-relationships.ts';
import { loadActivePackForLocalEngine } from './schema-pack/best-effort.ts';
import { LINKS_FENCE_ORIGIN_FIELD, readPageLinksFence, type LinksFenceRow } from './links-fence.ts';
import { identityIndexHasSource } from './schema-migrations/v302-link-transitions-source.ts';
import { loadFormerNames, resolveLinksFenceTargets, versionsWithLinksFence, type ResolvedFenceTarget } from './engine-sql/links-fence-targets.ts';

type Tx = Pick<BrainEngine, 'executeRaw'>;
type FenceEdge = { to_page_id: number; link_type: string; link_source: string };

/**
 * The rows a page's fence projects, or null when the page has no readable fence (absent or malformed: nothing is
 * reconciled). Rows typed with a link type the active pack does not declare are dropped here.
 */
export async function linksFenceProjectionRows(engine: Pick<BrainEngine, 'getConfig'>, sourceId: string,
  page: { compiled_truth: string; timeline?: string | null }): Promise<LinksFenceRow[] | null> {
  const fence = readPageLinksFence(page);
  if (fence.state !== 'parsed') return null;
  if (!fence.rows.some(row => row.type)) return fence.rows;
  const pack = await loadActivePackForLocalEngine(engine, { sourceId });
  return pack ? fence.rows.filter(row => !row.type || pack.manifest.link_types.some(type => type.name === row.type)) : fence.rows;
}

type StoredEdge = Pick<FenceEdge, 'link_type' | 'link_source'> & { to_page_id: number | string };
type StoredStatement = { to_page_id: number | string; link_type: string; link_source: string | null; kind: string; occurred_on: string };

/**
 * Whether a row written under an old name of the page it resolves to is a link this page's fence already stored to that
 * page. The redirect alone cannot say: another page may have used the name since and been purged, and its row must not
 * become this page's link (#13094). The body the stored edges came from can (`prior`): the row is in it, its edge is
 * stored, and no other row there states the same edge, or the row states a stored date that none of those others does.
 * Another row may also have put the edge there when its name once led to this page (`former`) and is another page's now,
 * unless the edge to that other page is stored too.
 * One row of `rows` with another type or source than such a row, which is gone, and with its dates (without any, its note)
 * is that row corrected, so it is that link too. `restored` says that `prior` is not the body before but the last one with
 * a fence that could be read: the ones since retired nothing, so its edges are still stored, but a row that has changed
 * since can be about another page.
 */
export function oldNameLinks(prior: readonly LinksFenceRow[], targets: ReadonlyMap<string, { id: number; slug?: string }>, edges: readonly StoredEdge[],
  statements: readonly StoredStatement[], former: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
  { rows = prior, restored = false }: { rows?: readonly LinksFenceRow[]; restored?: boolean } = {}): (row: LinksFenceRow) => boolean {
  const sameEdge = (a: LinksFenceRow, b: LinksFenceRow) => a.type === b.type && a.source === b.source;
  const sameRow = (a: LinksFenceRow, b: LinksFenceRow) => a.to === b.to && sameEdge(a, b);
  const sameDates = (a: LinksFenceRow, b: LinksFenceRow) => a.validFrom === b.validFrom && a.validUntil === b.validUntil;
  const stored = (row: LinksFenceRow, id: number) => edges.some(e => Number(e.to_page_id) === id && e.link_type === row.type && e.link_source === row.source);
  const wasLink = (before: LinksFenceRow): boolean => {
    const { id, slug } = targets.get(before.to) ?? {};
    if (id === undefined || !stored(before, id)) return false;
    const others = prior.filter(r => {
      if (r === before || !sameEdge(r, before)) return false;
      const other = targets.get(r.to)?.id;
      return other === id || (slug !== undefined && !!former.get(r.to)?.has(slug) && (other === undefined || !stored(r, other)));
    });
    const own = (kind: string, on: string | undefined, stated: (r: LinksFenceRow) => string | undefined) => !!on && !others.some(r => stated(r) === on)
      && statements.some(s => Number(s.to_page_id) === id && s.link_type === before.type && s.link_source === before.source && s.kind === kind && s.occurred_on === on);
    return !others.length || own('start', before.validFrom, r => r.validFrom) || own('end', before.validUntil, r => r.validUntil);
  };
  const isNew = (row: LinksFenceRow) => !prior.some(r => sameRow(r, row));
  const corrects = (row: LinksFenceRow, before: LinksFenceRow) => row.to === before.to && isNew(row) && sameDates(row, before)
    && (!!row.validFrom || !!row.validUntil || row.context === before.context);
  return row => {
    const before = prior.find(r => sameRow(r, row));
    if (before) return (!restored || (sameDates(before, row) && before.context === row.context)) && wasLink(before);
    return !restored && prior.some(gone => corrects(row, gone) && !rows.some(r => sameRow(r, gone)) && rows.filter(r => corrects(r, gone)).length === 1 && wasLink(gone));
  };
}

/** The rows of the last saved version of a page whose fence could be read; none when a version since then is missing or stored in parts. */
export async function lastReadableLinksFence(tx: Tx, pageId: number): Promise<LinksFenceRow[]> {
  for (const version of await versionsWithLinksFence(tx, pageId)) {
    if (version.unknown) return [];
    const fence = readPageLinksFence({ compiled_truth: version.compiled_truth ?? '', timeline: version.timeline });
    if (fence.state === 'parsed') return fence.rows;
  }
  return [];
}

/** `loadFormerNames` for the rows of a fence, read only when one of them has an old name of the page it resolves to. */
export async function formerRowNames(tx: Tx, sourceId: string, rows: readonly LinksFenceRow[], targets: ReadonlyMap<string, { slug: string }>): Promise<Map<string, Set<string>>> {
  return [...targets].some(([name, target]) => target.slug !== name) ? loadFormerNames(tx, sourceId, rows.map(row => row.to)) : new Map();
}

/**
 * Projects `rows`, the fence of the page's body now; `prior` is the fence of the body it replaces, when a write changed it,
 * or, `restored`, of the last body before it whose fence could be read.
 */
export async function projectLinksFence(tx: Tx, page: { id: number | string; source_id?: string | null },
  rows: readonly LinksFenceRow[], prior: readonly LinksFenceRow[] = rows, restored = false): Promise<{ created: number; removed: number }> {
  const pageId = Number(page.id);
  const sourceId = page.source_id ?? 'default';
  const edgeKey = (row: FenceEdge) => `${Number(row.to_page_id)}\u0000${row.link_type}\u0000${row.link_source}`;
  const [targets, existing, existingTransitions] = await Promise.all([
    rows.length ? resolveLinksFenceTargets(tx, sourceId, [...rows, ...prior].map(row => row.to)) : new Map<string, ResolvedFenceTarget>(),
    tx.executeRaw<{ id: number; to_page_id: number; link_type: string; link_source: string; context: string }>(
      'SELECT id, to_page_id, link_type, link_source, context FROM links WHERE origin_page_id=$1 AND from_page_id=$1 AND origin_field=$2',
      [pageId, LINKS_FENCE_ORIGIN_FIELD]),
    tx.executeRaw<{ id: number; to_page_id: number; link_type: string; link_source: string | null; kind: string; occurred_on: string }>(
      `SELECT id, to_page_id, link_type, link_source, kind, occurred_on::text AS occurred_on FROM link_transitions
        WHERE origin_page_id=$1 AND from_page_id=$1 AND producer='manual'`, [pageId]),
  ]);
  const have = new Map(existing.map(row => [edgeKey(row), row]));
  const linked = oldNameLinks(prior, targets, existing, existingTransitions, await formerRowNames(tx, sourceId, prior, targets), { rows, restored });
  // Rows under the target's current and old names state one edge. Its dates are every row's; its context is the
  // current-name row's, else an old name's: the stored one or else the first that has one, or beside a current-name row only
  // the stored one, so neither the row order nor a deleted target changes it.
  const resolved = rows.flatMap(row => {
    const target = targets.get(row.to);
    // A page that absorbed another page still names the old one in its rows: that is not a link to itself.
    if (!target || (target.id === pageId && target.slug !== row.to)) return [];
    if (target.slug !== row.to && !linked(row)) return [];
    return [{ edge: { to_page_id: target.id, link_type: row.type, link_source: row.source }, row, oldName: Number(target.slug !== row.to) }];
  });
  const wanted = new Map<string, FenceEdge & { context: string; oldName: number }>();
  const isStored = ({ edge, row }: typeof resolved[number]) => Number(have.get(edgeKey(edge))?.context === sanitizeForJsonb(row.context));
  for (const link of [...resolved].sort((a, b) => a.oldName - b.oldName || isStored(b) - isStored(a) || (a.row.to < b.row.to ? -1 : 1))) {
    const { edge, row, oldName } = link, stated = wanted.get(edgeKey(edge)), context = sanitizeForJsonb(row.context);
    if (!stated) wanted.set(edgeKey(edge), { ...edge, context, oldName });
    else if (stated.oldName || isStored(link)) stated.context ||= context;
  }
  const desired = [...wanted.values()];
  const obsolete = existing.filter(row => !wanted.has(edgeKey(row)));
  const additions = desired.filter(row => !have.has(edgeKey(row)));
  const updates = desired.flatMap(row => {
    const prior = have.get(edgeKey(row));
    return prior && prior.context !== row.context ? [{ id: Number(prior.id), context: row.context }] : [];
  });
  const transitionKey = (row: { to_page_id: number; link_type: string; link_source: string | null; kind: string; occurred_on: string }) =>
    `${Number(row.to_page_id)}\u0000${row.link_type}\u0000${row.link_source ?? '\u0001'}\u0000${row.kind}\u0000${row.occurred_on}`;
  const tagged = (existingTransitions.length > 0 || resolved.some(({ row }) => row.validFrom || row.validUntil)) && await identityIndexHasSource(tx);
  const transitions = new Map(resolved.flatMap(({ edge: { to_page_id, link_type, link_source: source }, row }) => {
    const link_source = tagged ? source : null;
    return [
      ...(row.validFrom ? [{ to_page_id, link_type, link_source, kind: 'start', occurred_on: row.validFrom }] : []),
      ...(row.validUntil ? [{ to_page_id, link_type, link_source, kind: 'end', occurred_on: row.validUntil }] : []),
    ];
  }).map(row => [transitionKey(row), row]));
  const haveTransitions = new Set(existingTransitions.map(transitionKey));
  const staleTransitions = existingTransitions.filter(row => !transitions.has(transitionKey(row)));
  const newTransitions = [...transitions.entries()].filter(([key]) => !haveTransitions.has(key)).map(([, row]) => row);
  if (obsolete.length) await tx.executeRaw('DELETE FROM links WHERE id=ANY($1::bigint[])', [obsolete.map(row => Number(row.id))]);
  if (updates.length) await executeRawJsonb(tx, `UPDATE links l SET context=v.context
      FROM jsonb_to_recordset(($1::jsonb)->'rows') AS v(id bigint, context text) WHERE l.id=v.id`, [], [{ rows: updates }]);
  if (additions.length) await executeRawJsonb(tx, `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, origin_field)
      SELECT $1, v.to_page_id, v.link_type, v.context, v.link_source, $1, $2
        FROM jsonb_to_recordset(($3::jsonb)->'rows') AS v(to_page_id integer, link_type text, context text, link_source text)
      ON CONFLICT (from_page_id, to_page_id, link_type, link_source, origin_page_id) DO UPDATE SET context=EXCLUDED.context, origin_field=EXCLUDED.origin_field`,
    [pageId, LINKS_FENCE_ORIGIN_FIELD], [{ rows: additions.map(({ to_page_id, link_type, context, link_source }) => ({ to_page_id, link_type, context, link_source })) }]);
  if (staleTransitions.length) await tx.executeRaw('DELETE FROM link_transitions WHERE id=ANY($1::bigint[])', [staleTransitions.map(row => Number(row.id))]);
  if (newTransitions.length) await executeRawJsonb(tx, `INSERT INTO link_transitions (source_id, from_page_id, to_page_id, link_type, link_source, kind, occurred_on, producer, origin_page_id)
      SELECT $1, $2, v.to_page_id, v.link_type, v.link_source, v.kind, v.occurred_on::date, 'manual', $2
        FROM jsonb_to_recordset(($3::jsonb)->'rows') AS v(to_page_id integer, link_type text, link_source text, kind text, occurred_on text)
      ON CONFLICT DO NOTHING`, [sourceId, pageId], [{ rows: newTransitions }]);
  const keys: RelationshipKey[] = [...obsolete, ...additions, ...staleTransitions, ...newTransitions]
    .map(row => ({ from_page_id: pageId, to_page_id: Number(row.to_page_id), link_type: row.link_type }));
  if (keys.length) await refreshRelationships(tx, keys);
  return { created: additions.length, removed: obsolete.length };
}
