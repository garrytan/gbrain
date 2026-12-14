/**
 * Part 7b (7.4, group a1): the repair-preview statements of `gbrain repair agent-session-facts`, `captured-facts` and
 * `facts-rehome`, each the statement and binds its caller ran through `executeRaw` on master (pinned by
 * test/part7b-74-a1-master-sql-pin.test.ts).
 */
import type { EngineRawRead } from './cli-reads-ops.ts';

type Ids = Array<{ id: number | string }>;

export interface SessionFactRow {
  id: number | string; source_id: string; source_session: string | null; fact: string; visibility: string; entity_slug: string | null;
  row_num: number | null; source_markdown_slug: string | null; attributed_to: string | null; context: string | null;
}

/** Active capture-lane facts of these sources attributed to the user or no one, optionally only `ids`, by (source, id). */
export function listSessionFactsForClassification(raw: EngineRawRead, sourceIds: string[], lanes: string[], ids: number[] | null): Promise<SessionFactRow[]> {
  return raw<SessionFactRow>(`
    SELECT f.id, f.source_id, f.source_session, f.fact, f.visibility, f.entity_slug, f.row_num, f.source_markdown_slug, f.attributed_to, f.context
      FROM facts f
     WHERE f.source_id=ANY($1::text[]) AND f.source=ANY($2::text[]) AND f.expired_at IS NULL AND f.superseded_by IS NULL
       AND (f.attributed_to IS NULL OR f.attributed_to='user') AND ($3::bigint[] IS NULL OR f.id=ANY($3::bigint[]))
     ORDER BY f.source_id, f.id`, [sourceIds, lanes, ids]);
}

export interface SessionFactTwinRow { id: number | string; owner_twin: boolean; twin_sessions: Array<string | null> | null }

/** For each fact in `ids`: whether an owner twin exists outside the capture `lanes`, and the sessions of its capture-lane twins. */
export function listSessionFactTwins(raw: EngineRawRead, ids: number[], lanes: string[]): Promise<SessionFactTwinRow[]> {
  return raw<SessionFactTwinRow>(`
    SELECT f.id,
           EXISTS (SELECT 1 FROM facts a WHERE a.source_id=f.source_id AND a.visibility IN ('private','world') AND gbrain_fact_fingerprint(a.fact)=gbrain_fact_fingerprint(f.fact)
             AND a.id<>f.id AND a.expired_at IS NULL AND a.superseded_by IS NULL AND a.entity_slug IS NOT DISTINCT FROM f.entity_slug
             AND (a.attributed_to IS NULL OR a.attributed_to='user') AND COALESCE(a.source,'') <> ALL($2::text[])) AS owner_twin,
           ARRAY(SELECT DISTINCT COALESCE(a.source_session,'') FROM facts a WHERE a.source_id=f.source_id AND a.visibility IN ('private','world')
             AND gbrain_fact_fingerprint(a.fact)=gbrain_fact_fingerprint(f.fact) AND a.id<>f.id AND a.expired_at IS NULL AND a.superseded_by IS NULL
             AND a.entity_slug IS NOT DISTINCT FROM f.entity_slug AND (a.attributed_to IS NULL OR a.attributed_to='user') AND a.source=ANY($2::text[])) AS twin_sessions
      FROM facts f
     WHERE f.id=ANY($1::bigint[])`, [ids, lanes]);
}

export interface AgentSessionTakeCandidateRow {
  id: number | string; source_id: string; slug: string; row_num: number | string; claim: string;
  fact_ids: Array<number | string>; user_fact_ids: Array<number | string>; noted: boolean;
}

/** Active, unresolved `kind: fact` / `holder: self` takes of these sources with the facts consolidated into them; `ids` null is every take. */
export function listAgentSessionTakeCandidates(raw: EngineRawRead, sourceIds: string[], ids: number[] | null, noteMark: string): Promise<AgentSessionTakeCandidateRow[]> {
  return raw<AgentSessionTakeCandidateRow>(`
    WITH contributing AS (
      SELECT f.consolidated_into AS take_id, array_agg(f.id ORDER BY f.id) AS fact_ids,
             COALESCE(array_agg(f.id ORDER BY f.id) FILTER (WHERE f.attributed_to IS NULL OR f.attributed_to='user'), '{}'::bigint[]) AS user_fact_ids,
             COALESCE(bool_or(f.attributed_to='other' AND position($3::text in COALESCE(f.context,''))>0), false) AS noted,
             min(f.consolidated_at) AS first_consolidated_at
        FROM facts f
       WHERE f.source_id=ANY($1::text[]) AND f.consolidated_into IS NOT NULL AND ($2::bigint[] IS NULL OR f.consolidated_into=ANY($2::bigint[]))
       GROUP BY f.consolidated_into)
    SELECT t.id, p.source_id, p.slug, t.row_num, t.claim, c.fact_ids, c.user_fact_ids, c.noted
      FROM contributing c JOIN takes t ON t.id=c.take_id JOIN pages p ON p.id=t.page_id
     WHERE p.source_id=ANY($1::text[]) AND t.kind='fact' AND t.holder='self' AND t.active AND t.resolved_at IS NULL
       AND t.created_at >= c.first_consolidated_at - interval '1 second'
     ORDER BY p.source_id, p.slug, t.id`, [sourceIds, ids, noteMark]);
}

