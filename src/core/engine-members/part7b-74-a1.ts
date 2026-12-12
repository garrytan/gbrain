import type * as sql from '../engine-sql/part7b-74-a1.ts';

/** Part 7b (7.4, group a1): the BrainEngine members this group adds (the previews of the agent-session-facts, captured-facts and facts-rehome repairs). */
export interface Part7b74A1Members {
  /** Active capture-lane facts of the sources attributed to the user or no one, optionally only `ids`, by (source, id). */
  listSessionFactsForClassification(sourceIds: string[], lanes: string[], ids: number[] | null): Promise<sql.SessionFactRow[]>;
  /** Per fact in `ids`: whether an owner twin exists outside `lanes`, and the sessions of its capture-lane twins. */
  listSessionFactTwins(ids: number[], lanes: string[]): Promise<sql.SessionFactTwinRow[]>;
  /** Open `kind: fact` / `holder: self` takes of the sources with the facts consolidated into them, by (source, slug, id). */
  listAgentSessionTakeCandidates(sourceIds: string[], ids: number[] | null, noteMark: string): Promise<sql.AgentSessionTakeCandidateRow[]>;
  /** The named facts of the source that read back as `other`, unexpired and unsuperseded, with their context. */
  listSettledSessionFacts(sourceId: string, ids: number[]): Promise<Array<{ id: number | string; context: string | null }>>;
  /** The named unexpired facts of the source with their claim and fence row number. */
  listFenceRewriteRows(sourceId: string, ids: number[]): Promise<Array<{ id: number | string; fact: string; row_num: number }>>;
  /** The named facts of the source attributed to `other`. */
  listOtherAttributedFactIds(sourceId: string, ids: number[]): Promise<Array<{ id: number | string }>>;
  /** The named takes that read back inactive. */
  listInactiveTakeIds(ids: number[]): Promise<Array<{ id: number | string }>>;
  /** The named facts of the source that read back expired. */
  listExpiredFactIds(sourceId: string, ids: number[]): Promise<Array<{ id: number | string }>>;
  /** Active capture-lane facts of the sources with their fingerprint and `legit_twin`, by (source, id). */
  listCapturedFactsForClassification(sourceIds: string[], lanes: string[], ids: number[] | null): Promise<sql.CapturedFactRow[]>;
  /** Each entity slug of the sources no live page answers for: its database-only fact ids and its fenced count, by (source, slug). */
  listPagelessEntityFacts(sourceIds: string[]): Promise<sql.PagelessEntityRow[]>;
  /** Whether the `from` and `to` pages are live in the source and the database-only fact ids keyed under `from`. */
  readEntityRehomeState(sourceId: string, from: string, to: string): Promise<sql.EntityRehomeState | null>;
  /** The persistence brain id the repair previews hash, or null when the brain has none. */
  readRepairBrainId(): Promise<string | null>;
}
