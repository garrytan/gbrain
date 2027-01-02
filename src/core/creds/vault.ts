/**
 * creds/vault — the generic credential vault.
 *
 * One home for every outbound credential gbrain holds: Google OAuth tokens
 * today; Dropbox OAuth, Mac-companion bearer tokens, and any future provider
 * tomorrow. Providers register in src/core/creds/providers/; nothing in this
 * module is Google-specific.
 *
 * Two backends behind one interface:
 *  - FileVaultBackend — ~/.gbrain/credentials.json, 0600, atomic writes.
 *    The CLI / self-host default. Encrypted (vault-seal.ts) once its owner
 *    has set up `gbrain custody` and confirmed the recovery key.
 *  - EngineVaultBackend — a DB-backed vault for hosted gbrain.io (per-user
 *    rows + encryption-at-rest hook). The interface is frozen here; the
 *    hosted implementation lives with the hosted product.
 *
 * Custody rules:
 *  - Secrets live ONLY in this vault (or env intake at connect time). Never
 *    in the config DB plane, never in sources.config (sources store a
 *    credential id pointer, mirroring how github sources store an env NAME).
 *  - list() returns redacted metadata only.
 *
 * No CLI imports here — prompts live in src/commands/. The hosted product
 * reuses this module unmodified.
 */

import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, promises as fsPromises, readFileSync, rmSync, statSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { atomicWriteFileSync } from '../atomic-write.ts';
import { gbrainPath } from '../config.ts';
import type { ConnectorCredential } from '../connectors/types.ts';
import { CredentialError } from './errors.ts';
import { assertSecretFileUncommitted } from './git-guard.ts';
import { backUpStoredKey, decryptVaultFile, encryptVaultFile, isRemoteSignIn, openSealed, removeStoppedWrites, replaceFile, savedKeysEncrypted, sealForSave, sealInUse, type EncryptResult, type EncryptWhen, type VaultSeal } from './vault-custody.ts';
import { openHere, parseSealedVault, sealVault } from './vault-seal.ts';

// ── Types ────────────────────────────────────────────────────────────────────

export type CredentialKind = 'oauth2' | 'bearer' | 'api_key';

/** Which OAuth client minted this credential; routes token refresh. */
export type ClientRef = 'byo' | 'hosted-relay';

/**
 * How a byo client was made: 'personal' is Google's one-click Personal-mode
 * agent client (one Cloud project per account; only the creating account can
 * consent), 'byo' a client the owner configured by hand.
 */
export type ClientMode = 'personal' | 'byo';

export interface CredentialSecret {
  /** oauth2 */
  access_token?: string;
  refresh_token?: string;
  /** ISO expiry of access_token. */
  expiry?: string;
  /** bearer / api_key */
  token?: string;
  /** A sign-in of Slack, ChatGPT, Claude, Fireflies or iMessage, whole (connectors/credentials.ts). `meta` holds its generation, label and check dates. */
  sign_in?: ConnectorCredential;
}

/** One GitHub source's yes. It is for the source created at that time, not for a later one with the same id, and for private repositories by GitHub's own number, not by a name another one can take over. */
export interface GitHubSourceYes { source_created_at: string; private_repos: Array<{ id: number; name: string }> }

/** A key or login GBrain Connect saved: the one address it may go to, and where a login renews and ends. */
export interface ServiceLogin {
  service_url: string;
  token_endpoint?: string;
  token_endpoint_auth_methods?: string[];
  revocation_endpoint?: string;
  resource?: string;
}

export interface CredentialMetaFields {
  /** Account identity, e.g. the Google account email. */
  account?: string;
  scopes?: string[];
  /** OAuth client id that minted the tokens (byo entries). Refresh selects the client record by this id. */
  client_id?: string;
  /** How that client was made; absent on entries written before Personal mode. */
  client_mode?: ClientMode;
  /**
   * Bumped by every consent, reconnect and import of this account. A token
   * write carries the generation it read; a write whose generation no longer
   * matches (a disconnect or reconnect landed meanwhile) is refused.
   */
  grant_generation?: number;
  /** First refresh that succeeded 7+ days after consent: proof the client is not in Testing mode. */
  personal_confirmed_at?: string;
  /** Set when a refresh confirmed the stored access token is read-only (GST-3849); a cached token is trusted only then, or when the grant holds no write scope. */
  access_token_read_only?: boolean;
  connected_at: string;
  /** When this key's owner allowed GBrain to call the provider with it; a provider key without this is used by nothing (ai/saved-provider-keys.ts). */
  use_allowed_at?: string;
  /** When the owner last said no to that. It stays through a replacement or an import until they say yes. */
  use_declined_at?: string;
  /** `github:default` only: the owner's yes per source (core/github-saved-key.ts). It lasts while the key stays switched on. */
  github_sources?: Record<string, GitHubSourceYes & { allowed_at: string }>;
  /** When the owner typed this key with the wish that GBrain uses it before a key from the environment or config.json, and the provider accepted it. A replacement needs the wish again. */
  use_first_at?: string;
  last_refresh_ok_at?: string;
  /** Gmail send-as aliases — the "my addresses" identity set. */
  sendas_aliases?: string[];
  label?: string;
  /** What the owner saved with a key or a website login. Shown to the owner only, and used by nothing else. */
  url?: string;
  username?: string;
  title?: string;
  saved_as?: string;
  /** Best-effort inference of the consent screen's publish state. */
  consent_publish_state?: 'unknown' | 'testing' | 'production';
  /** Whether the credential's upstream capability can mutate external state. */
  mutating?: boolean;
  /** Explicit opt-in indicating the credential is eligible for offline-capable use. */
  offline_capable?: boolean;
  /** Whether the stored secret passed a live probe ('verified') or was saved without probing ('unverified'). */
  verification_status?: 'verified' | 'unverified';
  /** ISO 8601 timestamp of the last successful live probe. */
  last_verified_at?: string;
  /** ISO 8601 timestamp of the last observed use. */
  last_used_at?: string;
  /** Present only on keys and logins saved by `gbrain services login`. */
  service_login?: ServiceLogin;
  /** The digest of the readable file this sign-in replaces. A file with another one was written later, by an older gbrain or a person, and goes first. */
  replaces_file?: string;
  /** The 1Password item whose key this is (creds/onepassword.ts). The sync changes and removes no entry without it, and a key that is set here loses it. */
  onepassword?: { vault_id: string; item_id: string };
  /** `onepassword-sync:default` only: the connected vault, and what the sync last saw of each marked item. */
  onepassword_vault?: OnePasswordConnection;
  /** A copy whose item was deleted or lost its tag: not in use, and kept for a while so that it can be restored. */
  onepassword_removed?: { id: string; removed_at: string; because: OnePasswordGone };
}
/** `replaced`: the owner chose the key in 1Password over this one. */
export type OnePasswordGone = 'item_gone' | 'tag_gone' | 'tag_changed' | 'replaced';

