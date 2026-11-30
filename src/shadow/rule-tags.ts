/**
 * Shadow rule tags: a manual reset of shadow evidence when a comparison RULE changes and no adapter file does.
 *
 * The adapter identity (adapter-identity.ts) already changes by itself with any byte of the adapter source. Some changes
 * alter what counts as evidence without touching the adapter: which writes are compared, what a follower must cover,
 * when a read is comparable. Old evidence was gathered under the old rule and must stop counting. To do that, change the
 * tag of the area whose rule changed. The tags are hashed into the adapter identity, so a new tag opens a new evidence
 * epoch, and every count and the shadow-day clock start over.
 *
 * Rules for editing:
 * - Change only the tag of the area you changed, to a new short name for your change (for example 'write-order-check').
 *   Never reuse an earlier tag of that area, and never use a counter: two branches that both write 2 would merge with no
 *   conflict and silently share one epoch.
 * - Keep each tag on its own line with the comment line above it, so two branches that change different areas merge with
 *   no conflict (test/shadow-adapter-identity.test.ts checks that).
 * - A new area gets its own commented line at the end, with the tag of the change that adds it (never 'base').
 * - Code the adapter calls but that is not an adapter file does not move the identity by itself. The main case is
 *   `rowToSearchResult` in src/core/utils.ts, which shapes every keyword search row (score and fields) the shadow compares.
 *   When you change what such a shared mapper returns for a shadow read, change the tag of the area it feeds ('search' for it).
 */
export const SHADOW_RULE_TAGS: Readonly<Record<string, string>> = {
  // Read compares: which reads are compared, and when a read counts as comparable.
  reads: 'base',

  // Search compares: trigram, keyword and vector recall scoring.
  search: 'base',

  // Write compares: which primary writes are sampled and replayed, and what a match means.
  write_compare: 'base',

  // Follower: what the follower must cover before its state counts.
  follower: 'base',

  // Seed and reconcile: what a seeded or reconciled store must hold before its evidence counts.
  seed_reconcile: 'base',

  // Privacy compares: owner-only, withdrawal and folder-rule checks.
  privacy: 'base',
};
