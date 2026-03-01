# YSM Embedding Pipeline: Why We Switched from LLM Clustering

**PR:** #281 · **Date:** March 2026 · **Status:** Shipped

## Problem

"You Should Meet" (YSM) clusters confirmed event attendees into introduction groups of ~8 people, then generates warm intros and talking points for each group.

The original pipeline used a single Sonnet call to do everything: define group themes, assign user IDs to groups, and generate talking points — all in one shot. This broke in production:

1. **Scaling failure at 252+ attendees.** The single LLM call exceeded context window stress limits. Profiles for 250 people plus the clustering tool schema pushed past reliable output territory.
2. **Hallucinated user IDs.** The LLM invented user IDs not in the attendee list, or assigned the same person to multiple groups.
3. **Missing attendees.** Some attendees appeared in zero groups — silently dropped.
4. **Iteration-limited rebalancing.** The repair loop capped at `MAX_REBALANCE_ITERATIONS = 50`, which wasn't enough for skewed distributions. Groups stayed oversized or undersized.
5. **No correctness guarantee.** Every output required a validate-repair-retry loop that itself depended on LLM calls to fix LLM mistakes.

## Before: LLM Direct Assignment

```
┌─────────────────────────────────────────────────────────┐
│ Phase 1: CLUSTER (one Sonnet call)                      │
│                                                         │
│  Input: Compact profiles of ALL attendees               │
│  Tool:  CLUSTER_TOOL                                    │
│  LLM returns EVERYTHING:                                │
│    ├─ group names                                       │
│    ├─ connection_theme                                  │
│    ├─ talking_points                                    │
│    └─ user_ids  ← LLM assigns people directly          │
│                                                         │
│  Failure modes:                                         │
│    • Hallucinated IDs (fake user_ids)                   │
│    • Duplicates (same person in multiple groups)        │
│    • Missing attendees (not in any group)               │
│    • Oversized/undersized groups                        │
└───────────────────┬─────────────────────────────────────┘
                    │
┌───────────────────▼─────────────────────────────────────┐
│ VALIDATE + REPAIR (up to 3 LLM retries)                 │
│                                                         │
│  Check for errors → ask LLM to fix → check again        │
│  Fallback: programmatic redistribute                    │
│  Rebalance loop: MAX_REBALANCE_ITERATIONS = 50          │
│    └─ Move worst-fit member to 2nd-best group           │
│    └─ Move best-fit member into undersized group        │
│    └─ Bug: 50 iterations not enough for 250+ people     │
└───────────────────┬─────────────────────────────────────┘
                    │
┌───────────────────▼─────────────────────────────────────┐
│ Phase 2: SUMMARIZE (per-group Sonnet calls)             │
│                                                         │
│  Full profiles for each group's members                 │
│  → taglines + intro summaries                           │
└─────────────────────────────────────────────────────────┘
```

The `CLUSTER_TOOL` schema required `user_ids` in the output — the LLM had to make every clustering decision in a single call. The validate/repair loop tried to fix LLM mistakes with more LLM calls, creating a fragile chain of dependent LLM outputs.

## After: Hybrid LLM + Embedding Pipeline

The key insight: **separate creative work (LLM) from deterministic assignment (algorithm).**

```
┌─────────────────────────────────────────────────────┐
│ Phase 1a: DEFINE THEMES (one Sonnet call)           │
│                                                     │
│  LLM defines group themes only:                     │
│    ├─ group name                                    │
│    ├─ connection_theme                              │
│    └─ description_for_matching  ← for embeddings    │
│  NO user_ids — LLM does only creative work          │
│                                                     │
│  Validate: embed themes, check pairwise cosine      │
│  distance > 0.15. If too similar, ask LLM to        │
│  differentiate (max 3 tries, then use anyway).      │
└──────────────────────┬──────────────────────────────┘
                       │ theme_embeddings passed down
┌──────────────────────▼──────────────────────────────┐
│ Phase 1b: EMBED + ASSIGN (no LLM — 100% algorithm) │
│                                                     │
│  1. Embed all attendee profiles (OpenAI)            │
│  2. Cosine similarity → assign each to nearest      │
│  3. Absorb stragglers (≤3 members) into nearest     │
│  4. Split oversized groups into sub-groups          │
│  5. Drop empty groups                               │
│  6. Persist embeddings to users.profile_embedding   │
└──────────────────────┬──────────────────────────────┘
                       │
┌──────────────────────▼──────────────────────────────┐
│ Phase 2: SUMMARIZE + TALKING POINTS                 │
│  (concurrent per-group Sonnet calls, 5 at a time)   │
│                                                     │
│  Per group: member taglines, intros, talking points │
│  Error resilience: thread exceptions → fallback     │
│  profiles with warnings logged                      │
└─────────────────────────────────────────────────────┘
```

