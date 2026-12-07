/**
 * Monotonic in-process counter bumped on fact withdrawal and fact purge commits.
 * Partitioned into ephemeral same-turn memory caches so a withdrawal or purge
 * committed inside this process invalidates memoized turn bundles immediately.
 * Cross-process withdrawals invalidate across turns via the v2 core-lane
 * identity (wd=<hash>); cross-process mid-turn revocation epochs ship separately.
 * Zero imports so engine-free context hooks can read it cheaply on every turn.
 */

let withdrawalVersion = 0;

export function currentWithdrawalVersion(): number {
  return withdrawalVersion;
}

export function bumpWithdrawalVersion(): number {
  withdrawalVersion += 1;
  return withdrawalVersion;
}
