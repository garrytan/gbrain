/**
 * credentials.ts — outbound connector credential store.
 *
 * Session cookies / bearer tokens are password-equivalent, so they live
 * file-plane at `~/.gbrain/connectors/<provider>.json` @0600 (dir 0700),
 * matching `saveConfig`'s posture — off the DB, off the wire, off `sources.config`
 * by construction. No op ever returns the raw value; `connectors status` shows
 * only provenance + expiry.
 *
 * Resolution mirrors `resolveModelDetailed` (env ABOVE file, so an incident
 * escape hatch wins) and returns `{cred, source}` so status never lies about
 * where a credential came from:
 *
 *   GBRAIN_CONNECTOR_<PROVIDER>_COOKIE / _TOKEN  (env)  >  <provider>.json  (file)
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../atomic-write.ts';
import { gbrainPath } from '../config.ts';
import { CredentialError } from '../creds/errors.ts';
import { assertSecretFileUncommitted } from '../creds/git-guard.ts';
import { withVaultLock, withVaultLockAsync } from '../creds/vault.ts';
import type {
  ConnectorCredential,
  CredentialProviderName,
  ResolvedCredential,
  TokenProviderName,
  HelperTokenProviderName,
} from './types.ts';

/** `~/.gbrain/connectors` (GBRAIN_HOME honored via `gbrainPath`). */
export function connectorsDir(gbrainHome?: string): string {
  return gbrainHome ? join(gbrainHome, '.gbrain', 'connectors') : gbrainPath('connectors');
}

export function credentialPath(provider: CredentialProviderName, gbrainHome?: string): string {
  return join(connectorsDir(gbrainHome), `${provider}.json`);
}

function generationWatermarkPath(provider: CredentialProviderName, gbrainHome?: string): string {
  return join(connectorsDir(gbrainHome), `.${provider}.generation`);
}

function readGenerationWatermark(provider: CredentialProviderName, gbrainHome?: string): number {
  let raw: string;
  try {
    raw = readFileSync(generationWatermarkPath(provider, gbrainHome), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 0;
    throw err;
  }
  try {
    const parsed = JSON.parse(raw) as { generation?: unknown };
    return typeof parsed?.generation === 'number' && Number.isInteger(parsed.generation) && parsed.generation > 0
      ? parsed.generation
      : 0;
  } catch {
    return 0;
  }
}

function writeGenerationWatermark(provider: CredentialProviderName, generation: number, assertHeld: () => void, gbrainHome?: string): void {
  ensureDir(gbrainHome);
  atomicWriteFileSync(
    generationWatermarkPath(provider, gbrainHome),
    JSON.stringify({ generation }) + '\n',
    { mode: 0o600, afterStagingFlush: assertHeld },
  );
}

/** Ensure the connectors dir exists at 0700 (owner-only). */
function ensureDir(gbrainHome?: string): void {
  const dir = connectorsDir(gbrainHome);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // chmod may fail on some platforms; the mode arg to mkdir is best-effort.
  }
}

function writeCredentialAtomic(target: string, cred: ConnectorCredential, assertHeld: () => void, gbrainHome?: string): void {
  ensureDir(gbrainHome);
  atomicWriteFileSync(target, JSON.stringify(cred, null, 2) + '\n', { mode: 0o600, afterStagingFlush: assertHeld });
}

function unlinkCredentialFile(target: string): boolean {
  try {
    rmSync(target);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw err;
  }
}

/** Cross-process locked atomic 0600 write with unique random staging suffix. */
function withNextGeneration(cred: ConnectorCredential, gbrainHome?: string): ConnectorCredential {
  if (cred.grantGeneration !== undefined) return cred;
  const existing = loadCredential(cred.provider, gbrainHome);
  const watermark = readGenerationWatermark(cred.provider, gbrainHome);
  const nextGen = Math.max(existing?.grantGeneration ?? 0, watermark) + 1;
  return { ...cred, grantGeneration: nextGen };
}

export function saveCredential(cred: ConnectorCredential, gbrainHome?: string): void {
  ensureDir(gbrainHome);
  const target = credentialPath(cred.provider, gbrainHome);
  assertSecretFileUncommitted(target);
  withVaultLock(target, (assertHeld) => {
    writeCredentialAtomic(target, withNextGeneration(cred, gbrainHome), assertHeld, gbrainHome);
  });
}

