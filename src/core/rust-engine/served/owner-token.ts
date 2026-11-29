/**
 * The owner server token (served/auth.ts): the one credential a brain server accepts over the network until per-user
 * access lands. `gbrain auth create <name> --rust-server-owner` mints it on the server host (trusted local CLI only):
 * a legacy access token with full scopes, no operation, source or takes-holder list, and its id added to the brain
 * config key `rust_server.owner_token_ids`. Revoke it with `gbrain auth revoke <name>` as any token; the server stops
 * new work on its connections within RECHECK_MS.
 */
import type { BrainEngine } from '../../engine.ts';
import { generateToken, hashToken } from '../../utils.ts';
import { insertUnifiedToken } from '../../token-mint.ts';
import { OWNER_TOKEN_EXPIRES_CONFIG_KEY, OWNER_TOKEN_IDS_CONFIG_KEY, ownerTokenExpiries, ownerTokenIds } from './auth.ts';

/** Adds the minted token `id` (and its expiry) to the owner keys through `engine`. */
async function listOwnerToken(engine: BrainEngine, id: string, expiresAt: number | undefined): Promise<void> {
  if (expiresAt !== undefined) {
    const expiries = await ownerTokenExpiries(engine);
    // An unreadable list refuses every owner token; overwriting it would quietly let them in again.
    if (!expiries) throw new Error(`the brain config key ${OWNER_TOKEN_EXPIRES_CONFIG_KEY} does not parse`);
    expiries.set(id, expiresAt);
    await engine.setConfig(OWNER_TOKEN_EXPIRES_CONFIG_KEY, JSON.stringify(Object.fromEntries([...expiries].sort(([a], [b]) => (a < b ? -1 : 1)))));
  }
  const ids = await ownerTokenIds(engine);
  ids.add(id);
  await engine.setConfig(OWNER_TOKEN_IDS_CONFIG_KEY, JSON.stringify([...ids].sort()));
}

/** The token row for `token`, its id and both owner keys through `engine` (a transaction, or the engine itself). */
async function insertOwnerToken(engine: BrainEngine, name: string, token: string, expiresAt: number | undefined): Promise<string> {
  const [row] = await insertUnifiedToken(engine, {
    name, tokenHash: hashToken(token), scopes: ['read', 'write', 'admin'],
    grant: { sources: { kind: 'default' }, takesHolders: null, allowedOperations: null },
  });
  const id = String(row!.id);
  await listOwnerToken(engine, id, expiresAt);
  return id;
}

/**
 * `expiresAt` (epoch ms): a short-lived owner token. Its time is written to `rust_server.owner_token_expires` before
 * its id joins the owner list, so the token is never accepted without its expiry.
 *
 * The token row and both owner keys commit in one transaction, so a mint that runs beside another never drops the
 * other's id or expiry. A client of the store's owner (a brain server runs) cannot open a transaction over the owner
 * socket: there the mint writes step by step and then reads the owner list again; a token whose id is missing is
 * revoked and the mint fails. An expiring owner token is refused there: a lost expiry would let the token in for good.
 */
export async function mintOwnerServerToken(engine: BrainEngine, name: string, opts: { expiresAt?: number } = {}): Promise<{ token: string; id: string }> {
  const token = generateToken('gbrain_');
  let entered = false;
  try {
    const id = await engine.transaction(async tx => { entered = true; return await insertOwnerToken(tx, name, token, opts.expiresAt); });
    return { token, id };
  } catch (error) {
    // Only a transaction the engine refused before running anything falls back; every other failure is the mint's.
    if (entered || (error as { code?: string })?.code !== 'engine_capability_missing' || opts.expiresAt !== undefined) throw error;
  }
  const id = await insertOwnerToken(engine, name, token, undefined);
  if (!(await ownerTokenIds(engine)).has(id)) {
    let revoked = 'it was revoked';
    try { await engine.revokeAccessTokensNamed(name); } catch (error) {
      revoked = `revoking it failed too (${error instanceof Error ? error.message : String(error)}), so revoke it by name`;
    }
    throw new Error(`another owner token was created at the same time and the owner list lost this one (${name}); ${revoked}, then create it again`);
  }
  return { token, id };
}
