import type { FactKind, FactVisibility } from "../engine.ts";

/**
 * Who asserted a saved fact: the user, the assistant (a recommendation, answer
 * or plan it gave), or a named third party. Never whether the claim is true or
 * was accepted. NULL means attribution is unavailable.
 */
export type FactAttribution = "user" | "assistant" | "other";

/** Input for insertFact. source_id supplied via the ctx arg. */
export interface NewFact {
  embedding_model?: string | null;
  fact: string;
  kind?: FactKind; // default 'fact'
  entity_slug?: string | null;
  visibility?: FactVisibility; // default 'private'
  context?: string | null;
  valid_from?: Date | null; // null or omitted: event date unknown, stored NULL (#10288)
  valid_until?: Date | null;
  /**
   * v0.46 (#3014) — explicit expiry timestamp. When set, the row is
   * inactive: excluded from active views (recall, listFactsByEntity's
   * activeOnly default) and eligible for listSupersessions. The fence
   * mapper stamps this for struck rows (superseded / forgotten /
   * inactive-unrecognized) because no DB derivation from `valid_until`
   * exists — no trigger, sweep, or read-time coalesce populates it.
   * Active-row callers leave it undefined; insertFacts defaults it to NULL.
   */
  expired_at?: Date | null;
  source: string; // 'mcp:put_page' | 'mcp:extract_facts' | 'cli:think' | etc
  source_session?: string | null;
  confidence?: number; // [0,1], default 1.0
  notability?: "high" | "medium" | "low"; // salience filter for extraction gate
  embedding?: Float32Array | null; // pre-computed; if null, insertFact computes via gateway
  /**
   * v0.35.4 (D-CDX-5) — typed-claim fields. Optional. When populated,
   * `gbrain eval trajectory` + `find_trajectory` MCP op consume them for
   * chronological regression detection and drift_score. `claim_metric` is
   * normalized to lowercase snake_case by the extraction layer before
   * this method sees it; the engine stores verbatim.
   */
  claim_metric?: string | null;
  claim_value?: number | null;
  claim_unit?: string | null;
  claim_period?: string | null;
  /**
   * v0.40.2.0 — event-shaped row marker ('meeting', 'job_change',
   * 'location_change', etc). Mutually informational with `claim_metric`:
   * a row can have either, both, or neither. Persisted into
   * `facts.event_type` (migration v89). Existing callers don't need to
   * set this — leaving it undefined preserves pre-v0.40 behavior.
   */
  event_type?: string | null;
  /** Speaker attribution (migration v215). Undefined/null → NULL (unavailable). */
  attributed_to?: FactAttribution | null;
  /** GBRA-574 B2: the slot (facts/slots.ts), conversation extractor only; insertFacts adds value_hash and dim_status 'active'. */
  dimension?: string | null;
  value?: string | null;
}