/** Non-blocking async cross-process locked atomic 0600 write for HTTP/async callers. */
export async function saveCredentialAsync(
  cred: ConnectorCredential,
  opts?: { gbrainHome?: string; waitMs?: number },
): Promise<void> {
  ensureDir(opts?.gbrainHome);
  const target = credentialPath(cred.provider, opts?.gbrainHome);
  assertSecretFileUncommitted(target);
  await withVaultLockAsync(
    target,
    (assertHeld) => {
      writeCredentialAtomic(target, withNextGeneration(cred, opts?.gbrainHome), assertHeld, opts?.gbrainHome);
    },
    opts?.waitMs,
  );
}

/**
 * Non-blocking async cross-process locked compare-and-swap write for connector
 * credentials. Checks `expectedGeneration` when provided, bumps
 * `grantGeneration` monotonically (including across deletes via tombstone
 * watermark), and writes atomically at 0600.
 */
export async function commitConnectorCredentialAsync(
  cred: ConnectorCredential,
  opts?: { gbrainHome?: string; expectedGeneration?: number | null; preserveGeneration?: boolean; waitMs?: number },
): Promise<ConnectorCredential> {
  ensureDir(opts?.gbrainHome);
  const target = credentialPath(cred.provider, opts?.gbrainHome);
  if (!opts?.preserveGeneration) assertSecretFileUncommitted(target);
  return withVaultLockAsync(
    target,
    (assertHeld) => {
      const existing = loadCredential(cred.provider, opts?.gbrainHome);
      const currentGen = existing ? (existing.grantGeneration ?? 0) : null;
      if (opts?.expectedGeneration !== undefined && currentGen !== opts.expectedGeneration) {
        throw new CredentialError(
          'vault_generation_changed',
          ` for ${cred.provider}:default (read ${String(opts.expectedGeneration)}, now ${String(currentGen)})`,
        );
      }
      const watermark = readGenerationWatermark(cred.provider, opts?.gbrainHome);
      const nextGen = opts?.preserveGeneration && currentGen !== null
        ? currentGen
        : Math.max(currentGen ?? 0, watermark) + 1;
      const saved: ConnectorCredential = opts?.preserveGeneration && existing
        ? {
            ...existing,
            verificationStatus: cred.verificationStatus ?? existing.verificationStatus,
            lastVerifiedAt: cred.lastVerifiedAt ?? existing.lastVerifiedAt,
            lastUsedAt: cred.lastUsedAt ?? existing.lastUsedAt,
            label: cred.label ?? existing.label,
            grantGeneration: nextGen,
          }
        : { ...cred, grantGeneration: nextGen };
      writeCredentialAtomic(target, saved, assertHeld, opts?.gbrainHome);
      return saved;
    },
    opts?.waitMs,
  );
}

/** Read the on-disk credential, or null if absent/corrupt (never throws). */
export function loadCredential(provider: CredentialProviderName, gbrainHome?: string): ConnectorCredential | null {
  try {
    const raw = readFileSync(credentialPath(provider, gbrainHome), 'utf8');
    const parsed = JSON.parse(raw) as ConnectorCredential;
    if (parsed && typeof parsed === 'object' && parsed.provider === provider) return parsed;
    return null;
  } catch {
    // Missing OR corrupt file → treated as no-credential (caller → auth_required).
    return null;
  }
}

/** Remove a saved credential under cross-process lock. Returns true if a file was deleted. */
export function deleteCredential(provider: CredentialProviderName, gbrainHome?: string): boolean {
  ensureDir(gbrainHome);
  const target = credentialPath(provider, gbrainHome);
  return withVaultLock(target, (assertHeld) => {
    const existing = loadCredential(provider, gbrainHome);
    const watermark = readGenerationWatermark(provider, gbrainHome);
    // Written first: a login saved after this delete must get a higher generation.
    if (existsSync(target)) writeGenerationWatermark(provider, Math.max(existing?.grantGeneration ?? 1, watermark), assertHeld, gbrainHome);
    assertHeld();
    return unlinkCredentialFile(target);
  });
}

