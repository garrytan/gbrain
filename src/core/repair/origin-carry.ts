/**
 * GST-2689: a page that reads as world by its own label but is hidden from remote callers only because its origin is
 * private (a declared derived_from origin, an atom's source_slug origin, a concept whose provenance atom has one) opens
 * once the origin row is gone. So before an origin row is removed, every live same-source page that would gain a reader
 * gets `visibility: private` through the label door (repair/label-write.ts): tighten-only, the trust tier kept, no lowering
 * proposal filed, a managed file changed in that one line, readable_by kept. While an origin that names readers or
 * sits under a folder rule exists, no remote caller reads what is made from it, so its dependents get `readable_by: []`
 * (nobody) as well: a credential that may read private pages would gain them otherwise. The owner can open them again. The dependents are private-labels.ts
 * dependentsSql('remove'): a page already private, pinned or not lineage-dependent is never returned, a page that names
 * readers is returned when its listed readers would gain it, and so is a life-chronicle event the removal opens (its own
 * derived_from, or the lineage of its event.depth page); one whose event.depth page is removed fails closed and is not.
 *
 * Two places run it. delete_page (deletePageCarryingPrivate): a soft delete, local or remote, labels the dependents once
 * the delete committed, as a maintenance write whose batch names the delete's request id (on a managed brain); a failure
 * there is left to the nightly run (repair/closed-deletions.ts). An explicit purge labels them first; when that fails it soft-deletes instead and parks the
 * origin, and when the origin lookup itself fails it soft-deletes and keeps any park (purge_held derived_origin_unchecked). Every expiry (carryPrivateBeforePurge, from purgeDeletedPagesCoordinated) labels the dependents of each expired
 * private origin and parks the ones it could not (persistence/derived-origin-hold.ts), so no purge removes them.
 */
import { normalizeSlug } from '../utils.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { assertPurgeAge } from '../engine-errors.ts';
import { OperationError, type OperationContext } from '../ops/contract.ts';
import { serializePageToMarkdown } from '../markdown.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { labelEditedFrontmatter, type LabelEdit } from '../persistence/label-edit.ts';
import { maintenancePreflight, publishMaintenancePages } from '../persistence/prepared-maintenance.ts';
import { clearDerivedOriginParks, DERIVED_ORIGIN_PARKED_CODE, derivedOriginPurgeHold, finishPurgeNote, parkDerivedOrigin, pruneDerivedOriginParks, readDerivedOriginParks, recordOwedPurge, type DerivedOriginPark } from '../persistence/derived-origin-hold.ts';
import { privacyPartSql, readHonorAliases, withoutCallerAccess } from '../search/private-visibility.ts';
import { faultPoint } from '../persistence/fault-points.ts';
import { CANONICAL_FILE_MISSING } from '../persistence/publication-failure.ts';
import { filesInCheckout, importAtRevision, writeLabelFile } from './label-write.ts';
import { dependentsSql, readerLimitedSql } from './private-labels.ts';

const bounded = { timeoutMs: 120_000, jitOff: true, prepare: false };
const PREVIEW = 'gbrain repair visibility';
export const closingEdit = (readers: boolean): LabelEdit => ({ set: { visibility: 'private', ...(readers ? { readable_by: [] } : {}) }, remove: [] });
/** A page whose removal can open another: hidden by the privacy rules or limited to some readers itself, or an atom a concept's provenance names. */
const originSql = (alias: string) => `(${alias}.type = 'atom' OR NOT ${privacyPartSql(alias)} OR ${readerLimitedSql(alias)})`;

export interface Origin { id: number; source_id: string; slug: string }
export interface Dependent { id: number; origin_id: number; source_id: string; slug: string; deleted: boolean; opens: boolean; closes_readers: boolean }
interface Failure { code: string | null; reason: string }
export interface CarryBlock extends Failure { slug: string | null }

const failureOf = (error: unknown): Failure => ({ code: typeof (error as { code?: unknown } | null)?.code === 'string' ? (error as { code: string }).code : null,
  reason: error instanceof Error ? error.message : String(error) });