export interface OnePasswordConnection { vault_id: string; vault_name: string; /** The address of the owner's 1Password Connect server, which is asked instead of 1Password. The token is then one of its access tokens. */ server?: string; /** The file the host keeps the token in. Then none is saved here. */ token_file?: string; /** When the first sync went through. Before it, nothing runs by itself. */ started_at?: string; items: Record<string, OnePasswordSeen>; /** The keys the owner picked to go to 1Password too, each with its item once there is one. */ sends?: Record<string, OnePasswordSent>; /** `sending` of keys that the owner stopped sending before 1Password had answered. */ unconfirmed?: Record<string, string> }
/** `own`: the key that is here now was set in GBrain and didn't come from 1Password, so it is the owner's own again once it is no longer sent. `gone`: the owner said that the vault is empty, so this item is no sign that an empty list is wrong. `sending`: the SHA-256 of each key on its way, with a space between them, until 1Password has answered. */
export interface OnePasswordSent { item_id: string | null; own?: true; gone?: true; sending?: string }
/** `changed`: 1Password's time of the version that was read. `id`: the copy it gave. `skip`: why it gave none. `again`: read it again, although it didn't change. `tries`: how often that gave the same, so that the next one waits longer. */
export interface OnePasswordSeen { changed: string; read_at: string; id?: string; skip?: string; again?: true; tries?: number }

export interface CredentialEntry {
  /** Stable id: '<provider>:<account>', e.g. 'google:a@example.com'. */
  id: string;
  provider: string;
  kind: CredentialKind;
  client_ref: ClientRef;
  secret: CredentialSecret;
  meta: CredentialMetaFields;
}

/** Redacted view for list() — safe to print. */
export interface CredentialMeta {
  id: string;
  provider: string;
  kind: CredentialKind;
  client_ref: ClientRef;
  account?: string;
  scopes?: string[];
  expiry?: string;
  connected_at: string;
  last_refresh_ok_at?: string;
  sendas_aliases?: string[];
  consent_publish_state?: string;
  client_mode?: ClientMode;
  grant_generation?: number;
  label?: string;
  mutating?: boolean;
  offline_capable?: boolean;
  /** True for OAuth2 grants that carry a stored refresh capability (never exposes secret bytes). */
  refreshable?: boolean;
  verification_status?: 'verified' | 'unverified';
  last_verified_at?: string;
  last_used_at?: string;
}

/**
 * A provider's OAuth client credentials (byo). A record without `account` is
 * the provider-wide client (the only shape a v1 vault holds); a record with
 * `account` belongs to that one account (Personal mode: one client per
 * mailbox). Writing an account record moves the file to version 2, which a v1
 * binary refuses to read instead of clobbering the per-account records.
 */
export interface ProviderClientRecord {
  provider: string;
  client_id: string;
  client_secret: string;
  created_at: string;
  account?: string;
  mode?: ClientMode;
  /** Set on a "Web application" client: Google sends its sign-ins only to the page's address, so the command line can't use it for one. */
  application?: 'web';
}

export interface CredentialVault {
  get(id: string): Promise<CredentialEntry | null>;
  put(entry: CredentialEntry): Promise<void>;
  list(filter?: { provider?: string }): Promise<CredentialMeta[]>;
  delete(id: string): Promise<boolean>;
  getClient(provider: string): Promise<ProviderClientRecord | null>;
  putClient(rec: ProviderClientRecord): Promise<void>;
  deleteClient(provider: string): Promise<boolean>;
}

export function credentialId(provider: string, account: string): string {
  return `${provider}:${account.trim().toLowerCase()}`;
}

function hasRefreshClient(e: CredentialEntry, clients: readonly ProviderClientRecord[]): boolean {
  if (e.kind !== 'oauth2') return false;
  if (e.client_ref === 'hosted-relay') return true;
  const acct = (e.meta.account ?? '').toLowerCase();
  if (e.meta.client_id) {
    const matches = clients.filter((c) => c.provider === e.provider && c.client_id === e.meta.client_id);
    const chosen =
      (acct ? matches.find((c) => c.account === acct) : undefined) ??
      matches.find((c) => !c.account) ??
      matches[0];
    if (!chosen) return false;
    if (chosen.account && chosen.account !== acct) return false;
    return true;
  }
  return clients.filter((c) => c.provider === e.provider && !c.account).length === 1;
}

export function redactEntry(e: CredentialEntry): CredentialMeta {
  const refreshable =
    e.kind === 'oauth2' &&
    typeof e.secret.refresh_token === 'string' &&
    e.secret.refresh_token.trim().length > 0;
  return {
    id: e.id,
    provider: e.provider,
    kind: e.kind,
    client_ref: e.client_ref,
    ...(e.meta.account !== undefined ? { account: e.meta.account } : {}),
    ...(e.meta.scopes !== undefined ? { scopes: [...e.meta.scopes] } : {}),
    ...(e.secret.expiry !== undefined ? { expiry: e.secret.expiry } : {}),
    connected_at: e.meta.connected_at,
    ...(e.meta.last_refresh_ok_at !== undefined
      ? { last_refresh_ok_at: e.meta.last_refresh_ok_at }
      : {}),
    ...(e.meta.sendas_aliases !== undefined ? { sendas_aliases: [...e.meta.sendas_aliases] } : {}),
    ...(e.meta.consent_publish_state !== undefined
      ? { consent_publish_state: e.meta.consent_publish_state }
      : {}),
    ...(e.meta.client_mode !== undefined ? { client_mode: e.meta.client_mode } : {}),
    ...(e.meta.grant_generation !== undefined ? { grant_generation: e.meta.grant_generation } : {}),
    ...(e.meta.label !== undefined ? { label: e.meta.label } : {}),
    ...(e.meta.mutating !== undefined ? { mutating: e.meta.mutating } : {}),
    ...(e.meta.offline_capable !== undefined ? { offline_capable: e.meta.offline_capable } : {}),
    ...(e.meta.verification_status !== undefined ? { verification_status: e.meta.verification_status } : {}),
    ...(e.meta.last_verified_at !== undefined ? { last_verified_at: e.meta.last_verified_at } : {}),
    ...(e.meta.last_used_at !== undefined ? { last_used_at: e.meta.last_used_at } : {}),
    ...(refreshable ? { refreshable: true } : {}),
  };
}

/**
 * Atomic grant operations: every token write either lands against the grant
 * generation it read or is refused. The file backend implements it; the
 * Google provider uses it whenever the vault offers it.
 */
export interface GrantVault extends CredentialVault {
  /** Every client record of a provider, provider-wide and per-account. */
  listClients(provider: string): Promise<ProviderClientRecord[]>;
  /**
   * The client record whose client_id matches, or null. With `account`, that
   * account's own record wins, then the provider-wide record; another
   * account's record is returned only when nothing else matches.
   */
  getClientById(provider: string, clientId: string, account?: string): Promise<ProviderClientRecord | null>;
  /**
   * Writes a consented (or imported) grant and, when given, its per-account
   * client record, in one locked write. `expectedGeneration` is the
   * generation read before consent started (null: no entry existed). The entry
   * is written with the next generation; returns it.
   */
  commitGrant(input: { entry: CredentialEntry; client?: ProviderClientRecord; expectedGeneration: number | null }): Promise<CredentialEntry>;
  /**
   * Writes refreshed token fields onto the entry only when its generation is
   * still `expectedGeneration`. Refuses with not_connected when the entry is
   * gone and vault_generation_changed when another consent replaced it.
   */
  casUpdateTokens(id: string, expectedGeneration: number, patch: { secret: Partial<CredentialSecret>; meta: Partial<CredentialMetaFields> }): Promise<CredentialEntry>;
  /**
   * Takes the per-grant refresh lease, held across the network refresh so one
   * refresh token is never rotated twice at once; resolves to its release.
   * Refuses with refresh_lease_busy after a bounded wait. Optional: a vault
   * without it refreshes unleased and relies on casUpdateTokens alone.
   */
  leaseRefresh?(id: string, generation: number): Promise<() => void>;
}