/** Non-blocking async cross-process locked delete with optional CAS generation check. */
export async function deleteCredentialAsync(
  provider: CredentialProviderName,
  opts?: { gbrainHome?: string; expectedGeneration?: number | null; waitMs?: number },
): Promise<boolean> {
  ensureDir(opts?.gbrainHome);
  const target = credentialPath(provider, opts?.gbrainHome);
  return withVaultLockAsync(
    target,
    (assertHeld) => {
      const existing = loadCredential(provider, opts?.gbrainHome);
      if (opts?.expectedGeneration !== undefined) {
        const currentGen = existing ? (existing.grantGeneration ?? 0) : null;
        if (currentGen !== opts.expectedGeneration) {
          throw new CredentialError(
            'vault_generation_changed',
            ` for ${provider}:default (read ${String(opts.expectedGeneration)}, now ${String(currentGen)})`,
          );
        }
      }
      const watermark = readGenerationWatermark(provider, opts?.gbrainHome);
      // Written first: a login saved after this delete must get a higher generation.
      if (existsSync(target)) writeGenerationWatermark(provider, Math.max(existing?.grantGeneration ?? 1, watermark), assertHeld, opts?.gbrainHome);
      assertHeld();
      return unlinkCredentialFile(target);
    },
    opts?.waitMs,
  );
}

const ENV_COOKIE = (p: CredentialProviderName) => `GBRAIN_CONNECTOR_${p.toUpperCase()}_COOKIE`;
const ENV_TOKEN = (p: CredentialProviderName) => `GBRAIN_CONNECTOR_${p.toUpperCase()}_TOKEN`;

/** Pure helper returning the canonical environment override names for a connector provider. */
export function connectorEnvVarNames(provider: CredentialProviderName): { cookieEnv: string; tokenEnv: string } {
  return { cookieEnv: ENV_COOKIE(provider), tokenEnv: ENV_TOKEN(provider) };
}

/**
 * Resolve a credential with provenance: env cookie/token ABOVE the file.
 * Returns null when neither is present (caller returns auth_required).
 */
export function resolveCredential(provider: CredentialProviderName): ResolvedCredential | null {
  const envCookie = process.env[ENV_COOKIE(provider)]?.trim();
  const envToken = process.env[ENV_TOKEN(provider)]?.trim();
  if (envCookie || envToken) {
    return {
      source: 'env',
      cred: {
        provider,
        strategy: 'browser-session',
        cookie: envCookie || undefined,
        accessToken: envToken || undefined,
        savedAt: new Date(0).toISOString(), // env creds have no persisted savedAt
      },
    };
  }
  const file = loadCredential(provider);
  return file ? { source: 'file', cred: file } : null;
}

/** Where an API token came from: a source's `--token-env` variable, the provider env override, or the credential file. */
export interface ResolvedApiToken { token: string; source: 'token_env' | 'env' | 'file'; name: string }

/**
 * An API-token provider's key for a source. A source that names `tokenEnv` reads only that variable (unset fails
 * instead of falling back to another key); otherwise env `GBRAIN_CONNECTOR_<P>_TOKEN` wins over the 0600 file.
 * `name` says where it came from (a variable name or the file path), never the value.
 */
export function resolveApiToken(provider: TokenProviderName | HelperTokenProviderName, tokenEnv?: string): ResolvedApiToken | null {
  if (tokenEnv) {
    const value = process.env[tokenEnv]?.trim();
    return value ? { token: value, source: 'token_env', name: tokenEnv } : null;
  }
  const envName = ENV_TOKEN(provider);
  const env = process.env[envName]?.trim();
  if (env) return { token: env, source: 'env', name: envName };
  const file = loadCredential(provider);
  return file?.accessToken ? { token: file.accessToken, source: 'file', name: credentialPath(provider) } : null;
}

/** File mode (permission bits) for the saved credential, or null if absent. */
export function credentialMode(provider: CredentialProviderName): number | null {
  try {
    return statSync(credentialPath(provider)).mode & 0o777;
  } catch {
    return null;
  }
}
