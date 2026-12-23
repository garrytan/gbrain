/**
 * Facts taken from a connector page whose source turned private and written on another page (a person's, a company's).
 * They are private in the database at once, but the other page still states them until its row is struck, which waits
 * when its file has an edit of its own. Until then only the owner reads that page (WITHHELD_KEY); its text and file stay. The list of those still stated is kept per source beside the connector cursors
 * (no expiry), is tried again at the start of every sync, and an entry leaves it only when the page no longer states it.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { BrainEngine } from '../engine.ts';
import { parseFactsFence } from '../facts-fence.ts';
import { FENCE_SOURCE_DEFAULT } from '../facts/extract-from-fence.ts';
import { unbackedEntitySql } from '../facts/withdrawal-schema.ts';
import { fileBodyMatchesStored, readStoredBody } from '../facts/file-body-guard.ts';
import { retireFactRows, type FactRow } from '../facts/retire.ts';
import { maintenanceAttribution } from '../persistence/attribution.ts';
import { withCoordinatedWrite, withTrustKeep, withWriteAttribution } from '../persistence/context.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { materializedPage, segmentedOverCeiling } from '../persistence/segmented-apply.ts';
import { resolvePageWriteTarget } from '../write-through.ts';
import { runScoped } from './api-source.ts';
import { filedFrontmatterSql, PRIVATE_PENDING_KEY, WITHHELD_KEY } from './private-pending.ts';
import { CONNECTOR_DB_CURSOR_OP, readConnectorDbCursor, writeConnectorDbCursor } from './db-cursor.ts';

export type SourceLease = { assertLease(engine: BrainEngine): Promise<void> };
export const PRIVATE_REASON = 'the page became private at its source';
/** The owner purged this claim from the source's private facts, so no private row may hold it (the purge guard refuses one): the row goes instead. */
const PURGED_PRIVATE = `EXISTS (SELECT 1 FROM fact_purges purged WHERE purged.source_id=facts.source_id AND purged.visibility='private'
  AND (purged.subject='*' OR purged.subject=facts.entity_slug OR ${unbackedEntitySql('facts')}) AND purged.fact_hash=gbrain_fact_fingerprint(facts.fact))`;
type Exec = Pick<BrainEngine, 'executeRaw'>;
/** A stored fact, the page whose table states it, and digests of its claim: `claim` finds the row again when the page was written anew, `copy` (with its context) on another page. */
export interface PrivateFact { id: number; page: string; claim: string; copy: string }
export const COPY_SQL = `encode(sha256(convert_to(concat_ws(chr(31),fact,COALESCE(source,'${FENCE_SOURCE_DEFAULT}'),COALESCE(context,'')),'UTF8')),'hex')`;

const listKey = async (engine: Exec, sourceId: string): Promise<string | null> => {
  const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [sourceId]);
  return source ? `private-facts:${sourceId}:${source.incarnation}` : null;
};

/** The list, each fact with the page that holds it now: a rename moves it. */
export async function privateFactsStillStated(engine: Exec, sourceId: string): Promise<PrivateFact[]> {
  const key = await listKey(engine, sourceId);
  const stored = key ? (await readConnectorDbCursor(engine, key)).state?.facts : undefined;
  if (!Array.isArray(stored) || !stored.length) return [];
  const facts = stored as PrivateFact[];
  const pages = new Map((await engine.executeRaw<{ id: number | string; page: string }>('SELECT id,source_markdown_slug AS page FROM facts WHERE source_id=$1 AND id=ANY($2::bigint[]) AND source_markdown_slug IS NOT NULL',
    [sourceId, facts.map(fact => fact.id)])).map(row => [Number(row.id), row.page]));
  return facts.map(fact => ({ ...fact, page: pages.get(fact.id) ?? fact.page }));
}