export async function dependentsOf(engine: BrainEngine, origins: Origin[]): Promise<Dependent[]> {
  const rows = await engine.executeRaw<{ id: number; cleared_id: number; source_id: string; slug: string; deleted: boolean; opens: boolean; closes_readers: boolean }>(
    `SELECT d.id, d.cleared_id, d.opens, d.closes_readers, p.source_id, p.slug, p.deleted_at IS NOT NULL AS deleted FROM (${dependentsSql('remove')}) d
      JOIN LATERAL (SELECT pages.source_id, pages.slug, pages.deleted_at FROM pages WHERE pages.id = d.id OFFSET 0) p ON true ORDER BY d.id`,
    [origins.map(o => o.id), origins.map(o => o.source_id), origins.map(o => o.slug), origins.map(() => '')], bounded);
  return rows.map(row => ({ id: Number(row.id), origin_id: Number(row.cleared_id), source_id: row.source_id, slug: row.slug, deleted: row.deleted === true, opens: row.opens === true, closes_readers: row.closes_readers === true }));
}

export interface LabelPage { id: number; source_id: string; slug: string; edit: LabelEdit }

/** Writes each page's label edit through the label door; the failures by page id. */
export async function stampLabels(engine: BrainEngine, pages: LabelPage[], batch: string): Promise<Map<number, Failure>> {
  const failed = new Map<number, Failure>();
  const ready: Array<{ page: LabelPage; revision: string; content: string; recorded: boolean }> = [];
  for (const page of pages) {
    let snapshot: Awaited<ReturnType<BrainEngine['readPageSnapshot']>>;
    try { snapshot = await engine.readPageSnapshot(page.slug, { sourceId: page.source_id }); } catch (error) { failed.set(page.id, failureOf(error)); continue; }
    if (!snapshot || Number(snapshot.page.id) !== page.id) { failed.set(page.id, { code: 'page_identity_changed', reason: `${page.slug} changed identity while it was being labelled.` }); continue; }
    if (isSegmentedPage(snapshot.page)) { failed.set(page.id, { code: 'segmented_page', reason: `${page.slug} is stored in segments, which a label write does not rewrite.` }); continue; }
    ready.push({ page, revision: snapshot.revision, recorded: snapshot.page.source_path != null,
      content: serializePageToMarkdown({ ...snapshot.page, frontmatter: labelEditedFrontmatter(snapshot.page.frontmatter ?? {}, page.edit) }, snapshot.tags) });
  }
  for (const sourceId of new Set(ready.map(entry => entry.page.source_id))) {
    const group = ready.filter(entry => entry.page.source_id === sourceId);
    try {
      const authority = await maintenancePreflight(engine, sourceId);
      if (authority) {
        const publish = async (pages: typeof ready, file: boolean) => {
          const databaseOnly: typeof ready = [];
          for (let i = 0; i < pages.length; i += 200) {
            const part = pages.slice(i, i + 200);
            const settled = await publishMaintenancePages(engine, authority, part.map(({ page, revision, content }) => ({ slug: page.slug, content, expectedRevision: revision,
              requestId: randomUUID(), keepTrust: true as const, labelEdit: page.edit, file })), { batch: file ? batch : `${batch}:database-only` });
            settled.forEach((entry, index) => {
              if (!('error' in entry)) return;
              const { page, recorded } = part[index]!;
              if (file && !recorded && entry.error instanceof OperationError && entry.error.detail === CANONICAL_FILE_MISSING) databaseOnly.push(part[index]!);
              else failed.set(page.id, failureOf(entry.error));
            });
          }
          // A page saved to the database only (a think answer, a report) never recorded a file, so its label goes there too.
          if (databaseOnly.length) await publish(databaseOnly, false);
        };
        await publish(group, true);
        continue;
      }
      const files = await filesInCheckout(engine, group.map(entry => entry.page.id));
      for (const { page, revision, content } of group) {
        try {
          const path = files.get(page.id);
          const written = path ? await writeLabelFile(engine, page, { revision, content, edit: page.edit, embed: false, preview: PREVIEW, path })
            : await importAtRevision(engine, page, revision, content, false, PREVIEW);
          if (written === null) failed.set(page.id, { code: 'revision_conflict', reason: `${page.slug} changed while it was being labelled.` });
          else if (typeof written !== 'string') failed.set(page.id, { code: written.outcome ?? null, reason: written.reason ?? 'the label write was held' });
        } catch (error) { failed.set(page.id, failureOf(error)); }
      }
    } catch (error) { for (const { page } of group) failed.set(page.id, failureOf(error)); }
  }
  return failed;
}

/**
 * Labels private every page each origin is the only privacy of, as if the origin rows were gone; the origins still
 * blocked afterwards, by origin id, with the first page that still would open and why. A soft-deleted dependent is not
 * labelled: it blocks its origin until it is purged or restored. `keepsRow`: the origins are only soft-deleted, so the
 * readers they name still hold for what is made from them and no reader list is written. Runs outside any caller's view.
 */
