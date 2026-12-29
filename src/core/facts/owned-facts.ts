/**
 * #13276: once a person confirmed a fact, purging a page it was read from does not take it. Only `gbrain forget`, or a
 * purge of the page the fact is filed on, does.
 */
import type { BrainEngine } from '../engine.ts';
import { withEngineScope } from '../engine-scope.ts';
import { recordSchemaVersionIfKnown, schemaVersionSeen } from '../migrate-pending.ts';
import { privatePagesFilterFragment, withoutCallerAccess } from '../search/private-visibility.ts';
import { isOwnerHeld, ownerHeldSql } from '../trust/tier.ts';
import type { DerivedRow } from './derivation-inputs.ts';
import { PAGE_EXTRACTION_SOURCE_LIST, readFromPageAloneSql } from './gone-page-facts.ts';
import { keepFactsPrivate } from './gone-page-readers.ts';
import { CONVERSATION_FACTS_SOURCE_PREFIX } from './audit-sources.ts';

export interface PurgedPageRef { id: number; source_id: string; slug: string }
export interface KeptFact { id: number; page: string | null; fact: string }

/** Whether an extraction read the fact from a page and nobody confirmed it: the next change, deletion or purge of that page may take it back. */
export const readFromPageText = (fact: { source?: string | null; trust_tier?: string | null } | null): boolean =>
  ((PAGE_EXTRACTION_SOURCE_LIST as readonly unknown[]).includes(fact?.source) || fact?.source?.startsWith(CONVERSATION_FACTS_SOURCE_PREFIX) === true) && !isOwnerHeld(fact!.trust_tier);

/** A purge takes the facts filed on the page, and those about it that no page holds. */
const LEFT_BEHIND = `(f.source_id<>$2 OR COALESCE(f.source_markdown_slug,f.entity_slug) IS DISTINCT FROM $3)`;

/** Whether everyone who may read the source may read what comes from this page, by every rule a read applies. A deleted page counts; one that is gone is not open. */
export async function openToAll(db: BrainEngine, sourceId: string, slug: string): Promise<boolean> {
  if (schemaVersionSeen(db) === undefined) await recordSchemaVersionIfKnown(db);
  const open = withEngineScope(db, () => withoutCallerAccess(() => privatePagesFilterFragment('p', true)));
  return (await db.executeRaw(`SELECT 1 FROM pages p WHERE p.source_id=$1 AND p.slug=$2 AND (${open}) LIMIT 1`, [sourceId, slug])).length > 0;
}

/**
 * Inside a purge: `rows` without the active facts a person confirmed, and those facts, with the confirmed ones extracted
 * from the page and filed nowhere. Locks every fact first, so a confirmation either counts here or waits for the purge.
 * A public fact read from a page that not everyone may read is not kept: while the page exists its rules hide it too.
 * `open`: a caller that decides by itself which public facts stay. `retention`: a struck fact that the person's own fact with the same words replaced stays too. The retention purge may
 * not be able to write the page's file, and a row left in the file alone would have the next write to the page refused.
 */