/** How many such facts wait per live source, for doctor. */
export async function countPrivateFactsStillStated(engine: Exec, sourceIds?: string[]): Promise<Array<{ source_id: string; waiting: number }>> {
  const rows = await engine.executeRaw<{ source_id: string; waiting: number | string }>(`SELECT s.id AS source_id,jsonb_array_length(c.completed_keys->0->'state'->'facts') AS waiting
    FROM sources s JOIN op_checkpoints c ON c.op=$1 AND c.fingerprint='private-facts:'||s.id||':'||s.incarnation::text
    WHERE ($2::text[] IS NULL OR s.id=ANY($2::text[])) AND jsonb_typeof(c.completed_keys->0->'state'->'facts')='array' ORDER BY s.id`, [CONNECTOR_DB_CURSOR_OP, sourceIds ?? null]);
  return rows.map(row => ({ source_id: row.source_id, waiting: Number(row.waiting) })).filter(row => row.waiting > 0);
}

async function writeList(engine: Exec, sourceId: string, facts: PrivateFact[]): Promise<void> {
  const key = await listKey(engine, sourceId);
  if (key) await writeConnectorDbCursor(engine, key, { facts });
}

/** Adds facts to the list, in the transaction that makes them private, so a sync that dies right after it still strikes them later. */
export async function addPrivateFacts(tx: Exec, sourceId: string, facts: PrivateFact[]): Promise<void> {
  if (!facts.length) return;
  const known = await privateFactsStillStated(tx, sourceId);
  const ids = new Set(known.map(fact => fact.id));
  await writeList(tx, sourceId, [...known, ...facts.filter(fact => !ids.has(fact.id))]);
}

export const claimKey = (fact: string, source: string | null | undefined) => createHash('sha256').update(`${fact}\u0000${source ?? FENCE_SOURCE_DEFAULT}`).digest('hex');

/** The claims of one page that are private although its table may still say otherwise. */
export async function privateClaimsOnPage(engine: Exec, sourceId: string, page: string): Promise<Set<string>> {
  return new Set((await privateFactsStillStated(engine, sourceId)).filter(fact => fact.page === page).map(fact => fact.claim));
}

/** A maintenance write of the connector sync: under its lease, keeping the stored trust of pages and facts. */
export async function connectorMaintenanceWrite(engine: BrainEngine, sourceId: string, managed: SourceLease | null, write: (tx: BrainEngine) => Promise<void>): Promise<void> {
  const attribution = await maintenanceAttribution(engine);
  await engine.transaction(async tx => {
    await managed?.assertLease(tx);
    const run = () => withTrustKeep(tx, ['pages', 'facts'], () => write(tx));
    return managed ? withCoordinatedWrite(tx, [sourceId], run, attribution) : withWriteAttribution(tx, attribution, run);
  });
}

const READABLE = "COALESCE(frontmatter->>'visibility','')<>'private'";
/** Not private by the page's own source: a page that is only withheld counts. */
export const OPEN_AT_SOURCE = `COALESCE(frontmatter->>'${WITHHELD_KEY}',frontmatter->>'visibility','')<>'private'`;
const OBJECT = "CASE WHEN jsonb_typeof(frontmatter)='object' THEN frontmatter ELSE '{}'::jsonb END";
type PageTx = Exec & Pick<BrainEngine, 'lockPageKeys'>;

/** Updates only the frontmatter of pages. The text is unchanged, so the owner's search still finds a page it found before. */
async function setFrontmatter(tx: Exec, rows: Array<{ id: number; searchable: boolean }>, frontmatter: string): Promise<void> {
  if (!rows.length) return;
  await tx.executeRaw(`UPDATE pages SET frontmatter=${frontmatter} WHERE id=ANY($1::int[])`, [rows.map(row => row.id)]);
  const searchable = rows.filter(row => row.searchable).map(row => row.id);
  if (searchable.length) await tx.executeRaw('UPDATE pages SET text_projection_revision=knowledge_revision WHERE id=ANY($1::int[])', [searchable]);
}

/** Takes pages away from every reader but the owner, deleted ones too. Returns the pages it changed. */
async function takeAway(tx: PageTx, sourceId: string, slugs: string[], which: string, frontmatter: string): Promise<string[]> {
  await tx.lockPageKeys(slugs.map(slug => ({ sourceId, slug })));
  const rows = await tx.executeRaw<{ id: number; slug: string; searchable: boolean }>(
    `SELECT id,slug,(text_projection_revision=knowledge_revision) IS TRUE AS searchable FROM pages WHERE source_id=$1 AND slug=ANY($2::text[]) AND (${which}) FOR UPDATE`, [sourceId, slugs]);
  await setFrontmatter(tx, rows, frontmatter);
  return rows.map(row => row.slug);
}

