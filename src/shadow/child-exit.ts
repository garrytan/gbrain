/**
 * What a shadow child and its supervisor agree on without a pipe or a file: how the child ends when it gives up on opening its Rust store.
 * Kept apart from child.ts (large, loaded lazily) so the supervisor can read it.
 */

/** How long the child lets the Rust store open (a repair of a large store runs for hours) before it gives up. */
export const SHADOW_CHILD_OPEN_DEADLINE_MS = 4 * 60 * 60_000;

/**
 * The reserved exit status of a child that gave up on opening its store (BSD `EX_TEMPFAIL`; no other path of the child exits with it).
 * The supervisor reads it in `onExit`: it disables mirroring with `store_open_timeout` and does not start a replacement.
 */
export const SHADOW_CHILD_EXIT_OPEN_TIMEOUT = 75;