export async function keepOwnedFacts(tx: BrainEngine, page: PurgedPageRef, rows: readonly DerivedRow[], opts: { retention?: boolean; open?: boolean } = {}): Promise<{ rows: DerivedRow[]; kept: number[] }> {
  const ids = rows.filter(r => r.table === 'facts' && /^\d+$/.test(r.id)).map(r => Number(r.id));
  const facts = await tx.executeRaw<{ id: number; trust_tier: string | null; visibility: string }>(`SELECT f.id,f.trust_tier,f.visibility FROM facts f
    WHERE (f.id=ANY($1::bigint[]) OR f.source_id=$2 AND ${readFromPageAloneSql('f', '$3')}) AND f.expired_at IS NULL AND ${LEFT_BEHIND} ORDER BY f.id FOR UPDATE`, [ids, page.source_id, page.slug]);
  const confirmed = facts.filter(f => isOwnerHeld(f.trust_tier));
  const closed = confirmed.some(f => f.visibility === 'world') && !(opts.open ?? await openToAll(tx, page.source_id, page.slug));
  const owned = confirmed.filter(f => !closed || f.visibility !== 'world');
  const wide = confirmed.filter(f => !owned.includes(f)).map(f => String(Number(f.id)));
  const kept = new Set(owned.map(f => String(Number(f.id))));
  const replaced = !opts.retention || !ids.length ? [] : await tx.executeRaw<{ id: number }>(`SELECT f.id FROM facts f JOIN facts own ON own.id=f.superseded_by AND own.source_id=f.source_id
    WHERE f.id=ANY($1::bigint[]) AND f.expired_at IS NOT NULL AND f.row_num IS NOT NULL AND own.expired_at IS NULL AND own.visibility=f.visibility AND gbrain_fact_fingerprint(own.fact)=gbrain_fact_fingerprint(f.fact)
      AND NOT (own.source=ANY($2::text[])) AND NOT starts_with(own.source,$3) AND ${LEFT_BEHIND.replaceAll('$2', '$4').replaceAll('$3', '$5')}`, [ids, [...PAGE_EXTRACTION_SOURCE_LIST], CONVERSATION_FACTS_SOURCE_PREFIX, page.source_id, page.slug]);
  const staying = new Set([...kept, ...replaced.map(f => String(Number(f.id)))]);
  const known = new Set(rows.flatMap(r => r.table === 'facts' ? [r.id] : []));
  return { rows: [...rows.filter(r => r.table !== 'facts' || !staying.has(r.id)), ...wide.filter(id => !known.has(id)).map(id => ({ table: 'facts' as const, id, depth: 1 }))], kept: [...kept].map(Number) };
}

/** The facts a purge kept that this caller may read, for its receipt. */
export async function describeKeptFacts(engine: BrainEngine, ids: readonly number[], remote: boolean | undefined): Promise<KeptFact[]> {
  if (!ids.length) return [];
  const { privateFactFilterForReader, resolveExcludePrivatePages, worldOnlyFacts } = await import('../search/private-visibility.ts');
  const { projectionEligibleSql } = await import('../eligibility/sql.ts');
  const hidePrivate = await resolveExcludePrivatePages(engine, remote);
  const rows = await engine.executeRaw<{ id: number; page: string | null; fact: string }>(`SELECT facts.id,facts.source_markdown_slug AS page,facts.fact FROM facts
    WHERE facts.id=ANY($1::bigint[]) AND facts.expired_at IS NULL AND ${projectionEligibleSql('facts', 'facts', undefined)}
      ${worldOnlyFacts(remote) ? "AND facts.visibility='world'" : ''} ${hidePrivate ? `AND ${privateFactFilterForReader('facts')}` : ''} ORDER BY facts.id`, [[...ids]]);
  return rows.map(r => ({ id: Number(r.id), page: r.page, fact: r.fact }));
}

/** A fact a page purge kept, as the purge record names it for a later restore: never its text. */
export interface KeptFactRecord { id: number; fact_hash: string; private?: true }

export async function keptFactRecords(tx: Pick<BrainEngine, 'executeRaw'>, ids: readonly number[]): Promise<KeptFactRecord[]> {
  if (!ids.length) return [];
  return (await tx.executeRaw<{ id: number; fact_hash: string; visibility: string }>('SELECT id,gbrain_fact_fingerprint(fact) AS fact_hash,visibility FROM facts WHERE id=ANY($1::bigint[]) ORDER BY id', [[...ids]])).map(keptRecord);
}

const keptRecord = (f: { id: number; fact_hash: string; visibility: string }): KeptFactRecord => ({ id: Number(f.id), fact_hash: f.fact_hash, ...(f.visibility === 'world' ? {} : { private: true as const }) });

/** The same from a database read before a restore: every confirmed fact it holds, or undefined when it is older than trust tiers. */
export async function keptFactsOfDatabase(db: Pick<BrainEngine, 'executeRaw'>): Promise<KeptFactRecord[] | undefined> {
  const [tiered] = await db.executeRaw("SELECT 1 FROM information_schema.columns WHERE table_name='facts' AND column_name='trust_tier' LIMIT 1");
  return tiered ? (await db.executeRaw<{ id: number; fact_hash: string; visibility: string }>(`SELECT f.id,gbrain_fact_fingerprint(f.fact) AS fact_hash,f.visibility FROM facts f WHERE f.expired_at IS NULL AND ${ownerHeldSql('f')} ORDER BY f.id`)).map(keptRecord) : undefined;
}

