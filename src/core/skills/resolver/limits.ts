/**
 * The turn input's bounds, the warm turn deadline and the match-strength
 * order, shared by the resolver (resolve.ts), the lane's config keys
 * (config.ts), the hook lane (hook-lane.ts) and the generated OpenClaw and
 * Pi plugins without loading the ranker. Leaf module.
 */
export const TOP_K_DEFAULT = 5;
export const TOP_K_MAX = 8;
export const EXCLUDE_MAX = 1024;
/** top_gate's upper bound; 0 turns the gate off. */
export const TOP_GATE_MAX = 100;
/**
 * The gate a turn gets when it sets no top_gate: chosen on harness-evals
 * set P's dev half and checked on its held-out half (docs/guides/skill-resolver.md#top_gate-the-no-skill-gate-on-by-default).
 */
export const TOP_GATE_DEFAULT = 0.6;

/** How long a turn waits for its suggestions once the worker is warm (hook lane, OpenClaw plugin, Pi extension). */
export const WARM_DEADLINE_MS = 50;
/** Catalogs holding more skills than this in all get LARGE_CATALOG_DEADLINE_MS: reading and ranking an index that size runs past 50 ms under routine load on a healthy worker. */
export const LARGE_CATALOG_SKILLS = 500;
export const LARGE_CATALOG_DEADLINE_MS = 100;

/** The warm deadline for a turn over catalogs holding `skills` skills in all; an unknown count (0) keeps the tight one. */
export function warmDeadlineMs(skills: number): number {
  return skills > LARGE_CATALOG_SKILLS ? LARGE_CATALOG_DEADLINE_MS : WARM_DEADLINE_MS;
}

/** The strongest way a suggestion matched the turn: named in it, picked by the model picker (router.ts), then by field, then by meaning alone (its vector, vectors.ts). A body-only match is the weakest. */
export type MatchStrength = 'named' | 'picked' | 'name' | 'triggers' | 'routing' | 'description' | 'vector' | 'body';
export const STRENGTH_FIELDS = ['name', 'triggers', 'routing', 'description', 'body'] as const;
/** Strongest first. */
export const MATCH_STRENGTHS: readonly MatchStrength[] = ['named', 'picked', 'name', 'triggers', 'routing', 'description', 'vector', 'body'];