export async function carryPrivate(engine: BrainEngine, origins: Origin[], batch: string, keepsRow = false): Promise<Map<number, CarryBlock>> {
  if (!origins.length) return new Map();
  return withoutCallerAccess(async () => {
    try {
      await readHonorAliases(engine);
      const byId = new Map<number, Dependent>();
      const losing = async () => (await dependentsOf(engine, origins)).filter(page => !keepsRow || page.opens).map(page => keepsRow ? { ...page, closes_readers: false } : page);
      for (const page of await losing()) byId.set(page.id, { ...page, closes_readers: page.closes_readers || byId.get(page.id)?.closes_readers === true });
      const pages = [...byId.values()];
      if (!pages.length) return new Map<number, CarryBlock>();
      const failed = await stampLabels(engine, pages.filter(page => !page.deleted).map(page => ({ ...page, edit: closingEdit(page.closes_readers) })), batch);
      for (const page of pages) if (page.deleted) failed.set(page.id, { code: 'dependent_soft_deleted',
        reason: `${page.slug} is soft-deleted and private only through this page; kept until ${page.slug} is purged or restored.` });
      const blocked = new Map<number, CarryBlock>();
      for (const page of await losing()) {
        if (!blocked.has(page.origin_id)) blocked.set(page.origin_id, { slug: page.slug,
          ...(failed.get(page.id) ?? { code: null, reason: `${page.slug} still reads as world without its origin.` }) });
      }
      return blocked;
    } catch (error) {
      return new Map<number, CarryBlock>(origins.map(origin => [origin.id, { slug: null, ...failureOf(error) }]));
    }
  });
}

async function originOf(engine: BrainEngine, sourceId: string, slug: string): Promise<(Origin & { deleted: boolean }) | null> {
  return withoutCallerAccess(async () => {
    await readHonorAliases(engine);
    const [row] = await engine.executeRaw<{ id: number; deleted: boolean }>(`SELECT p.id, p.deleted_at IS NOT NULL AS deleted FROM pages p
      WHERE p.source_id = $1 AND p.slug = $2 AND ${originSql('p')}`, [sourceId, slug], bounded);
    return row ? { id: Number(row.id), source_id: sourceId, slug, deleted: row.deleted === true } : null;
  });
}

const parked = (origin: Origin, block: CarryBlock) => ({ source_id: origin.source_id, slug: origin.slug, page_id: origin.id, blocking_slug: block.slug, code: block.code, reason: block.reason });

