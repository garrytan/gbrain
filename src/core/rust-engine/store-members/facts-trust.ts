/**
 * Group 5 facts members, search relevance and trust reads (src/core/engine-sql/facts-trust.ts), served from the facts store
 * (rust/crates/gbrain-store/src/facts/trust.rs and facts/saved_match.rs). A member not exported here refuses with
 * `engine_capability_missing`.
 *
 * Served: `listFactsForRelevance` (the keyword and entity arms), `countUncomparableFacts`, `matchSavedFacts` and `countDerivedFactTaint`. The pool's trust floor and
 * flagged-fact suppression go to the store, which reads each fact's stamped `trust_tier` and its write-gate receipts. The
 * store answers the rest of the pool's read policy exactly when the world-only rule is the plain `world` one or a
 * widening the store models (fact-visibility.ts), the privacy policy is one the store models (private-provenance.ts),
 * the keyword arm runs in the `english` FTS configuration, and the facts embedding column is `halfvec` (the only column
 * type the store keeps).
 *
 * Served: `matchSavedFacts`, for the one correction cue saved-facts-match.ts sends, under the same rules (a widened
 * `worldOnly` visibility, a private-facts grant, refuses).
 * `listLexicalContestCandidates`, the keyless conflict slot's read of a remember, is served from
 * rust/crates/gbrain-store/src/facts/contest.rs. `listFactsFromQuotedPages` and `listOwnerTierFacts`, the quote reads of
 * search/transcript-quote.ts, are served from rust/crates/gbrain-store/src/facts/quote.rs: the holding page, a backstop's
 * named page or a recorded input page (`derivation_inputs`) marks a fact quoted.
 *
 * `listRestatedPrivateCopies` is served by facts-trust-reads.ts; `readFactForOwnerAction`, `listStandingPreferences` and
 * `countDerivedFactTaint` by facts-trust-owner.ts. The `entity_ended` arm reads the withdrawal ledger through
 * `gbrain_fact_fingerprint`, which no store read joins yet.
 *
 * `readEntityNewestFacts` (search/entity-facts.ts) is served under the same rules: a remote caller reads the private-provenance
 * policy, and a world-only one whose private-facts grant widens the visibility refuses.
 *
 * `matchHeadStems` stems with the store's `english` configuration; another FTS language refuses.
 */
import type { BrainEngine } from '../../engine.ts';
import type { StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
type Row = Record<string, unknown>;