/** The pages' own source turned private: they wait for their private copy. A withheld one stays withheld as well. */
export const makePagesPrivate = (tx: PageTx, sourceId: string, slugs: string[]) => takeAway(tx, sourceId, slugs, OPEN_AT_SOURCE,
  `${OBJECT} || jsonb_build_object('visibility','private','${PRIVATE_PENDING_KEY}',COALESCE(frontmatter->>'${WITHHELD_KEY}',frontmatter->>'visibility',''))
    || CASE WHEN frontmatter ? '${WITHHELD_KEY}' THEN '{"${WITHHELD_KEY}":"private"}'::jsonb ELSE '{}'::jsonb END`);

/** The pages state a fact from a source that is private now. One that is private already is withheld too, since its own source may open it before that is settled. */
export const withholdPages = (tx: PageTx, sourceId: string, slugs: string[]) => takeAway(tx, sourceId, slugs, `NOT (${OBJECT}) ? '${WITHHELD_KEY}'`,
  `${OBJECT} || jsonb_build_object('visibility','private','${WITHHELD_KEY}',COALESCE(frontmatter->>'visibility',''))`);

/** Gives the source's withheld pages back their own visibility, except those that still state a listed fact. */
async function releasePages(tx: PageTx, sourceId: string, stillStating: string[]): Promise<void> {
  const held = await tx.executeRaw<{ slug: string }>(`SELECT slug FROM pages WHERE source_id=$1 AND frontmatter ? '${WITHHELD_KEY}' AND slug<>ALL($2::text[]) ORDER BY slug`, [sourceId, stillStating]);
  if (!held.length) return;
  await tx.lockPageKeys(held.map(({ slug }) => ({ sourceId, slug })));
  const rows = await tx.executeRaw<{ id: number; searchable: boolean }>(`SELECT id,(text_projection_revision=knowledge_revision) IS TRUE AS searchable FROM pages
    WHERE source_id=$1 AND slug=ANY($2::text[]) AND frontmatter ? '${WITHHELD_KEY}' FOR UPDATE`, [sourceId, held.map(({ slug }) => slug)]);
  await setFrontmatter(tx, rows, filedFrontmatterSql('frontmatter'));
}

/** Earlier versions of a page that state one of the claims are private from now on, as is every version stored in pieces, which is not read here. */
async function makeVersionsPrivate(tx: Exec, sourceId: string, slug: string, claims: Set<string>): Promise<void> {
  const versions = await tx.executeRaw<{ id: number }>(`SELECT v.id FROM page_versions v JOIN pages p ON p.id=v.page_id
    WHERE p.source_id=$1 AND p.slug=$2 AND ${READABLE.replace('frontmatter', 'v.frontmatter')} ORDER BY v.id`, [sourceId, slug]);
  const stating: number[] = [];
  for (const { id } of versions) {
    const [version] = await tx.executeRaw<{ compiled_truth: string | null; timeline: string | null; pieces: boolean }>(
      "SELECT compiled_truth,timeline,(body_storage='segmented') IS TRUE AS pieces FROM page_versions WHERE id=$1", [id]);
    if (version && (version.pieces || [...claimsStatedIn([version.compiled_truth ?? '', version.timeline ?? ''])].some(claim => claims.has(claim)))) stating.push(id);
  }
  if (stating.length) await tx.executeRaw(`UPDATE page_versions SET frontmatter=${OBJECT} || '{"visibility":"private"}'::jsonb WHERE id=ANY($1::int[])`, [stating]);
}