/** The named facts of the source that read back as `other`, unexpired and unsuperseded, with their context. */
export function listSettledSessionFacts(raw: EngineRawRead, sourceId: string, ids: number[]): Promise<Array<{ id: number | string; context: string | null }>> {
  return raw<{ id: number | string; context: string | null }>(
    "SELECT id, context FROM facts WHERE source_id=$1 AND id=ANY($2::bigint[]) AND attributed_to='other' AND expired_at IS NULL AND superseded_by IS NULL", [sourceId, ids]);
}

/** The named unexpired facts of the source with the claim and fence row number a fenced rewrite matches against the page body. */
export function listFenceRewriteRows(raw: EngineRawRead, sourceId: string, ids: number[]): Promise<Array<{ id: number | string; fact: string; row_num: number }>> {
  return raw<{ id: number | string; fact: string; row_num: number }>(
    'SELECT id, fact, row_num FROM facts WHERE source_id=$1 AND id=ANY($2::bigint[]) AND expired_at IS NULL', [sourceId, ids]);
}

/** The named facts of the source attributed to `other`. */
export function listOtherAttributedFactIds(raw: EngineRawRead, sourceId: string, ids: number[]): Promise<Ids> {
  return raw<{ id: number | string }>("SELECT id FROM facts WHERE source_id=$1 AND id=ANY($2::bigint[]) AND attributed_to='other'", [sourceId, ids]);
}

/** The named takes that read back inactive. */
export function listInactiveTakeIds(raw: EngineRawRead, ids: number[]): Promise<Ids> {
  return raw<{ id: number | string }>('SELECT id FROM takes WHERE id=ANY($1::bigint[]) AND active=false', [ids]);
}

/** The named facts of the source that read back expired. */
export function listExpiredFactIds(raw: EngineRawRead, sourceId: string, ids: number[]): Promise<Ids> {
  return raw<{ id: number | string }>('SELECT id FROM facts WHERE source_id=$1 AND id=ANY($2::bigint[]) AND expired_at IS NOT NULL', [sourceId, ids]);
}

export interface CapturedFactRow {
  id: number | string; source_id: string; source: string; source_session: string | null; fact: string; visibility: string;
  entity_slug: string | null; row_num: number | null; source_markdown_slug: string | null; fingerprint: string; legit_twin: boolean;
}

/** Active capture-lane facts of these sources with their fingerprint and whether an other-lane twin exists, by (source, id). */
export function listCapturedFactsForClassification(raw: EngineRawRead, sourceIds: string[], lanes: string[], ids: number[] | null): Promise<CapturedFactRow[]> {
  return raw<CapturedFactRow>(`
    SELECT f.id, f.source_id, f.source, f.source_session, f.fact, f.visibility, f.entity_slug, f.row_num, f.source_markdown_slug,
           gbrain_fact_fingerprint(f.fact) AS fingerprint,
           EXISTS (SELECT 1 FROM facts a WHERE a.source_id=f.source_id AND a.id<>f.id AND a.expired_at IS NULL
             AND a.visibility=f.visibility AND a.entity_slug IS NOT DISTINCT FROM f.entity_slug
             AND gbrain_fact_fingerprint(a.fact)=gbrain_fact_fingerprint(f.fact)
             AND COALESCE(a.source,'') <> ALL($2::text[])) AS legit_twin
      FROM facts f
     WHERE f.source_id=ANY($1::text[]) AND f.source=ANY($2::text[]) AND f.expired_at IS NULL AND f.superseded_by IS NULL
       AND ($3::bigint[] IS NULL OR f.id=ANY($3::bigint[]))
     ORDER BY f.source_id, f.id`, [sourceIds, lanes, ids]);
}

export interface PagelessEntityRow { source_id: string; slug: string; ids: Array<number | string> | null; fenced: number | string }

/** Every `entity_slug` of these sources no live page answers for: its database-only fact ids and fenced count, by (source, slug). */
export function listPagelessEntityFacts(raw: EngineRawRead, sourceIds: string[]): Promise<PagelessEntityRow[]> {
  return raw<PagelessEntityRow>(`
    SELECT f.source_id, f.entity_slug AS slug,
           array_agg(f.id ORDER BY f.id) FILTER (WHERE f.row_num IS NULL) AS ids,
           count(*) FILTER (WHERE f.row_num IS NOT NULL) AS fenced
      FROM facts f
     WHERE f.source_id = ANY($1::text[]) AND f.entity_slug IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL)
     GROUP BY f.source_id, f.entity_slug
     ORDER BY f.source_id, f.entity_slug`, [sourceIds]);
}

export interface EntityRehomeState { from_live: boolean; to_live: boolean; ids: Array<number | string> | null }

/** Whether the `from` and `to` pages are live in the source, and the database-only fact ids keyed under `from`; null when no row answers. */
export async function readEntityRehomeState(raw: EngineRawRead, sourceId: string, from: string, to: string): Promise<EntityRehomeState | null> {
  const [state] = await raw<EntityRehomeState>(`
        SELECT EXISTS (SELECT 1 FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL) AS from_live,
               EXISTS (SELECT 1 FROM pages WHERE source_id = $1 AND slug = $3 AND deleted_at IS NULL) AS to_live,
               (SELECT array_agg(id ORDER BY id) FROM facts WHERE source_id = $1 AND entity_slug = $2 AND row_num IS NULL) AS ids`,
    [sourceId, from, to]);
  return state ?? null;
}

/** The persistence brain id, or null when the brain has none; the callers read a refusal as no id. */
export async function readRepairBrainId(raw: EngineRawRead): Promise<string | null> {
  const [brain] = await raw<{ brain_id: string }>('SELECT brain_id FROM persistence_brain WHERE singleton=1');
  return brain?.brain_id ?? null;
}
