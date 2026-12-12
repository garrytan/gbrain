/** Part 8 (8.2 Rust engine search, embeddings, slot history and eval harness): the BrainEngine members this area adds. */
import type { ForgetTargetRow, ForgetTargetSpec, LinkedFactCopiesSpec, LinkedFactCopy, OwnerReachSpec } from '../engine.ts';

export interface Part882Members {
  /** The stored tier of a world fact of the source a remote forget targets, under the remote provenance floor with `remoteFloor`; null when none. */
  readRemoteForgetTier(spec: { factId: number; sourceId: string; remoteFloor: boolean }): Promise<string | null>;
  /** The fact a forget names under the caller's visibility (ForgetTargetSpec); null when the caller does not see it. */
  readForgetTarget(spec: ForgetTargetSpec): Promise<ForgetTargetRow | null>;
  /** Whether one fact of a source names an unbacked entity (a name key with no live page). */
  isFactEntityUnbacked(id: number, sourceId: string): Promise<boolean>;
  /** The active copies of a fact's claim on other entities a forget would also withdraw, by id, at most five (LinkedFactCopiesSpec). */
  readLinkedFactCopies(spec: LinkedFactCopiesSpec): Promise<LinkedFactCopy[]>;
  /** Whether an active copy of a fact's claim the forget would reach fails the remote provenance floor. */
  hasHiddenFactCopy(spec: { id: number; sourceId: string }): Promise<boolean>;
  /** Whether the brain owner's own credential reaches a fact: no owned memory page, and its pages pass the owner's read rule. */
  ownerReachesFact(spec: OwnerReachSpec): Promise<boolean>;
  /** The newest captured queries, at most `limit`. Reads eval_candidates. */
  listEvalCandidateQueries(limit: number): Promise<string[]>;
}