/** Before a restore replays its purges: a fact confirmed after the backup counts as confirmed, because the purge kept it for that. */
export async function confirmKeptFacts(tx: BrainEngine, kept: readonly KeptFactRecord[]): Promise<void> {
  if (!kept.length) return;
  const rows = await tx.executeRaw<{ id: number; source_id: string }>(`SELECT f.id,f.source_id FROM facts f JOIN jsonb_to_recordset($1::text::jsonb) AS k(id bigint,fact_hash text) ON k.id=f.id
    WHERE f.expired_at IS NULL AND gbrain_fact_fingerprint(f.fact)=k.fact_hash AND NOT ${ownerHeldSql('f')} ORDER BY f.id`, [JSON.stringify(kept)]);
  if (!rows.length) return;
  const { withTrustPromotion } = await import('../persistence/context.ts');
  await allowWrites(tx, rows.map(r => r.source_id));
  for (const row of rows) await withTrustPromotion(tx, 'user_confirmed', () => tx.setRowTrustTier('facts', Number(row.id), 'user_confirmed', JSON.stringify({ tier: 'user_confirmed', at: new Date().toISOString(), cause: 'restore_replay' })));
}

const allowWrites = (tx: BrainEngine, sourceIds: readonly string[]) => tx.executeRaw("SELECT set_config('gbrain.write_sources',$1,true)", [JSON.stringify([...new Set(sourceIds)])]);

/**
 * keepOwnedFacts when a restore replays the purge. The backup can be older than the page's access rules or the fact's own
 * visibility, so a public fact stays only when the purge recorded that it kept it public. A private one also stays when
 * the record names neither it nor its claim. `shared`: the ones that stay public.
 * When the purge found the page not open to everyone, it may have made the fact private itself, so such a public one stays and becomes private here too.
 */
export async function keepOwnedFactsInReplay(tx: BrainEngine, page: PurgedPageRef, rows: readonly DerivedRow[],
  purge: { kept?: readonly KeptFactRecord[]; facts: ReadonlyArray<{ fact_hash: string; subject: string }>; closed?: true }): Promise<{ rows: DerivedRow[]; kept: number; shared: number[] }> {
  const found = await keepOwnedFacts(tx, page, rows, { open: true });
  if (!found.kept.length) return { rows: found.rows, kept: 0, shared: [] };
  const named = new Map((purge.kept ?? []).map(k => [Number(k.id), k]));
  const facts = await tx.executeRaw<{ id: number; visibility: string; fact_hash: string; entity_slug: string | null; source_markdown_slug: string | null }>(`SELECT id,visibility,gbrain_fact_fingerprint(fact) AS fact_hash,entity_slug,source_markdown_slug
    FROM facts WHERE id=ANY($1::bigint[]) ORDER BY id`, [found.kept]);
  const madePrivate = facts.filter(f => { const record = named.get(Number(f.id)); return f.visibility === 'world' && record?.fact_hash === f.fact_hash && record.private; }).map(f => Number(f.id));
  const wide = new Set(purge.closed ? await keepFactsPrivate(tx, page.id, madePrivate) : madePrivate);
  const gone = facts.filter(f => {
    const record = named.get(Number(f.id));
    if (record?.fact_hash === f.fact_hash) return wide.has(Number(f.id));
    return f.visibility === 'world' || purge.facts.some(p => p.fact_hash === f.fact_hash && ['*', f.entity_slug, f.source_markdown_slug].includes(p.subject));
  }).map(f => String(Number(f.id)));
  return { rows: [...found.rows, ...gone.map(id => rows.find(r => r.table === 'facts' && r.id === id) ?? { table: 'facts' as const, id, depth: 1 })], kept: facts.length - gone.length,
    shared: purge.closed ? [] : facts.filter(f => f.visibility === 'world' && !gone.includes(String(Number(f.id)))).map(f => Number(f.id)) };
}
