/**
 * The swap run's brain server probe token (lane L5, B1 run half). The plan's gate refuses a brain with an active access
 * token on the primary, and the shadow seed copies no token, so no token the brain server accepts exists in the Rust
 * store at the cutover and the brain server check (served-probe.ts) could never pass. After the final check and before
 * the switch, the run mints one probe token named `engine-swap-probe-<run id>` in the Rust store: a read-scope legacy
 * token with no other grant, whose id and expiry are one entry of `rust_server.probe_token_ids` (served/auth.ts). The
 * brain server gives its connection the hello and `readPersistenceBrainId` only and refuses every other call, and
 * refuses the token past its expiry. It is never an owner server token. The token value stays in this process's
 * memory: it is never printed, never written to the run record and never put in an error.
 *
 * The run removes it as soon as the probe ends, on the success path and on the restore path: the row is revoked and
 * its entry leaves the probe key (a key left empty is removed, so the store's config is as the final check read it).
 * The revoke and the key update run in one transaction. A killed run leaves at most an expired token; its resume, or
 * the next mint for the run, removes it first. Removal also drops the run's ids from the two owner token keys, where
 * an earlier release listed its probe tokens. Failback never carries these keys to the old engine (failback-read.ts
 * `FAILBACK_LOCAL_CONFIG`), and it never carries access tokens at all.
 *
 * A brain server older than this release does not know the probe key, so it refuses the probe token
 * (`token_not_owner`): the served check fails and the run restores the old engine's authority (fail closed).
 */
import type { BrainEngine } from '../engine.ts';
import { generateToken, hashToken } from '../utils.ts';
import { insertUnifiedToken } from '../token-mint.ts';
import {
  OWNER_TOKEN_EXPIRES_CONFIG_KEY, OWNER_TOKEN_IDS_CONFIG_KEY, PROBE_TOKEN_IDS_CONFIG_KEY, ownerTokenExpiries, ownerTokenIds,
  probeTokenExpiries,
} from '../rust-engine/served/auth.ts';
import { SERVED_PROBE_WINDOW_MS } from './served-probe.ts';

export const PROBE_TOKEN_PREFIX = 'engine-swap-probe-';
/** How long a probe token works: the server wait window plus five minutes. The run removes it well before. */
export const PROBE_TOKEN_TTL_MS = SERVED_PROBE_WINDOW_MS + 5 * 60_000;

export function probeTokenName(runId: string): string {
  return `${PROBE_TOKEN_PREFIX}${runId}`;
}

/** Mints and removes a run's probe token. `remove` is idempotent and removes every token of the run. */
export interface ProbeCredential {
  mint(runId: string): Promise<{ token: string }>;
  remove(runId: string): Promise<void>;
}

function sortedObject(map: Map<string, number>): string {
  return JSON.stringify(Object.fromEntries([...map].sort(([a], [b]) => (a < b ? -1 : 1))));
}

/** Writes `map` to `key`, or removes the key when the map is empty. */
async function writeMap(engine: BrainEngine, key: string, map: Map<string, number>): Promise<void> {
  if (map.size) await engine.setConfig(key, sortedObject(map));
  else await engine.unsetConfig(key);
}

/**
 * Revokes every active probe token of `runId` and drops their ids from the probe key and from both owner token keys,
 * in one transaction, so the revoke never commits without the key update.
 */
export async function removeProbeTokens(engine: BrainEngine, runId: string): Promise<string[]> {
  return await engine.transaction(async tx => {
    const ids = await tx.revokeAccessTokensNamed(probeTokenName(runId));
    if (!ids.length) return ids;
    const probes = await probeTokenExpiries(tx);
    if (probes && ids.some(id => probes.delete(id))) await writeMap(tx, PROBE_TOKEN_IDS_CONFIG_KEY, probes);
    const owners = await ownerTokenIds(tx);
    if (ids.some(id => owners.delete(id))) {
      if (owners.size) await tx.setConfig(OWNER_TOKEN_IDS_CONFIG_KEY, JSON.stringify([...owners].sort()));
      else await tx.unsetConfig(OWNER_TOKEN_IDS_CONFIG_KEY);
    }
    const expiries = await ownerTokenExpiries(tx);
    if (expiries && ids.some(id => expiries.delete(id))) await writeMap(tx, OWNER_TOKEN_EXPIRES_CONFIG_KEY, expiries);
    return ids;
  });
}

/**
 * Mints a probe token named `name` that works until `expiresAt` (epoch ms, required): the token row and its entry in
 * the probe key commit in one transaction.
 */
export async function mintProbeToken(engine: BrainEngine, name: string, expiresAt: number): Promise<{ token: string; id: string }> {
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) throw new Error('a probe token needs its expiry time');
  return await engine.transaction(async tx => {
    // Made inside the transaction, so a rerun of it mints a fresh value.
    const token = generateToken('gbrain_');
    const [row] = await insertUnifiedToken(tx, {
      name, tokenHash: hashToken(token), scopes: ['read'],
      grant: { sources: { kind: 'default' }, takesHolders: null, allowedOperations: null },
    });
    const id = String(row!.id);
    const probes = await probeTokenExpiries(tx);
    // An unreadable list refuses every probe token; overwriting it would hide what made it unreadable.
    if (!probes) throw new Error(`the brain config key ${PROBE_TOKEN_IDS_CONFIG_KEY} does not parse`);
    probes.set(id, expiresAt);
    await writeMap(tx, PROBE_TOKEN_IDS_CONFIG_KEY, probes);
    return { token, id };
  });
}

/** Removes any token an earlier, killed attempt of the run left, then mints the run's probe token on `engine`. */
export async function mintProbeTokenOn(engine: BrainEngine, runId: string, expiresAt: number): Promise<{ token: string }> {
  await removeProbeTokens(engine, runId);
  const { token } = await mintProbeToken(engine, probeTokenName(runId), expiresAt);
  return { token };
}

/**
 * Runs one probe token call on `engine`: the mint or removal as the swap run, whose own writes pass the store fence
 * (rust-engine/swap-probe-token-op.ts). A client of the store's owner sends it whole to the owner.
 */
export type ProbeTokenCall = (engine: BrainEngine, op: 'mint' | 'remove', runId: string, expiresAt?: number) => Promise<{ token: string } | null>;

/**
 * The probe credential on the Rust store `open` connects to. Each call opens the store and disconnects at once, so the
 * brain server the user starts after the switch owns the store; a later call reaches it through the owner socket.
 * `call` runs the mint and the removal (engine-swap.ts sends them to the owner when there is one).
 */
export function storeProbeCredential(open: () => Promise<BrainEngine>, call: ProbeTokenCall, now: () => number = Date.now): ProbeCredential {
  const withStore = async <T>(fn: (engine: BrainEngine) => Promise<T>): Promise<T> => {
    const engine = await open();
    try { return await fn(engine); } finally { await engine.disconnect().catch(() => undefined); }
  };
  return {
    mint: runId => withStore(async engine => {
      const minted = await call(engine, 'mint', runId, now() + PROBE_TOKEN_TTL_MS);
      if (!minted?.token) throw new Error('the probe token call returned no token');
      return { token: minted.token };
    }),
    remove: runId => withStore(async engine => { await call(engine, 'remove', runId); }),
  };
}