> **Canonical implementation diagram:** See the header comment in
> `app/services/you_should_meet_service.rb` (lines 1–31) for the
> authoritative version with implementation-level detail.

## Decision Matrix

| Criterion | LLM Direct Assignment | Embedding Hybrid |
|-----------|-----------------------|------------------|
| **Scale** | Fails at 250+ attendees | Handles 1000+ deterministically |
| **Correctness** | No guarantee — hallucinated IDs, dupes, missing people | Mathematically guaranteed — every attendee assigned exactly once |
| **Testability** | Hard — clustering is LLM-dependent, can't unit test | Easy — Phase 1b is pure algorithm, LLM phases isolated |
| **LLM cost** | 1 large call + up to 3 repair retries | 1 small theme call + N concurrent summary calls |
| **Code complexity** | 400+ lines of validate/repair/rebalance | 3 clean phases, deterministic balancer concern |
| **Failure recovery** | Crash → Phase 2 skipped entirely | Per-group fallback profiles + warnings logged |

## Key Components

| File | Why it exists |
|------|---------------|
| `app/services/you_should_meet_service.rb` | Orchestrates the 3-phase pipeline; owns Phase 1a (theme definition) and Phase 1b (embed + assign) |
| `app/services/concerns/ysm_group_balancer.rb` | Deterministic absorb→split→drop rebalancing after cosine assignment — shared with eval runner so evals test the same balancing logic |
| `app/services/concerns/ysm_prompts.rb` | Prompt builders shared between production service and eval runner — single source of truth for prompt text |
| `app/services/embedding_service.rb` | OpenAI embedding API wrapper with dual-key fallback — used by YSM, RAG, and news clustering |

## Production Bugs This Fixed

| Bug | Root cause | Fix |
|-----|-----------|-----|
| **Embed count mismatch (16 of 17)** | `embed_batch` removed blank inputs with `.reject(&:blank?)`, breaking array index alignment | Replace blanks with `"empty"` placeholder to preserve positions |
| **Theme validation exhaustion crash** | All 3 validation attempts fail → unhandled nil, crash | Fallback path: compute embeddings on final attempt, return result even if themes are similar |
| **Empty groups catching strays** | Groups with 0 natural assignments (nobody matched their theme) were valid absorption targets | Add `size > 0` guard — empty groups can't receive stragglers |
| **Oversized groups with 252 attendees** | `MAX_REBALANCE_ITERATIONS = 50` too low for skewed distributions | Replaced with deterministic absorb-then-split — no iteration limit needed |
| **Phase 2 thread exception kills batch** | No error handling in threading loop — one group failure crashed all groups | Rescue per thread, build fallback profiles, accumulate warnings |
| **Double-serialized LLM output** | Streaming truncation produced JSON strings instead of arrays in `member_profiles` | `parse_array` helper: passthrough Array, parse String, fallback to `[]` |

## Future Considerations

- Profile embeddings persist to `users.profile_embedding` (HNSW vector index) — reusable for friend recommendations, semantic member search, or pre-computing groups before events.
- The theme similarity threshold (cosine distance < 0.15) was tuned for `text-embedding-3-large`. If the embedding model changes, this threshold may need recalibration.
- The `YsmGroupBalancer` cosine distance math is generic and could be extracted if other features need similar clustering.