export function isGrantVault(v: CredentialVault): v is GrantVault {
  const g = v as Partial<GrantVault>;
  return typeof g.commitGrant === 'function' && typeof g.casUpdateTokens === 'function' && typeof g.getClientById === 'function';
}

/** The generation an entry was read at (entries written before generations exist read as 0). */
export function grantGeneration(e: CredentialEntry | null): number | null {
  return e ? (e.meta.grant_generation ?? 0) : null;
}

// ── File backend ─────────────────────────────────────────────────────────────

export interface VaultFileShape {
  version: 1 | 2 | 3;
  clients: ProviderClientRecord[];
  credentials: Record<string, CredentialEntry>;
  /** Last generation per credential id, kept past a disconnect so a reconnect never reuses a number. */
  grant_generations?: Record<string, number>;
}

export function credentialsPath(): string {
  return gbrainPath('credentials.json');
}

function emptyVault(): VaultFileShape {
  return { version: 1, clients: [], credentials: {} };
}

/**
 * Parse tolerantly: unknown fields are preserved-by-drop (we re-serialize
 * known fields only), a corrupt file surfaces loudly rather than silently
 * resetting — a reset would orphan refresh tokens the user can't recover.
 */
export function parseVaultFile(raw: string): VaultFileShape {
  const parsed = JSON.parse(raw) as Partial<VaultFileShape>;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid credentials.json root object');
  }
  if (parsed.version !== 1 && parsed.version !== 2 && parsed.version !== 3) {
    const verLabel = typeof parsed.version === 'number' && Number.isFinite(parsed.version)
      ? `: ${parsed.version}`
      : '';
    throw new Error(`Unsupported credentials.json version${verLabel}`);
  }
  const generations = parsed.grant_generations && typeof parsed.grant_generations === 'object' ? parsed.grant_generations : undefined;
  return {
    version: parsed.version,
    clients: Array.isArray(parsed.clients) ? parsed.clients : [],
    credentials:
      parsed.credentials && typeof parsed.credentials === 'object'
        ? (parsed.credentials as Record<string, CredentialEntry>)
        : {},
    ...(generations ? { grant_generations: generations } : {}),
  };
}

/**
 * The vault file as this process can read it now, without a promise. `null` means that the file is encrypted and this
 * computer's machine key doesn't open it; `keyFile` is the file that key is in.
 */
export function readVaultFileNow(raw: string): { file: VaultFileShape | null; keyFile: string | null } {
  const sealed = parseSealedVault(raw);
  if (!sealed) return { file: parseVaultFile(raw), keyFile: null };
  const open = openHere(sealed);
  return { file: open && parseVaultFile(open.text), keyFile: sealed.machine_key.path };
}

/** Whether any single provider holds more than one provider-wide (non-account-scoped) client record. */
export function hasMultipleWideClients(clients: readonly ProviderClientRecord[]): boolean {
  const seen = new Set<string>();
  for (const c of clients) {
    if (typeof c.account === 'string' && c.account.length > 0) continue;
    if (seen.has(c.provider)) return true;
    seen.add(c.provider);
  }
  return false;
}

/**
 * The version a shape must be written as:
 * - 3 when any provider holds multiple provider-wide client records, because v1/v2
 *   binaries overwrite all provider-wide records of a provider on the next write.
 * - 2 when it holds any per-account client record (v1 refuses v2).
 * - 1 otherwise.
 */
export function vaultVersionFor(shape: Pick<VaultFileShape, 'clients'>): 1 | 2 | 3 {
  if (hasMultipleWideClients(shape.clients)) return 3;
  return shape.clients.some((c) => typeof c.account === 'string' && c.account.length > 0) ? 2 : 1;
}

function sameClientSlot(a: ProviderClientRecord, b: ProviderClientRecord): boolean {
  return a.provider === b.provider && (a.account ?? '') === (b.account ?? '');
}

/**
 * Updates `shape.clients` for `rec`: per-account records replace only their own
 * account slot; provider-wide BYO records replace any same-id record and prune
 * unreferenced stale provider-wide clients while retaining every provider-wide
 * client still referenced by an existing credential (pinning legacy unbound BYO
 * entries to the sole prior client first so sibling accounts stay refreshable).
 */
function upsertClientRecord(shape: VaultFileShape, rec: ProviderClientRecord): void {
  if (rec.account) {
    shape.clients = shape.clients.filter((c) => !sameClientSlot(c, rec));
    shape.clients.push(rec);
    return;
  }
  const priorWide = shape.clients.filter((c) => c.provider === rec.provider && !c.account);
  if (priorWide.length === 1 && priorWide[0]!.client_id !== rec.client_id) {
    for (const entry of Object.values(shape.credentials)) {
      if (entry.provider === rec.provider && entry.client_ref === 'byo' && !entry.meta.client_id) {
        entry.meta.client_id = priorWide[0]!.client_id;
      }
    }
  }
  const referencedIds = new Set<string>();
  for (const entry of Object.values(shape.credentials)) {
    if (entry.provider === rec.provider && entry.client_ref === 'byo' && entry.meta.client_id) {
      referencedIds.add(entry.meta.client_id);
    }
  }
  shape.clients = shape.clients.filter((c) => {
    if (c.provider !== rec.provider || c.account) return true;
    if (c.client_id === rec.client_id) return false;
    return referencedIds.has(c.client_id);
  });
  shape.clients.push(rec);
}

const LOCK_WAIT_MS = 5_000;
/** No network call runs inside the vault lock, so a holder this old is gone. */
const LOCK_STALE_MS = 60_000;

interface LockOwner { pid: number; nonce: string; at: number }