/** How many pages of each source only the owner reads for now, for doctor. */
export async function countWithheldPages(engine: Exec, sourceIds?: string[]): Promise<Array<{ source_id: string; pages: number }>> {
  const rows = await engine.executeRaw<{ source_id: string; pages: number | string }>(`SELECT source_id,count(*) AS pages FROM pages
    WHERE frontmatter->>'${WITHHELD_KEY}'<>'private' AND deleted_at IS NULL AND ($1::text[] IS NULL OR source_id=ANY($1::text[])) GROUP BY source_id ORDER BY source_id`, [sourceIds ?? null]);
  return rows.map(row => ({ source_id: row.source_id, pages: Number(row.pages) }));
}

/** Takes facts away from every reader but the owner, inside a connector maintenance write. A purged one that a page states is expired; that page is withheld, and the row goes when it is done. */
export async function makeFactsPrivate(tx: Exec, ids: number[]): Promise<void> {
  if (!ids.length) return;
  await tx.executeRaw(`DELETE FROM facts WHERE id=ANY($1::bigint[]) AND visibility<>'private' AND row_num IS NULL AND ${PURGED_PRIVATE}`, [ids]);
  await tx.executeRaw(`UPDATE facts SET expired_at=now()
    WHERE id=ANY($1::bigint[]) AND expired_at IS NULL AND visibility<>'private' AND ${PURGED_PRIVATE}`, [ids]);
  await tx.executeRaw(`UPDATE facts SET visibility='private' WHERE id=ANY($1::bigint[]) AND visibility<>'private' AND NOT ${PURGED_PRIVATE}`, [ids]);
}

type Row = FactRow & { fact: string; source: string | null };

/** The claims these texts state to a page's readers. A struck row that is not private is still readable. */
const claimsStatedIn = (bodies: string[]) => new Set(bodies.flatMap(body => parseFactsFence(body).facts
  .filter(fact => fact.active || fact.visibility !== 'private').map(fact => claimKey(fact.claim, fact.source))));

/**
 * The claims a page still states to its readers in the database and, without managed writes, in its file. `edited`: that file differs
 * from the stored page, so nothing may be struck in it now. `claims` is null for a deleted page and one too long to read.
 */
async function statedOn(engine: BrainEngine, sourceId: string, slug: string, managed: boolean): Promise<{ claims: Set<string> | null; edited: boolean; deleted: boolean }> {
  const page = await materializedPage(engine, await engine.getPage(slug, { sourceId, includeDeleted: true }));
  if (page && (page.deleted_at || segmentedOverCeiling(page))) return { claims: null, edited: false, deleted: !!page.deleted_at };
  const bodies = page ? [page.compiled_truth ?? '', page.timeline ?? ''] : [];
  let edited = false;
  if (!managed) {
    const target = await resolvePageWriteTarget(engine, slug, sourceId);
    if (target.ok && existsSync(target.filePath)) {
      const file = readFileSync(target.filePath, 'utf8');
      bodies.push(file);
      const stored = page && isSegmentedPage(page) ? page : await readStoredBody(engine, sourceId, slug);
      edited = stored ? !fileBodyMatchesStored(file, slug, stored) : page !== null;
    }
  }
  return { claims: claimsStatedIn(bodies), edited, deleted: false };
}

/** A page saved again under another name brings its facts along as new rows with the same claim and context: they are listed too, and that page is withheld. */
async function listCopies(engine: BrainEngine, sourceId: string, managed: SourceLease | null): Promise<void> {
  const listed = await privateFactsStillStated(engine, sourceId);
  if (!listed.length) return;
  const copies = await engine.executeRaw<{ id: number | string; page: string; fact: string; source: string | null; copy: string }>(`SELECT id,source_markdown_slug AS page,fact,source,${COPY_SQL} AS copy FROM facts
    WHERE source_id=$1 AND NOT id=ANY($2::bigint[]) AND row_num IS NOT NULL AND source_markdown_slug IS NOT NULL AND visibility<>'private' AND ${COPY_SQL}=ANY($3::text[]) ORDER BY id`,
    [sourceId, listed.map(fact => fact.id), listed.map(fact => fact.copy)]);
  if (!copies.length) return;
  await connectorMaintenanceWrite(engine, sourceId, managed, async tx => {
    await withholdPages(tx, sourceId, [...new Set(copies.map(copy => copy.page))]);
    await makeFactsPrivate(tx, copies.map(copy => Number(copy.id)));
    await addPrivateFacts(tx, sourceId, copies.map(({ id, page, copy, ...row }) => ({ id: Number(id), page, claim: claimKey(row.fact, row.source), copy })));
  });
}

