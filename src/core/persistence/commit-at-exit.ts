/** commit-at-exit.ts — whether this process commits saved pages to Git before it exits (#13794). Import-free: every command loads it. */

let commitsAtExit = false;
/**
 * Set by the CLI for every command but the ones that keep running (serve, jobs, autopilot, mcp) and an agent's hooks,
 * which must be quick: `finishCliTeardown` then has the consumer commit what still waits for Git before it disconnects.
 */
export function markCommitsAtExit(on = true): void { commitsAtExit = on; }
export function doesCommitAtExit(): boolean { return commitsAtExit; }

/** How long that work may take (`commitBeforeExit`). */
export const COMMIT_BEFORE_EXIT_BOUND_MS = 10_000;
/** The longest it holds the command: its work, and the time a stopped git takes to end. */
export const COMMIT_BEFORE_EXIT_CAP_MS = 25_000;