function readLockOwner(lockPath: string): LockOwner | null {
  try {
    const o = JSON.parse(readFileSync(lockPath, 'utf-8')) as Partial<LockOwner>;
    return typeof o.pid === 'number' && typeof o.nonce === 'string' && typeof o.at === 'number' ? (o as LockOwner) : null;
  } catch { // silent-read-ok: a lock file that is gone or half-written has no owner to judge; the caller retries or judges it by age
    return null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** A steal takes microseconds, so a steal guard this old was left by a stealer that died. */
const STEAL_GUARD_STALE_MS = 5_000;

/**
 * Takes over a lock whose holder is dead (or older than LOCK_STALE_MS). Only
 * one process steals at a time (an exclusive `.steal` guard), and it removes
 * the lock only while the file there is still the one it judged stale, so a
 * successor's live lock is never moved or removed. Returns false while another
 * process holds the guard, so the caller waits instead of spinning.
 */
function stealStaleLock(lockPath: string, judged: LockOwner | null, mtimeMs: number): boolean {
  const guard = `${lockPath}.steal`;
  try {
    closeSync(openSync(guard, 'wx', 0o600));
  } catch {
    try {
      if (Date.now() - lstatSync(guard).mtimeMs > STEAL_GUARD_STALE_MS) rmSync(guard, { force: true });
    } catch { /* silent-read-ok: the guard was released while we looked; the caller retries */ }
    return false;
  }
  try {
    const got = readLockOwner(lockPath);
    let same = false;
    if (judged) same = got?.nonce === judged.nonce;
    else {
      try { same = got === null && Math.abs(lstatSync(lockPath).mtimeMs - mtimeMs) < 1; } catch { /* silent-read-ok: the lock is already gone; nothing to remove */ }
    }
    if (same) rmSync(lockPath, { force: true });
    return same;
  } finally {
    rmSync(guard, { force: true });
  }
}

class VaultLockLost extends CredentialError {}

/**
 * Refuses a write whose lock was taken over, for example while the computer
 * slept: what it read may be older than what is saved now.
 */
function assertLockHeld(lockPath: string, nonce: string): void {
  if (readLockOwner(lockPath)?.nonce !== nonce) {
    throw new VaultLockLost('vault_lock_busy', ` (${lockPath} was taken over while this save was paused; nothing was changed)`);
  }
}

/**
 * Cross-process mutation lock for the vault's read-modify-write. It fails
 * closed: when the lock cannot be taken within LOCK_WAIT_MS, or the lock file
 * cannot be created at all, the write is refused with vault_lock_busy and
 * nothing is written or issued unlocked. Only a lock whose holder process is
 * gone, or one older than LOCK_STALE_MS, is taken over. `fn` calls
 * `assertHeld` right before it changes the file. Exported for tests.
 */
export function withVaultLock<T>(vaultPath: string, fn: (assertHeld: () => void) => T, waitMs: number = LOCK_WAIT_MS): T {
  const lockPath = `${vaultPath}.lock`;
  mkdirSync(dirname(vaultPath), { recursive: true });
  const me: LockOwner = { pid: process.pid, nonce: randomBytes(8).toString('hex'), at: Date.now() };
  const deadline = Date.now() + waitMs;
  for (;;) {
    let fd: number;
    try {
      fd = openSync(lockPath, 'wx', 0o600);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw new CredentialError('vault_lock_busy', ` (${lockPath}: ${code ?? 'unknown error'})`, e);
      let mtimeMs: number | null = null;
      try {
        mtimeMs = lstatSync(lockPath).mtimeMs;
      } catch (statErr) {
        const statCode = (statErr as NodeJS.ErrnoException).code;
        if (statCode === 'ENOENT') continue;
        if (Date.now() > deadline) throw new CredentialError('vault_lock_busy', ` (${lockPath}: ${statCode ?? 'lstat failed'})`, statErr);
        const until = Date.now() + 25;
        while (Date.now() < until) { /* brief sync spin — CLI-scale contention */ }
        continue;
      }
      const owner = readLockOwner(lockPath);
      const ownerHere = owner !== null && owner.pid !== process.pid;
      if ((ownerHere && !pidAlive(owner.pid)) || Date.now() - mtimeMs > LOCK_STALE_MS) {
        if (stealStaleLock(lockPath, owner, mtimeMs)) {
          if (Date.now() <= deadline) continue;
        }
      }
      if (Date.now() > deadline) throw new CredentialError('vault_lock_busy', ` (${lockPath} held${owner ? ` by pid ${owner.pid}` : ''})`);
      const until = Date.now() + 25;
      while (Date.now() < until) { /* brief sync spin — CLI-scale contention */ }
      continue;
    }
    try {
      writeSync(fd, JSON.stringify(me));
    } finally {
      closeSync(fd);
    }
    break;
  }
  try {
    return fn(() => assertLockHeld(lockPath, me.nonce));
  } finally {
    if (readLockOwner(lockPath)?.nonce === me.nonce) rmSync(lockPath, { force: true });
  }
}

async function readLockOwnerAsync(lockPath: string): Promise<LockOwner | null> {
  try {
    const raw = await fsPromises.readFile(lockPath, 'utf-8');
    const o = JSON.parse(raw) as Partial<LockOwner>;
    return typeof o.pid === 'number' && typeof o.nonce === 'string' && typeof o.at === 'number' ? (o as LockOwner) : null;
  } catch { // silent-read-ok: a lock file that is gone or half-written has no owner to judge; the caller retries or judges it by age
    return null;
  }
}

async function stealStaleLockAsync(lockPath: string, judged: LockOwner | null, mtimeMs: number): Promise<boolean> {
  const guard = `${lockPath}.steal`;
  let guardHandle: Awaited<ReturnType<typeof fsPromises.open>> | null = null;
  try {
    guardHandle = await fsPromises.open(guard, 'wx', 0o600);
    await guardHandle.close();
    guardHandle = null;
  } catch {
    try {
      const st = await fsPromises.lstat(guard);
      if (Date.now() - st.mtimeMs > STEAL_GUARD_STALE_MS) await fsPromises.rm(guard, { force: true });
    } catch { /* silent-read-ok: the guard was released while we looked; the caller retries */ }
    return false;
  }
  try {
    const got = await readLockOwnerAsync(lockPath);
    let same = false;
    if (judged) same = got?.nonce === judged.nonce;
    else {
      try {
        const st = await fsPromises.lstat(lockPath);
        same = got === null && Math.abs(st.mtimeMs - mtimeMs) < 1;
      } catch { /* silent-read-ok: the lock is already gone; nothing to remove */ }
    }
    if (same) await fsPromises.rm(lockPath, { force: true });
    return same;
  } finally {
    await fsPromises.rm(guard, { force: true }).catch(() => {});
  }
}

/**
 * Non-blocking cross-process async mutation lock sharing the exact same
 * `<path>.lock` and `.steal` protocol as `withVaultLock`, so CLI and HTTP
 * admin writers serialize safely across and within processes without blocking
 * the event loop. Fails closed with `vault_lock_busy`.
 */
export async function withVaultLockAsync<T>(
  vaultPath: string,
  fn: (assertHeld: () => void) => Promise<T> | T,
  waitMs: number = LOCK_WAIT_MS,
): Promise<T> {
  const lockPath = `${vaultPath}.lock`;
  await fsPromises.mkdir(dirname(vaultPath), { recursive: true });
  const me: LockOwner = { pid: process.pid, nonce: randomBytes(8).toString('hex'), at: Date.now() };
  const deadline = Date.now() + waitMs;
  for (;;) {
    let handle: Awaited<ReturnType<typeof fsPromises.open>> | null = null;
    try {
      handle = await fsPromises.open(lockPath, 'wx', 0o600);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw new CredentialError('vault_lock_busy', ` (${lockPath}: ${code ?? 'unknown error'})`, e);
      let mtimeMs: number | null = null;
      try {
        mtimeMs = (await fsPromises.lstat(lockPath)).mtimeMs;
      } catch (statErr) {
        const statCode = (statErr as NodeJS.ErrnoException).code;
        if (statCode === 'ENOENT') continue;
        if (Date.now() > deadline) {
          throw new CredentialError('vault_lock_busy', ` (${lockPath}: ${statCode ?? 'lstat failed'})`, statErr);
        }
        const jitterMs = 5 + (randomBytes(1)[0]! % 16);
        await new Promise((r) => setTimeout(r, Math.min(jitterMs, Math.max(1, deadline - Date.now()))));
        continue;
      }
      const owner = await readLockOwnerAsync(lockPath);
      const ownerHere = owner !== null && owner.pid !== process.pid;
      if ((ownerHere && !pidAlive(owner.pid)) || Date.now() - mtimeMs > LOCK_STALE_MS) {
        if (await stealStaleLockAsync(lockPath, owner, mtimeMs)) {
          if (Date.now() <= deadline) continue;
        }
      }
      if (Date.now() > deadline) {
        throw new CredentialError('vault_lock_busy', ` (${lockPath} held${owner ? ` by pid ${owner.pid}` : ''})`);
      }
      const jitterMs = 5 + (randomBytes(1)[0]! % 16);
      const remainingMs = Math.max(1, deadline - Date.now());
      await new Promise((r) => setTimeout(r, Math.min(jitterMs, remainingMs)));
      continue;
    }
    try {
      await handle.writeFile(JSON.stringify(me), 'utf-8');
      await handle.close();
    } catch (writeErr) {
      await handle.close().catch(() => {});
      await fsPromises.rm(lockPath, { force: true }).catch(() => {});
      throw writeErr;
    }
    break;
  }
  try {
    return await fn(() => assertLockHeld(lockPath, me.nonce));
  } finally {
    if (readLockOwner(lockPath)?.nonce === me.nonce) {
      try { rmSync(lockPath, { force: true }); } catch { /* silent-read-ok: lock already removed */ }
    }
  }
}

const LEASE_WAIT_MS = 30_000;
const LEASE_STALE_MS = 120_000;

/**
 * The per-grant refresh lease: a lock file beside the vault, recording pid,
 * generation and a nonce, held across the network refresh so two refreshes,
 * in this process or another, never rotate one refresh token at once. It is
 * separate from the vault lock, which is never held across a network call.
 * A holder in this same process is waited for, never taken over. A dead holder's
 * lease is taken over under the same guard as the vault lock, so two waiters
 * can't both remove it and both refresh.
 */
async function acquireRefreshLease(vaultPath: string, id: string, generation: number): Promise<() => void> {
  const leasePath = `${vaultPath}.${createHash('sha256').update(id).digest('hex').slice(0, 12)}.lease`;
  mkdirSync(dirname(vaultPath), { recursive: true });
  const nonce = randomBytes(8).toString('hex');
  const deadline = Date.now() + LEASE_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(leasePath, 'wx', 0o600);
      try { writeSync(fd, JSON.stringify({ pid: process.pid, generation, nonce, at: Date.now() })); } finally { closeSync(fd); }
      return () => { if (readLockOwner(leasePath)?.nonce === nonce) rmSync(leasePath, { force: true }); };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw new CredentialError('refresh_lease_busy', ` (${code ?? 'unknown error'})`, e);
    }
    const holder = readLockOwner(leasePath);
    let mtimeMs = 0;
    try { mtimeMs = statSync(leasePath).mtimeMs; } catch { continue; }
    const dead = holder !== null && holder.pid !== process.pid && !pidAlive(holder.pid);
    if ((dead || Date.now() - mtimeMs > LEASE_STALE_MS) && stealStaleLock(leasePath, holder, mtimeMs)) continue;
    if (Date.now() > deadline) throw new CredentialError('refresh_lease_busy', ` for ${id}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** The ids of the provider keys GBrain was ever allowed to call with, and since when; no secrets. */
export const usedKeysPath = (vaultPath: string): string => join(dirname(vaultPath), 'used-provider-keys.json');

/**
 * A key in this record that is no longer allowed was stopped by its owner, so its provider refuses instead of handing
 * its work to another one (ai/saved-provider-keys.ts). It is a file of its own because an older gbrain rewrites
 * credentials.json without the fields it doesn't know.
 */
export function readUsedKeys(vaultPath: string): Record<string, string> {
  const path = usedKeysPath(vaultPath);
  let raw: string;
  try { raw = readFileSync(path, 'utf-8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error(`${path} can't be read. Fix its permissions, then retry.`);
  }
  let parsed: unknown = null;
  try { parsed = JSON.parse(raw); } catch { /* silent-read-ok: refused by name just below */ }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${path} is damaged. Move it aside, then retry.`);
  return parsed as Record<string, string>;
}

/** The record, or null when it can't be read: every provider then counts as used, and other writes to the vault go on. */
function usedKeysOrNull(vaultPath: string): Record<string, string> | null {
  try { return readUsedKeys(vaultPath); } catch { return null; } // silent-read-ok: savedKeyStatuses reports it as 'unreadable'
}

export const OWNER_DETAILS = ['url', 'username', 'title', 'saved_as'] as const;

/** Writes `entry` (or, null, removes `id`). The owner's no carries over to the next key, and so do the details they saved with this one and the GitHub sources they allowed when both keys are switched on. */
function setEntry(shape: VaultFileShape, id: string, entry: CredentialEntry | null): void {
  if (!entry) { delete shape.credentials[id]; return; }
  const before = shape.credentials[id]?.meta;
  const kept: Partial<CredentialMetaFields> = {};
  if (before?.use_declined_at && !entry.meta.use_allowed_at) kept.use_declined_at = before.use_declined_at;
  if (before?.use_allowed_at && entry.meta.use_allowed_at && before.github_sources) kept.github_sources = before.github_sources;
  for (const field of OWNER_DETAILS) if (before?.[field] !== undefined) kept[field] = before[field];
  shape.credentials[id] = { ...entry, meta: { ...kept, ...entry.meta } };
}

export class FileVaultBackend implements GrantVault {
  constructor(readonly path: string = credentialsPath()) {}

  leaseRefresh(id: string, generation: number): Promise<() => void> {
    return acquireRefreshLease(this.path, id, generation);
  }

  /** How each shape read from an encrypted file is written back. */
  private readonly seals = new WeakMap<VaultFileShape, VaultSeal>();

  private async read(): Promise<VaultFileShape> {
    if (!existsSync(this.path)) return emptyVault();
    const raw = readFileSync(this.path, 'utf-8');
    if (raw.trim() === '') return emptyVault();
    const sealed = parseSealedVault(raw);
    if (!sealed) return this.parse(raw);
    const { text, ...seal } = await openSealed(this.path, sealed);
    const shape = this.parse(text);
    this.seals.set(shape, seal);
    return shape;
  }

  private parse(raw: string): VaultFileShape {
    try {
      return parseVaultFile(raw);
    } catch (e) {
      // Never echo raw JSON.parse error messages: Bun quotes unquoted tokens from
      // the corrupt file, which would leak stored secrets into stderr or traces.
      const reason =
        e instanceof SyntaxError
          ? 'invalid JSON'
          : e instanceof Error && e.message.startsWith('Unsupported credentials.json version')
            ? e.message
            : 'invalid vault format';
      throw new Error(
        `Credential vault at ${this.path} is unreadable (${reason}). ` +
          `Refusing to overwrite it — inspect or move the file, then retry.`,
      );
    }
  }

  /**
   * 0600 discipline: atomicWriteFileSync opens a unique random UUID staging
   * sibling with O_EXCL, fchmod-s the descriptor to 0600 before writing bytes,
   * fsyncs, and atomically renames over this.path — no empty-file window and
   * no world/group-readable window.
   */
  private async write(shape: VaultFileShape, assertHeld: () => void): Promise<void> {
    mkdirSync(dirname(this.path), { recursive: true });
    const out: VaultFileShape = { ...shape, version: vaultVersionFor(shape) };
    const text = JSON.stringify(out, null, 2) + '\n';
    const old = existsSync(this.path) ? readFileSync(this.path, 'utf-8') : '';
    assertHeld(); // before the checks below: they compare that file with what this change read
    if (isRemoteSignIn(old)) throw new CredentialError('creds_internal', ' (this file holds the sign-in to a remote brain, not saved keys, so nothing was written over it)');
    let seal = this.seals.get(shape);
    if (seal) seal = await sealInUse(this.path, seal, assertHeld);
    else {
      if (parseSealedVault(old)) throw new CredentialError('creds_internal', ' (refusing to write an encrypted file without its encryption)');
      seal = await sealForSave(this.path, old.trim() !== '', assertHeld) ?? undefined;
    }
    const next = seal ? sealVault(text, seal) : text;
    const allowed = Object.values(shape.credentials).flatMap(e => e.meta.use_allowed_at ? [[e.id, e.meta.use_allowed_at]] : []);
    if (allowed.length > 0) {
      const used = usedKeysOrNull(this.path);
      if (used && allowed.some(([id]) => !used[id!])) atomicWriteFileSync(usedKeysPath(this.path), JSON.stringify({ ...Object.fromEntries(allowed), ...used }, null, 2) + '\n', { mode: 0o600, afterStagingFlush: assertHeld });
    }
    replaceFile(this.path, next, assertHeld);
    if (seal) removeStoppedWrites(this.path);
  }

  /** Runs a change under the vault lock. A key that is in no backup of the encrypted store yet is backed up after the lock is free. */
  private async locked<T>(change: (assertHeld: () => void) => Promise<T>): Promise<T> {
    const done = await withVaultLockAsync(this.path, change);
    await backUpStoredKey(this.path);
    return done;
  }

  /** Encrypts the file, and brings its keys up to date after the machine or recovery key changed. */
  encrypt(when: EncryptWhen): Promise<EncryptResult> {
    return withVaultLockAsync(this.path, (assertHeld) => encryptVaultFile(this.path, when, assertHeld));
  }

  /** Whether the file is encrypted, or will be with its first save. */
  encrypted(): Promise<boolean> {
    return savedKeysEncrypted(this.path);
  }

  /** Writes the file back as an older gbrain reads it. */
  decrypt(): Promise<'decrypted' | 'not_encrypted'> {
    return withVaultLockAsync(this.path, (assertHeld) => decryptVaultFile(this.path, assertHeld));
  }

  async get(id: string): Promise<CredentialEntry | null> {
    return (await this.read()).credentials[id] ?? null;
  }

  /** Every entry with its secret, as saved now. */
  async all(): Promise<Record<string, CredentialEntry>> {
    return (await this.read()).credentials;
  }

  async put(entry: CredentialEntry): Promise<void> {
    assertSecretFileUncommitted(this.path);
    await this.locked(async (assertHeld) => {
      const shape = await this.read();
      setEntry(shape, entry.id, entry);
      await this.write(shape, assertHeld);
    });
  }

  async list(filter?: { provider?: string }): Promise<CredentialMeta[]> {
    const shape = await this.read();
    return Object.values(shape.credentials)
      .filter((e) => !filter?.provider || e.provider === filter.provider)
      .map((e) => {
        const meta = redactEntry(e);
        if (meta.refreshable && !hasRefreshClient(e, shape.clients)) {
          const { refreshable: _dropped, ...rest } = meta;
          return rest;
        }
        return meta;
      })
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Deletes the entry; its generation stays recorded so a late refresh can't write a reconnect's slot. */
  async delete(id: string): Promise<boolean> {
    return this.locked(async (assertHeld) => {
      const shape = await this.read();
      const existing = shape.credentials[id];
      if (!existing) return false;
      shape.grant_generations = { ...(shape.grant_generations ?? {}), [id]: Math.max(existing.meta.grant_generation ?? 0, shape.grant_generations?.[id] ?? 0) };
      setEntry(shape, id, null);
      await this.write(shape, assertHeld);
      return true;
    });
  }

  /**
   * Changes several entries in one save, or none when `change` throws or changes nothing. It gets the entries as they are
   * saved now. Every changed or removed one counts as a new generation, as with a single change.
   */
  async changeEntries<T>(change: (entries: Readonly<Record<string, CredentialEntry>>) => { set?: CredentialEntry[]; remove?: string[]; result: T }): Promise<T> {
    assertSecretFileUncommitted(this.path);
    return this.locked(async (assertHeld) => {
      const shape = await this.read();
      const { set = [], remove = [], result } = change(structuredClone(shape.credentials));
      if (set.length + remove.length === 0) return result;
      const last = (id: string) => Math.max(grantGeneration(shape.credentials[id] ?? null) ?? 0, shape.grant_generations?.[id] ?? 0);
      const generations = { ...(shape.grant_generations ?? {}) };
      for (const id of remove) { generations[id] = last(id); delete shape.credentials[id]; }
      for (const entry of set) {
        generations[entry.id] = last(entry.id) + 1;
        shape.credentials[entry.id] = { ...entry, meta: { ...entry.meta, grant_generation: generations[entry.id]! } };
      }
      shape.grant_generations = generations;
      await this.write(shape, assertHeld);
      return result;
    });
  }

  /** The latest provider-wide client (the v1 default); per-account and sibling BYO records are read by id. */
  async getClient(provider: string): Promise<ProviderClientRecord | null> {
    return (await this.read()).clients.findLast((c) => c.provider === provider && !c.account) ?? null;
  }

  async listClients(provider: string): Promise<ProviderClientRecord[]> {
    return (await this.read()).clients.filter((c) => c.provider === provider);
  }

  async getClientById(provider: string, clientId: string, account?: string): Promise<ProviderClientRecord | null> {
    const matches = (await this.read()).clients.filter((c) => c.provider === provider && c.client_id === clientId);
    const own = account ? matches.find((c) => c.account === account.toLowerCase()) : undefined;
    return own ?? matches.find((c) => !c.account) ?? matches[0] ?? null;
  }

  /** Stores `rec` without dropping provider-wide clients still referenced by existing credentials or other accounts' clients. */
  async putClient(rec: ProviderClientRecord): Promise<void> {
    assertSecretFileUncommitted(this.path);
    await this.locked(async (assertHeld) => {
      const shape = await this.read();
      upsertClientRecord(shape, rec);
      await this.write(shape, assertHeld);
    });
  }

  /** Deletes the provider-wide client; per-account records go with their account (deleteAccountClient). */
  async deleteClient(provider: string): Promise<boolean> {
    return this.locked(async (assertHeld) => {
      const shape = await this.read();
      const before = shape.clients.length;
      shape.clients = shape.clients.filter((c) => !(c.provider === provider && !c.account));
      if (shape.clients.length === before) return false;
      await this.write(shape, assertHeld);
      return true;
    });
  }

  async deleteAccountClient(provider: string, account: string): Promise<boolean> {
    const acct = account.trim().toLowerCase();
    return this.locked(async (assertHeld) => {
      const shape = await this.read();
      const before = shape.clients.length;
      shape.clients = shape.clients.filter((c) => !(c.provider === provider && c.account === acct));
      if (shape.clients.length === before) return false;
      await this.write(shape, assertHeld);
      return true;
    });
  }

  /**
   * Atomically removes `id` and, when `purgeClient` is true, removes the account's
   * saved client (even if the grant was already removed earlier) plus any provider-wide
   * issuer that no remaining credential references.
   */
  async disconnectAccount(
    id: string,
    provider: string,
    account: string,
    purgeClient: boolean,
    expectedGeneration?: number | null,
  ): Promise<{ disconnected: boolean; purgedClient: boolean }> {
    const res = await this.disconnectAccountWithEntry(id, provider, account, purgeClient, expectedGeneration);
    return { disconnected: res.disconnected, purgedClient: res.purgedClient };
  }

  async disconnectAccountWithEntry(
    id: string,
    provider: string,
    account: string,
    /** 'account' removes only this account's own client and leaves provider-wide ones alone. */
    purgeClient: boolean | 'account',
    expectedGeneration?: number | null,
  ): Promise<{ disconnected: boolean; purgedClient: boolean; removed: CredentialEntry | null }> {
    const acct = account.trim().toLowerCase();
    return this.locked(async (assertHeld) => {
      const shape = await this.read();
      const removed = shape.credentials[id];
      if (expectedGeneration !== undefined) {
        const currentGen = grantGeneration(removed ?? null);
        if (currentGen !== expectedGeneration) {
          throw new CredentialError('vault_generation_changed', ` for ${id} (read ${String(expectedGeneration)}, now ${String(currentGen)})`);
        }
      }
      if (!removed && !purgeClient) return { disconnected: false, purgedClient: false, removed: null };
      if (removed) {
        shape.grant_generations = {
          ...(shape.grant_generations ?? {}),
          [id]: Math.max(removed.meta.grant_generation ?? 0, shape.grant_generations?.[id] ?? 0),
        };
        setEntry(shape, id, null);
      }
      let purgedClient = false;
      if (purgeClient) {
        const clientsBefore = shape.clients.length;
        const removedWideId = removed?.meta.client_id
          && shape.clients.some((c) => c.provider === provider && !c.account && c.client_id === removed.meta.client_id)
          ? removed.meta.client_id
          : null;
        const remainingByo = Object.values(shape.credentials).filter(
          (e) => e.provider === provider && e.kind === 'oauth2' && e.client_ref === 'byo',
        );
        const referencedWideIds = new Set(
          remainingByo
            .filter((e) => e.meta.client_id && !shape.clients.some(
              (c) => c.provider === provider && c.account === (e.meta.account ?? '').toLowerCase() && c.client_id === e.meta.client_id,
            ))
            .map((e) => e.meta.client_id!),
        );
        const hasUnbound = remainingByo.some((e) => !e.meta.client_id);
        shape.clients = shape.clients.filter((c) => {
          if (c.provider !== provider) return true;
          if (c.account === acct) return false;
          if (c.account || purgeClient === 'account') return true;
          if (hasUnbound) return true;
          if (removedWideId) return c.client_id !== removedWideId || referencedWideIds.has(c.client_id);
          if (removed) return referencedWideIds.size > 0;
          return remainingByo.length > 0;
        });
        purgedClient = shape.clients.length < clientsBefore;
      }
      if (removed || purgedClient) await this.write(shape, assertHeld);
      return { disconnected: Boolean(removed), purgedClient, removed: removed ?? null };
    });
  }

  async commitGrant(input: { entry: CredentialEntry; client?: ProviderClientRecord; expectedGeneration: number | null }): Promise<CredentialEntry> {
    assertSecretFileUncommitted(this.path);
    return this.locked(async (assertHeld) => {
      const shape = await this.read();
      const current = shape.credentials[input.entry.id] ?? null;
      const currentGen = grantGeneration(current);
      if (currentGen !== input.expectedGeneration) {
        throw new CredentialError('vault_generation_changed', ` for ${input.entry.id} (read ${String(input.expectedGeneration)}, now ${String(currentGen)})`);
      }
      const next = Math.max(currentGen ?? 0, shape.grant_generations?.[input.entry.id] ?? 0) + 1;
      const entry: CredentialEntry = { ...input.entry, meta: { ...input.entry.meta, grant_generation: next } };
      if (input.client) {
        upsertClientRecord(shape, input.client);
      }
      setEntry(shape, entry.id, entry);
      shape.grant_generations = { ...(shape.grant_generations ?? {}), [entry.id]: next };
      await this.write(shape, assertHeld);
      return entry;
    });
  }

  /**
   * Atomically writes `entry` under the async vault lock, bumping its
   * `grant_generation` monotonically. When `expectedGeneration` is provided,
   * enforces compare-and-swap identically to `commitGrant`.
   */
  /** `keepSwitchedOff`: a key its owner switched off, or said no to, stays off although `entry` allows it (decided under the lock). */
  async upsertGrant(input: { entry: CredentialEntry; expectedGeneration?: number | null; keepSwitchedOff?: boolean }): Promise<CredentialEntry> {
    assertSecretFileUncommitted(this.path);
    return this.locked(async (assertHeld) => {
      const shape = await this.read();
      const current = shape.credentials[input.entry.id] ?? null;
      const currentGen = grantGeneration(current);
      if (input.expectedGeneration !== undefined && currentGen !== input.expectedGeneration) {
        throw new CredentialError(
          'vault_generation_changed',
          ` for ${input.entry.id} (read ${String(input.expectedGeneration)}, now ${String(currentGen)})`,
        );
      }
      const next = Math.max(currentGen ?? 0, shape.grant_generations?.[input.entry.id] ?? 0) + 1;
      const { use_allowed_at, ...meta } = input.entry.meta;
      const used = usedKeysOrNull(this.path);
      const off = input.keepSwitchedOff && current && !current.meta.use_allowed_at && (current.meta.use_declined_at || !used || used[input.entry.id]);
      const entry: CredentialEntry = { ...input.entry, meta: { ...meta, ...(use_allowed_at && !off ? { use_allowed_at } : {}), grant_generation: next } };
      setEntry(shape, entry.id, entry);
      shape.grant_generations = { ...(shape.grant_generations ?? {}), [entry.id]: next };
      await this.write(shape, assertHeld);
      return entry;
    });
  }

  /**
   * Atomically deletes `id` under the async vault lock, optionally checking
   * `expectedGeneration` before removing.
   */
  async deleteCasWithEntry(id: string, expectedGeneration?: number | null): Promise<{ deleted: boolean; removed: CredentialEntry | null }> {
    return this.locked(async (assertHeld) => {
      const shape = await this.read();
      const existing = shape.credentials[id] ?? null;
      const currentGen = grantGeneration(existing);
      if (expectedGeneration !== undefined && currentGen !== expectedGeneration) {
        throw new CredentialError(
          'vault_generation_changed',
          ` for ${id} (read ${String(expectedGeneration)}, now ${String(currentGen)})`,
        );
      }
      if (!existing) return { deleted: false, removed: null };
      shape.grant_generations = {
        ...(shape.grant_generations ?? {}),
        [id]: Math.max(existing.meta.grant_generation ?? 0, shape.grant_generations?.[id] ?? 0),
      };
      setEntry(shape, id, null);
      await this.write(shape, assertHeld);
      return { deleted: true, removed: existing };
    });
  }

  async deleteCas(id: string, expectedGeneration?: number | null): Promise<boolean> {
    return (await this.deleteCasWithEntry(id, expectedGeneration)).deleted;
  }

  /**
   * Lets GBrain call the provider with a saved key, or stops it and keeps the key. A stop also ends every GitHub
   * source's yes. Returns null when there is no such entry. Counts as a new generation, so a save prepared before the switch is refused; `expectedGeneration` refuses a
   * yes that was given for a key replaced since.
   */
  setProviderKeyUse(id: string, allowed: boolean, expectedGeneration?: number | null): Promise<CredentialEntry | null> {
    return this.changeMeta(id, ({ use_allowed_at: on, use_declined_at: _declined, github_sources, ...meta }) => ({
      ...meta, [allowed ? 'use_allowed_at' : 'use_declined_at']: new Date().toISOString(), ...(allowed && on && github_sources ? { github_sources } : {}),
    }), expectedGeneration);
  }

  /**
   * Changes one entry under the vault lock. `change` gets it and the highest generation its id ever had, and answers what
   * to write: an entry, null to remove it, undefined to leave it. The caller can hold another lock, so it calls
   * `backUpStoredKey` itself once that is free.
   */
  async changeEntry(id: string, change: (current: CredentialEntry | null, highest: number) => CredentialEntry | null | undefined): Promise<void> {
    await withVaultLockAsync(this.path, async (assertHeld) => {
      const shape = await this.read();
      const current = shape.credentials[id] ?? null;
      const highest = Math.max(grantGeneration(current) ?? 0, shape.grant_generations?.[id] ?? 0);
      const next = change(current, highest);
      if (next === undefined || (next === null && !current)) return;
      if (next) assertSecretFileUncommitted(this.path);
      shape.grant_generations = { ...(shape.grant_generations ?? {}), [id]: Math.max(highest, grantGeneration(next) ?? 0) };
      setEntry(shape, id, next);
      await this.write(shape, assertHeld);
    });
  }

  /** Changes what is saved about an entry and never its secret. Same generation rules as `setProviderKeyUse`; null when there is no such entry. */
  async changeMeta(id: string, change: (meta: CredentialMetaFields) => CredentialMetaFields, expectedGeneration?: number | null): Promise<CredentialEntry | null> {
    return this.locked(async (assertHeld) => {
      const shape = await this.read();
      const current = shape.credentials[id];
      if (!current) return null;
      const currentGen = grantGeneration(current);
      if (expectedGeneration !== undefined && currentGen !== expectedGeneration) {
        throw new CredentialError('vault_generation_changed', ` for ${id} (read ${String(expectedGeneration)}, now ${String(currentGen)})`);
      }
      const next = Math.max(currentGen ?? 0, shape.grant_generations?.[id] ?? 0) + 1;
      const entry: CredentialEntry = { ...current, meta: { ...change(current.meta), grant_generation: next } };
      setEntry(shape, id, entry);
      shape.grant_generations = { ...(shape.grant_generations ?? {}), [id]: next };
      await this.write(shape, assertHeld);
      return entry;
    });
  }

  /**
   * The owner's yes or no (null) to one GitHub source reading with the saved key. A yes also switches the key on, for
   * this source only. Returns null when no GitHub key is saved. Counts as a new generation; `expectedGeneration` refuses
   * a yes that was being given while the key or any source's yes changed.
   */
  async setGitHubSourceUse(sourceId: string, yes: GitHubSourceYes | null, expectedGeneration?: number | null): Promise<CredentialEntry | null> {
    const id = 'github:default';
    return this.locked(async (assertHeld) => {
      const shape = await this.read();
      const current = shape.credentials[id];
      if (!current) return null;
      const currentGen = grantGeneration(current);
      if (expectedGeneration !== undefined && currentGen !== expectedGeneration) {
        throw new CredentialError('vault_generation_changed', ` for ${id} (read ${String(expectedGeneration)}, now ${String(currentGen)})`);
      }
      const next = Math.max(currentGen ?? 0, shape.grant_generations?.[id] ?? 0) + 1;
      const { [sourceId]: _before, ...others } = (current.meta.use_allowed_at && current.meta.github_sources) || {};
      const now = new Date().toISOString();
      const meta: CredentialMetaFields = { ...current.meta, github_sources: yes ? { ...others, [sourceId]: { ...yes, allowed_at: now } } : others, grant_generation: next };
      if (yes && !meta.use_allowed_at) {
        delete meta.use_declined_at;
        meta.use_allowed_at = now;
      }
      shape.grant_generations = { ...(shape.grant_generations ?? {}), [id]: next };
      shape.credentials[id] = { ...current, meta };
      await this.write(shape, assertHeld);
      return shape.credentials[id]!;
    });
  }

  async casUpdateTokens(id: string, expectedGeneration: number, patch: { secret: Partial<CredentialSecret>; meta: Partial<CredentialMetaFields> }): Promise<CredentialEntry> {
    let seen: string | undefined;
    const save = () => this.locked(async (assertHeld) => {
      const shape = await this.read();
      const current = shape.credentials[id];
      if (!current) throw new CredentialError('not_connected', ` for ${id} (removed mid-refresh)`);
      const gen = grantGeneration(current);
      if (gen !== expectedGeneration) {
        throw new CredentialError('vault_generation_changed', ` for ${id} (read ${expectedGeneration}, now ${String(gen)})`);
      }
      const secret = JSON.stringify(current.secret);
      if (seen !== undefined && seen !== secret) return current;
      seen = secret;
      const updated: CredentialEntry = {
        ...current,
        secret: { ...current.secret, ...patch.secret },
        meta: { ...current.meta, ...patch.meta, grant_generation: current.meta.grant_generation ?? 0 },
      };
      if (current.meta.grant_generation === undefined) delete (updated.meta as { grant_generation?: number }).grant_generation;
      shape.credentials[id] = updated;
      await this.write(shape, assertHeld);
      return updated;
    });
    // Google may have replaced the refresh token already, so this save is tried once more, unless a newer refresh was saved in the meantime.
    return save().catch((e: unknown) => { if (e instanceof VaultLockLost) return save(); throw e; });
  }
}

/** The default vault for CLI/self-host callers. */
export function openVault(): CredentialVault {
  return new FileVaultBackend();
}
