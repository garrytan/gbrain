/**
 * Monotonic in-process counter bumped on fact withdrawal and fact purge commits.
 * Partitioned into ephemeral same-turn memory caches so a withdrawn or purged
 * claim is never replayed within the same turn or process. Zero imports so
 * engine-free context hooks can read it cheaply on every turn.
 */

let withdrawalVersion = 0;

export function currentWithdrawalVersion(): number {
  return withdrawalVersion;
}

export function bumpWithdrawalVersion(): number {
  withdrawalVersion += 1;
  return withdrawalVersion;
}