/**
 * Strikes the listed facts (only `ids` when given) on the pages that state them; what still stands stays on the list.
 * Returns how many were retired.
 */
export async function retirePrivateFacts(engine: BrainEngine, sourceId: string, managed: SourceLease | null, ids?: number[]): Promise<number> {
  if (!ids) await listCopies(engine, sourceId, managed);
  const listed = (await privateFactsStillStated(engine, sourceId)).filter(fact => !ids || ids.includes(fact.id));
  if (!listed.length) return 0;
  const rows = await engine.executeRaw<Row>(`SELECT id,row_num,source_markdown_slug,entity_slug,fact,source FROM facts
    WHERE source_id=$1 AND (source_markdown_slug=ANY($2::text[]) OR id=ANY($3::bigint[])) ORDER BY id`, [sourceId, [...new Set(listed.map(fact => fact.page))], listed.map(fact => fact.id)]);
  let retired = 0;
  const settled = new Set<number>();
  const cleared = new Map<string, Set<string>>();
  for (const page of new Set(listed.map(fact => fact.page))) {
    const entries = listed.filter(fact => fact.page === page);
    const here = rows.filter(row => entries.some(fact => fact.id === Number(row.id) || row.source_markdown_slug === page && fact.claim === claimKey(row.fact, row.source)));
    let why = 'its file has an edit that is not in the brain yet';
    let struck = false;
    try {
      const before = await statedOn(engine, sourceId, page, !!managed);
      const stated = entries.some(fact => before.claims?.has(fact.claim) ?? !before.deleted);
      const targets = here.filter(row => row.row_num !== null && (before.claims?.has(claimKey(row.fact, row.source)) ?? !before.deleted));
      await connectorMaintenanceWrite(engine, sourceId, managed, async tx => {
        if (stated) await withholdPages(tx, sourceId, [page]);
        await makeFactsPrivate(tx, here.map(row => Number(row.id)));
      });
      if (targets.length && !before.edited) {
        const result = await retireFactRows(engine, targets, { sourceId, reason: PRIVATE_REASON, managed: !!managed, makePrivate: true });
        retired += result.retired;
        struck = result.failed + result.held === 0;
        why = 'the write has not finished';
      }
    } catch (error) {
      if (runScoped(error)) throw error;
      why = (error as Error).message;
    }
    const after = await statedOn(engine, sourceId, page, !!managed);
    for (const fact of entries) {
      if (after.claims ? after.claims.has(fact.claim) : !struck) continue;
      settled.add(fact.id);
      cleared.set(page, (cleared.get(page) ?? new Set()).add(fact.claim));
    }
    const left = entries.filter(fact => !settled.has(fact.id)).length;
    if (left && !after.deleted) process.stderr.write(`[connectors] ${sourceId}: ${page} still states ${left} fact(s) from a source that is private now: ${why}. Only the owner can read the page until then. Every sync tries again.\n`);
  }
  if (settled.size) {
    await connectorMaintenanceWrite(engine, sourceId, managed, async tx => {
      const left = (await privateFactsStillStated(tx, sourceId)).filter(fact => !settled.has(fact.id));
      await writeList(tx, sourceId, left);
      for (const [page, claims] of cleared) {
        await makeVersionsPrivate(tx, sourceId, page, claims);
        const gone = rows.filter(row => settled.has(Number(row.id)) || row.source_markdown_slug === page && claims.has(claimKey(row.fact, row.source))).map(row => Number(row.id));
        await tx.executeRaw(`DELETE FROM facts WHERE source_id=$1 AND id=ANY($2::bigint[]) AND visibility<>'private' AND ${PURGED_PRIVATE}`, [sourceId, gone]);
      }
      await releasePages(tx, sourceId, left.map(fact => fact.page));
    });
  }
  return retired;
}