/** A request id derived from `requestId`, UUID-shaped, so a replay of the purge request replays its fallback soft delete. */
function derivedRequestId(requestId: string): string {
  const h = createHash('sha256').update(`derived-origin-soft-delete:${requestId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * The delete_page handler after validation. A soft delete labels the dependents once it committed and returns the same
 * receipt either way (it names no labelled page and counts none). A purge (trusted local) labels them first; when that
 * fails, the page is soft-deleted instead (already a tombstone: left as it is), parked, and the receipt carries
 * `purge_held`, so nothing that kept the derived pages hidden is removed.
 */
export async function deletePageCarryingPrivate(ctx: OperationContext, p: Record<string, unknown>, sourceId: string): Promise<Record<string, unknown>> {
  const { submitPageMutation } = await import('../persistence/page-mutations.ts');
  const { finishPagePurge } = await import('../persistence/page-purge.ts');
  const { rethrowNamingRevisionSource } = await import('../ops/put-page-revision-source.ts');
  const submitDelete = (params: Record<string, unknown>) => submitPageMutation(ctx, { operation: 'delete_page', params }).catch(err => rethrowNamingRevisionSource(ctx, sourceId, params, err));
  p.request_id ??= randomUUID();
  const batch = `derived-origin-carry:${String(p.request_id)}`;
  const slug = typeof p.slug === 'string' ? normalizeSlug(p.slug) : null;
  if (p.purge !== true) {
    const origin = slug ? await originOf(ctx.engine, sourceId, slug).catch(() => null) : null;
    const result = await submitDelete(p);
    if (origin && (await originOf(ctx.engine, sourceId, origin.slug).catch(() => null))?.deleted) await carryPrivate(ctx.engine, [origin], batch, true).catch(() => undefined);
    return finishPagePurge(ctx, result);
  }
  let origin: (Origin & { deleted: boolean }) | null;
  try { origin = slug ? await originOf(ctx.engine, sourceId, slug) : null; }
  catch {
    const held = await submitDelete({ ...p, purge: false, request_id: derivedRequestId(String(p.request_id)) });
    return { ...held, purge_held: originUncheckedHold(sourceId, slug ?? String(p.slug), String(p.request_id)) };
  }
  const block = origin ? (await carryPrivate(ctx.engine, [origin], batch)).get(origin.id) : undefined;
  if (!origin || !block) {
    if (origin) await clearDerivedOriginParks(ctx.engine, [origin.id]);
    await faultPoint('purge:after_carry', { sourceId, slug: origin?.slug });
    const result = await finishPagePurge(ctx, await submitDelete(p));
    if (origin && result.status === 'purged') await clearDerivedOriginParks(ctx.engine, [origin.id]);
    return result;
  }
  await parkDerivedOrigin(ctx.engine, { ...parked(origin, block), held_request_id: String(p.request_id) });
  const result = origin.deleted ? { status: 'held', slug: origin.slug, source_id: sourceId, request_id: p.request_id }
    : await submitDelete({ ...p, purge: false, request_id: derivedRequestId(String(p.request_id)) });
  await recordOwedPurge(ctx.engine, origin.id, String(p.request_id));
  return { ...result, purge_held: { code: DERIVED_ORIGIN_PARKED_CODE,
    message: `Not purged: ${block.slug ?? 'a page derived from it'} is private only through ${origin.slug} and could not be labelled private (${block.code ?? 'error'}: ${block.reason}). `
      + `${origin.slug} is soft-deleted and parked: no purge removes it until that page carries its own label; gbrain doctor names it as derived_origin_parked. `
      + `Once it does, ${finishPurgeNote(sourceId, origin.slug, String(p.request_id))}` } };
}

/** Hours before its cutoff a tombstone is carried, so none crosses the cutoff while the carry runs and is purged uncarried. */
export const CARRY_LEAD_HOURS = 24;

/** The soft-deleted origins expired or expiring within CARRY_LEAD_HOURS of this cutoff, the set every carry judges at once. */
async function expiringOrigins(engine: BrainEngine, olderThanHours: number): Promise<Origin[]> {
  return withoutCallerAccess(async () => {
    await readHonorAliases(engine);
    return (await engine.executeRaw<{ id: number; source_id: string; slug: string }>(`SELECT p.id, p.source_id, p.slug FROM pages p
      WHERE p.deleted_at IS NOT NULL AND p.deleted_at < now() - ($1 || ' hours')::interval AND ${originSql('p')} ORDER BY p.id`,
      [String(Math.max(0, Math.floor(olderThanHours) - CARRY_LEAD_HOURS))], bounded)).map(row => ({ id: Number(row.id), source_id: row.source_id, slug: row.slug }));
  });
}

/**
 * Before a purge: the soft-deleted origins expired or expiring within CARRY_LEAD_HOURS get their dependents labelled
 * private, judged against all of them at once (a page private through two of them opens only when both go); each one
 * still blocked is parked (the purge skips it). The parks written this run, and the origins whose earlier park no longer
 * applies: the caller clears those after its purge, so an origin parked when the purge was previewed stays this run.
 * `only`: the page ids this purge may remove, when it is limited to some; every other origin stays, so nothing is labelled for it.
 */
export async function carryPrivateBeforePurge(engine: BrainEngine, olderThanHours: number, only?: ReadonlySet<number>): Promise<{ parks: DerivedOriginPark[]; unparked: Origin[] }> {
  assertPurgeAge(olderThanHours);
  await pruneDerivedOriginParks(engine);
  const parks: DerivedOriginPark[] = [];
  const batch = `derived-origin-carry:purge-${randomUUID()}`;
  const expired = (await expiringOrigins(engine, olderThanHours)).filter(origin => !only || only.has(origin.id));
  const blocked = await carryPrivate(engine, expired, batch);
  for (const origin of expired) {
    const block = blocked.get(origin.id);
    if (!block) continue;
    await parkDerivedOrigin(engine, parked(origin, block));
    parks.push({ ...parked(origin, block), parked_at: new Date().toISOString() });
  }
  return { parks, unparked: expired.filter(origin => !blocked.has(origin.id)) };
}

/** What the carry of a consented manual purge would do, read ahead: the parked origins it frees and the others it parks. */
export interface CarryForecast { release: Origin[]; hold: Origin[] }

/**
 * Read-only, for a consented manual purge's preview and consent: what carryPrivateBeforePurge would do over the same
 * expiring origins, judged as carryPrivate judges them. An origin is blocked when a page it alone keeps private is
 * soft-deleted, stored in segments or unreadable; the label write is assumed to land on every other page. A parked origin
 * not blocked is released (the run clears its park once its carry lands, purgeDeletedPagesCoordinated `release`), and an
 * origin not parked but blocked is held. A failed read holds every origin, as a failed carry parks every origin.
 */
export async function forecastCarry(engine: BrainEngine, olderThanHours: number): Promise<CarryForecast> {
  assertPurgeAge(olderThanHours);
  const parks = new Set((await readDerivedOriginParks(engine)).map(park => park.page_id));
  return withoutCallerAccess(async () => {
    let origins: Origin[] = [];
    try {
      origins = await expiringOrigins(engine, olderThanHours);
      const blocked = new Set<number>();
      if (origins.length) for (const page of await dependentsOf(engine, origins)) {
        if (blocked.has(page.origin_id)) continue;
        const snapshot = page.deleted ? null : await engine.readPageSnapshot(page.slug, { sourceId: page.source_id });
        if (!snapshot || Number(snapshot.page.id) !== page.id || isSegmentedPage(snapshot.page)) blocked.add(page.origin_id);
      }
      return { release: origins.filter(origin => parks.has(origin.id) && !blocked.has(origin.id)),
        hold: origins.filter(origin => !parks.has(origin.id) && blocked.has(origin.id)) };
    } catch {
      return { release: [], hold: origins.filter(origin => !parks.has(origin.id)) };
    }
  });
}

/** The receipt note of an explicit purge held because its origin lookup failed; it names no page and counts none. */
export const originUncheckedHold = (sourceId: string, slug: string, requestId: string) => ({ code: 'derived_origin_unchecked',
  message: `Not purged: whether a page derived from this one would open without it could not be checked, so this page is kept soft-deleted (a parked page stays parked). Once that read works, ${finishPurgeNote(sourceId, slug, requestId)}` });

/**
 * The receipt note of a purge the in-transaction recheck held; it names no page and counts none. A retention purge's
 * note says the next purges finish it; an owner purge's (`owner`) names the command that finishes it as a new request.
 */
export function midPurgeHold(owner?: { sourceId: string; slug: string; requestId: string }): { code: string; message: string } {
  const held = 'Not purged: a page derived from this one was written during the purge and is not labelled private yet, so this page is kept soft-deleted and parked (gbrain doctor: derived_origin_parked)';
  return { code: DERIVED_ORIGIN_PARKED_CODE, message: owner ? `${held}; the next purge labels that page. Once it does, ${finishPurgeNote(owner.sourceId, owner.slug, owner.requestId)}`
    : `${held}; the next purge labels it and frees this page, and the one after removes it.` };
}

/**
 * Inside a purge's delete transaction, after the carry: the origins among `ids` (the bulk paths skip parked ones; the
 * single-page purge passes `recheckParked`, so a parked origin whose carry was skipped is held too) that a page would
 * still open without, which means a dependent was written after the carry labelled the rest. The label door cannot write
 * inside this transaction (a managed label is its own publication, a Git label its own commit), so each such origin is
 * parked here, in the same transaction, and the caller skips its row delete; the next purge labels the page and the one
 * after removes the origin. The parks written, by origin.
 */
export async function parkUncarriedInPurge(tx: BrainEngine, ids: readonly number[], opts: { recheckParked?: boolean; heldRequestId?: string } = {}): Promise<DerivedOriginPark[]> {
  if (!ids.length) return [];
  return withoutCallerAccess(async () => {
    await readHonorAliases(tx);
    const origins = (await tx.executeRaw<{ id: number; source_id: string; slug: string }>(`SELECT p.id, p.source_id, p.slug FROM pages p
      WHERE p.id = ANY($1::int[]) AND ${originSql('p')}${opts.recheckParked ? '' : ` AND ${derivedOriginPurgeHold('p')}`} ORDER BY p.id`, [[...ids]], bounded))
      .map(row => ({ id: Number(row.id), source_id: row.source_id, slug: row.slug }));
    if (!origins.length) return [];
    const first = new Map<number, Dependent>();
    for (const page of await dependentsOf(tx, origins)) if (!first.has(page.origin_id)) first.set(page.origin_id, page);
    const parks: DerivedOriginPark[] = [];
    for (const origin of origins) {
      const page = first.get(origin.id);
      if (!page) continue;
      const park = { source_id: origin.source_id, slug: origin.slug, page_id: origin.id, blocking_slug: page.slug, code: 'dependent_written_mid_purge',
        reason: `${page.slug} was written while ${origin.slug} was being purged and is private only through it; the next purge labels it.`,
        ...(opts.heldRequestId ? { held_request_id: opts.heldRequestId } : {}) };
      await parkDerivedOrigin(tx, park);
      parks.push({ ...park, parked_at: new Date().toISOString() });
    }
    return parks;
  });
}
