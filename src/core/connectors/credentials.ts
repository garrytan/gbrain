/**
 * credentials.ts — the saved sign-ins of the outbound connectors: Slack, ChatGPT, Claude, Fireflies and iMessage.
 *
 * Session cookies and tokens are password-equivalent. They never reach the database, `sources.config` or an op's answer;
 * `connectors status` shows only where one comes from and when it expires.
 *
 * Two places hold them:
 *  - `~/.gbrain/connectors/<provider>.json`, readable text at 0600: the one sign-in of a service while encryption is off.
 *  - the vault (creds/vault.ts), entry `<provider>:<account>`: every sign-in once encryption is on, and always the ones
 *    with a name of their own.
 *
 * A readable file that is still there when encryption is on is copied into the vault, and from then on the copy in the
 * vault is used. The file goes once a sign-in that this process read from the vault has worked. A file with another
 * secret was written later, by an older gbrain or by a person, so it goes first and is taken over again.
 *
 * Changes take the lock of the provider's file first and the vault's inside it.
 *
 * Environment variables come before both, for the sign-in `default` only:
 *   GBRAIN_CONNECTOR_<PROVIDER>_COOKIE / _TOKEN
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { atomicWriteFileSync, validateAtomicStagingPath } from '../atomic-write.ts';
import { gbrainPath } from '../config.ts';
import { CredentialError } from '../creds/errors.ts';
import { assertSecretFileUncommitted } from '../creds/git-guard.ts';
import { backUpStoredKey, isRemoteSignIn, replaceFile } from '../creds/vault-custody.ts';
import { credentialId, FileVaultBackend, readVaultFileNow, withVaultLock, withVaultLockAsync, type CredentialEntry } from '../creds/vault.ts';
import { parseSealedVault } from '../creds/vault-seal.ts';
import { isTokenProviderName, TOKEN_PROVIDER_NAMES, type ConnectorCredential, type CredentialProviderName, type HelperTokenProviderName, type ResolvedCredential, type TokenProviderName } from './types.ts';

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

/** Where the readable file really is, when its name is a link. Another program may keep that one, so GBrain neither takes it over nor removes it, and names it. */
function linkedFile(provider: CredentialProviderName, gbrainHome?: string): string | null {
  const path = credentialPath(provider, gbrainHome);
  try { if (!lstatSync(path).isSymbolicLink()) return null; } catch { return null; } // silent-read-ok: no such file
  try { return realpathSync(path); } catch { return resolve(dirname(path), readlinkSync(path)); } // silent-read-ok: that file is away, and can come back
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

/** The sign-in a service has when nobody named one. */
export const DEFAULT_ACCOUNT = 'default';
/** Every service whose sign-in is kept here. */
export const SIGN_IN_PROVIDERS: readonly CredentialProviderName[] = ['chatgpt', 'claude', 'perplexity', ...TOKEN_PROVIDER_NAMES, 'imessage'];
export const isSignInProvider = (name: string): name is CredentialProviderName => (SIGN_IN_PROVIDERS as readonly string[]).includes(name);

/** The name of one of several sign-ins, as it is saved. */
export function signInAccount(name: string | undefined): string {
  const account = (name ?? DEFAULT_ACCOUNT).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._@+-]{0,127}$/.test(account)) throw new CredentialError('creds_input_invalid', ' (an account name has letters, digits and . _ @ + - only, and at most 128 of them)');
  return account;
}

const vaultPath = (gbrainHome?: string): string => join(dirname(connectorsDir(gbrainHome)), 'credentials.json');
const idOf = (provider: CredentialProviderName, account: string): string => credentialId(provider, account);

/** The readable file's sign-in, or null when there is none or it isn't one. One written by hand can lack the provider and the date. */
function readPlain(provider: CredentialProviderName, gbrainHome?: string): ConnectorCredential | null {
  const path = credentialPath(provider, gbrainHome);
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<ConnectorCredential> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || (parsed.provider !== undefined && parsed.provider !== provider)) return null;
    if (![parsed.accessToken, parsed.refreshToken, parsed.cookie].some(secret => typeof secret === 'string' && secret.trim() !== '')) return null;
    return { ...parsed, provider, ...(Number.isNaN(Date.parse(String(parsed.savedAt))) ? { savedAt: statSync(path).mtime.toISOString() } : {}) } as ConnectorCredential;
  } catch { // silent-read-ok: a missing or damaged file is no sign-in, and readableSignIns names a damaged one
    return null;
  }
}

const secretsOf = (cred: ConnectorCredential): Array<string | null> => [cred.accessToken ?? null, cred.refreshToken ?? null, cred.cookie ?? null];
const digestOf = (cred: ConnectorCredential): string => createHash('sha256').update(JSON.stringify(secretsOf(cred))).digest('hex');
const sameSecrets = (a: ConnectorCredential, b: ConnectorCredential): boolean => isDeepStrictEqual(secretsOf(a), secretsOf(b));
const defined = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

function toEntry(cred: ConnectorCredential, account: string, generation: number | undefined, replaces: string | undefined): CredentialEntry {
  const { account: _account, grantGeneration: _generation, label, verificationStatus, lastVerifiedAt, lastUsedAt, ...sign_in } = cred;
  return {
    id: idOf(cred.provider, account), provider: cred.provider, kind: cred.strategy === 'api-token' ? 'api_key' : 'bearer', client_ref: 'byo',
    secret: { sign_in: defined(sign_in) },
    meta: defined({ account, connected_at: cred.savedAt, grant_generation: generation, label, verification_status: verificationStatus, last_verified_at: lastVerifiedAt, last_used_at: lastUsedAt, replaces_file: replaces }),
  };
}

/** An entry as a sign-in. A plain key under a service's name (`creds set`, `creds import`) counts for the services that take one, unless it belongs to a service the owner named with its own address. */
function fromEntry(entry: CredentialEntry): ConnectorCredential | null {
  const provider = entry.provider as CredentialProviderName, { sign_in, token } = entry.secret, { meta } = entry;
  const account = entry.id.slice(provider.length + 1);
  const cred: ConnectorCredential | null = sign_in && sign_in.provider === provider ? sign_in
    : !sign_in && token && !meta.service_login && (isTokenProviderName(provider) || provider === 'imessage') ? { provider, strategy: 'api-token', accessToken: token, savedAt: meta.connected_at } : null;
  return cred && defined({
    ...cred, account: account !== DEFAULT_ACCOUNT ? account : undefined, grantGeneration: meta.grant_generation, label: meta.label,
    verificationStatus: meta.verification_status, lastVerifiedAt: meta.last_verified_at, lastUsedAt: meta.last_used_at,
  });
}

/** Whether the readable file is used before the entry: it has another secret, and isn't an old one that was put back. */
function fileGoesFirst(file: ConnectorCredential, entry: CredentialEntry): boolean {
  return entry.meta.replaces_file !== digestOf(file) && !(entry.secret.sign_in && Date.parse(file.savedAt) < Date.parse(entry.meta.connected_at));
}

interface Found { file: ConnectorCredential | null; entry: CredentialEntry | null; used: ConnectorCredential | null; from: 'file' | 'vault' | null; locked: boolean }

/** What is saved for one sign-in, and which copy is used. `locked`: the vault can't be opened here, so there may be more. */
function find(provider: CredentialProviderName, account: string, gbrainHome?: string): Found {
  const file = account === DEFAULT_ACCOUNT ? readPlain(provider, gbrainHome) : null;
  const vault = vaultNow(gbrainHome);
  const entry = vault?.credentials[idOf(provider, account)] ?? null, saved = entry && fromEntry(entry);
  const from = file && (!saved || fileGoesFirst(file, entry!)) ? 'file' : saved ? 'vault' : null;
  return { file, entry, used: from === 'file' ? file : from ? saved : null, from, locked: vault === null };
}
interface VaultNow { credentials: Record<string, CredentialEntry>; generations: Record<string, number> }
const NO_VAULT: VaultNow = { credentials: {}, generations: {} };
/** Whether encryption was ever turned on here. A folder this account can't look into counts as yes. */
function custodyUsed(gbrainHome?: string): boolean {
  try { return statSync(join(dirname(connectorsDir(gbrainHome)), 'custody', 'state.json')) !== undefined; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
}
/** Whether the vault was read and is damaged, although encryption was never on. Signing in and out then change the readable file, and the damaged one stays as it is. One that can't be read may be encrypted. */
function damagedUnencrypted(gbrainHome?: string): boolean {
  if (custodyUsed(gbrainHome) || vaultNow(gbrainHome) !== null) return false;
  let raw: string;
  try { raw = readFileSync(vaultPath(gbrainHome), 'utf8'); } catch { return false; } // silent-read-ok: creds status names the file and what is wrong with it
  if (/"(?:key_id|locked_key|machine_key)"/.test(raw)) return false;
  try { JSON.parse(raw); return false; } catch { return true; } // silent-read-ok: creds status and doctor name the damaged file
}
/** The vault as it can be read at once. Null: it is encrypted or damaged and doesn't open here. The sign-in to a remote brain under that name holds no vault. */
function vaultNow(gbrainHome?: string): VaultNow | null {
  let raw: string;
  try { raw = readFileSync(vaultPath(gbrainHome), 'utf8'); } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? NO_VAULT : null; }
  if (raw.trim() === '' || isRemoteSignIn(raw)) return NO_VAULT;
  try {
    const { file } = readVaultFileNow(raw);
    return file && { credentials: file.credentials, generations: file.grant_generations ?? {} };
  } catch { return null; } // silent-read-ok: null makes whoever needs the sign-in refuse by name
}
function requireOpen(found: Found): void {
  if (found.locked) throw new CredentialError('vault_key_unavailable', ' (a saved sign-in can be in credentials.json, and gbrain creds status says whether that file is damaged or unreadable)');
}

/** The digest of each sign-in this process last read from the vault, so only one that was really used from there proves it. */
const readFromVault = new Map<string, string>();
const proofKey = (provider: CredentialProviderName, account: string, gbrainHome?: string): string => `${vaultPath(gbrainHome)}\n${idOf(provider, account)}`;

/** The saved sign-in to use, whatever the environment says, or null. Throws `vault_key_unavailable` when there is none outside a vault that can't be opened here. */
export function savedSignIn(provider: CredentialProviderName, name?: string, gbrainHome?: string): { cred: ConnectorCredential; source: 'file' | 'vault' } | null {
  const account = signInAccount(name), found = find(provider, account, gbrainHome), key = proofKey(provider, account, gbrainHome);
  readFromVault.delete(key);
  if (!found.used) { requireOpen(found); return null; }
  if (found.from === 'vault') readFromVault.set(key, digestOf(found.used));
  return { cred: found.used, source: found.from! };
}

/** What a stopped write of the readable file left beside it, also in a folder that was moved since. */
function stoppedWrites(provider: CredentialProviderName, gbrainHome?: string): string[] {
  const folder = connectorsDir(gbrainHome), target = credentialPath(provider, gbrainHome);
  return filesIn(folder).filter(name => /\.tmp\.[0-9a-f-]{36}$/.test(name)).map(name => join(folder, name)).filter(path => {
    try { validateAtomicStagingPath(target, path); return true; } catch { /* silent-read-ok: not named after this path, so its first line tells */ }
    try { return readFileSync(path, 'utf8').replace(/^\{\s*/, '').startsWith(`"provider": "${provider}"`); } catch { return false; } // silent-read-ok: it went away meanwhile
  });
}
function filesIn(folder: string): string[] {
  try { return readdirSync(folder); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Every file that can hold this service's sign-in as readable text, a copy somebody made included. */
export function readableCopies(provider: CredentialProviderName, gbrainHome?: string): string[] {
  const folder = connectorsDir(gbrainHome), file = `${provider}.json`;
  return [...new Set([
    ...filesIn(folder).filter(name => name === file || (name.startsWith(`${file}.`) && !/\.(?:lock|steal)$/.test(name))).map(name => join(folder, name)),
    ...stoppedWrites(provider, gbrainHome),
  ])];
}

/** Why a readable copy is still there. `waiting`: its encrypted copy hasn't worked yet. */
export type ReadableWhy = 'waiting' | 'not_taken_over' | 'other_key' | 'service_login' | 'older' | 'not_a_sign_in' | 'extra_copy' | 'linked';
export interface ReadableSignIn { provider: CredentialProviderName; files: string[]; why: ReadableWhy }

/** The sign-ins with a readable copy, and why each one stays. Meaningful once the vault is encrypted. */
export function readableSignIns(gbrainHome?: string): ReadableSignIn[] {
  return SIGN_IN_PROVIDERS.flatMap((provider): ReadableSignIn[] => {
    const files = readableCopies(provider, gbrainHome);
    if (files.length === 0) return [];
    const linked = linkedFile(provider, gbrainHome);
    if (linked) return [{ provider, files: [linked, ...files.filter(path => path !== credentialPath(provider, gbrainHome))], why: 'linked' }];
    const { file, entry, from } = find(provider, DEFAULT_ACCOUNT, gbrainHome);
    const why: ReadableWhy = !file ? existsSync(credentialPath(provider, gbrainHome)) ? 'not_a_sign_in' : 'extra_copy'
      : from === 'vault' ? entry!.meta.replaces_file === digestOf(file) ? 'waiting' : 'older'
        : entry?.meta.service_login ? 'service_login' : entry && !entry.secret.sign_in ? 'other_key' : 'not_taken_over';
    return [{ provider, files, why }];
  });
}

/**
 * Copies a service's readable sign-in into the encrypted vault. The file stays until the copy has worked once
 * (`connectorSignInWorked`). Does nothing while the vault isn't encrypted, or when there is no such file. It never throws:
 * whatever stops it leaves the file in use, and readableSignIns names it. `backUp` is for a caller that backs up the key itself.
 */
export async function takeOverSignIn(provider: CredentialProviderName, gbrainHome?: string, backUp: (path: string) => Promise<unknown> = backUpStoredKey): Promise<void> {
  try {
    if (readableCopies(provider, gbrainHome).length === 0 || linkedFile(provider, gbrainHome)) return;
    const vault = new FileVaultBackend(vaultPath(gbrainHome));
    if (!await vault.encrypted()) return;
    await withVaultLockAsync(credentialPath(provider, gbrainHome), async (assertHeld) => {
      removeStoppedWrites(provider, assertHeld, gbrainHome);
      const file = readPlain(provider, gbrainHome);
      if (!file) return;
      await vault.changeEntry(idOf(provider, DEFAULT_ACCOUNT), (current, highest) => {
        assertHeld();
        const saved = current && fromEntry(current);
        if (current && !current.secret.sign_in) { // somebody saved it under this name: the same key is taken as the copy, another one is never written over
          return saved && sameSecrets(saved, file) && current.meta.replaces_file === undefined ? { ...current, meta: { ...current.meta, replaces_file: digestOf(file) } } : undefined;
        }
        if (current && !fileGoesFirst(file, current)) return undefined;
        const generation = Math.max(file.grantGeneration ?? 0, Math.max(highest, readGenerationWatermark(provider, gbrainHome)) + 1);
        return toEntry(file, DEFAULT_ACCOUNT, generation, digestOf(file));
      });
    });
    await backUp(vault.path);
  } catch { /* silent-read-ok: said above */ }
}

function removeStoppedWrites(provider: CredentialProviderName, assertHeld: () => void, gbrainHome?: string): void {
  const left = stoppedWrites(provider, gbrainHome);
  if (left.length > 0) assertHeld();
  for (const path of left) rmSync(path, { force: true });
}

/**
 * Call after the service accepted a sign-in from `resolveCredential` or `resolveApiToken`. When it came from the
 * encrypted vault, the readable file it came from or replaced goes, once both were read again. Returns whether a file went. It never
 * throws, because the work that used the sign-in has succeeded; the next use tries again.
 */
export async function connectorSignInWorked(provider: CredentialProviderName, account?: string, gbrainHome?: string): Promise<boolean> {
  try {
    const name = signInAccount(account), used = readFromVault.get(proofKey(provider, name, gbrainHome));
    if (name !== DEFAULT_ACCOUNT || used === undefined || !existsSync(credentialPath(provider, gbrainHome)) || linkedFile(provider, gbrainHome)) return false;
    const vault = new FileVaultBackend(vaultPath(gbrainHome));
    return await withVaultLockAsync(credentialPath(provider, gbrainHome), async (assertHeld) => {
      const file = readPlain(provider, gbrainHome), entry = await vault.get(idOf(provider, name)), saved = entry && fromEntry(entry);
      if (!file || !saved || entry.meta.replaces_file !== digestOf(file) || digestOf(saved) !== used) return false;
      if (!parseSealedVault(readFileSync(vault.path, 'utf8'))) return false;
      removeStoppedWrites(provider, assertHeld, gbrainHome);
      assertHeld();
      return unlinkCredentialFile(credentialPath(provider, gbrainHome));
    });
  } catch { return false; } // silent-read-ok: readableSignIns keeps naming the file until it is gone
}

/** Writes the encrypted sign-ins back as the files an older gbrain reads, after the vault itself was decrypted. Returns the ones with a name of their own, which an older gbrain doesn't know. */
export async function returnSignInsToFiles(gbrainHome?: string): Promise<{ returned: CredentialProviderName[]; kept: string[] }> {
  const vault = new FileVaultBackend(vaultPath(gbrainHome)), returned: CredentialProviderName[] = [];
  for (const provider of SIGN_IN_PROVIDERS) {
    const id = idOf(provider, DEFAULT_ACCOUNT), target = credentialPath(provider, gbrainHome);
    if (!vaultNow(gbrainHome)?.credentials[id]?.secret.sign_in) continue;
    ensureDir(gbrainHome);
    assertSecretFileUncommitted(target);
    await withVaultLockAsync(target, async (assertHeld) => {
      const entry = await vault.get(id), cred = entry?.secret.sign_in && fromEntry(entry), file = readPlain(provider, gbrainHome);
      if (!cred || await vault.encrypted()) return; // somebody encrypted it again meanwhile
      if (!file || !fileGoesFirst(file, entry!)) {
        replaceFile(target, JSON.stringify(cred, null, 2) + '\n', assertHeld);
        returned.push(provider);
      }
      await vault.changeEntry(id, current => current && isDeepStrictEqual(current.secret, entry!.secret) ? null : undefined);
    });
  }
  return { returned, kept: Object.values(vaultNow(gbrainHome)?.credentials ?? {}).filter(entry => entry.secret.sign_in).map(entry => entry.id).sort() };
}

/** Every saved sign-in of a service, without its secret. */
export interface ConnectorAccount { account: string; accountId: string | null; accountLabel: string | null; accountKind: 'bot' | 'user' | null; label: string | null; savedAt: string }
export function listConnectorAccounts(provider: CredentialProviderName, gbrainHome?: string): ConnectorAccount[] {
  const names = new Set([DEFAULT_ACCOUNT, ...Object.values(vaultNow(gbrainHome)?.credentials ?? {}).filter(entry => entry.provider === provider).map(entry => entry.id.slice(provider.length + 1))]);
  return [...names].flatMap(account => {
    const cred = find(provider, account, gbrainHome).used;
    return cred ? [{ account, accountId: cred.accountId ?? null, accountLabel: cred.accountLabel ?? null, accountKind: cred.accountKind ?? null, label: cred.label ?? null, savedAt: cred.savedAt }] : [];
  });
}

/** The sign-ins a status names: the saved ones, and `default` when it comes from the environment, can't be read here, or is missing and the only one. */
export function connectorAccountNames(provider: CredentialProviderName): string[] {
  const saved = listConnectorAccounts(provider).map(found => found.account), { resolved, problem } = signInStatus(provider);
  return saved.includes(DEFAULT_ACCOUNT) || (saved.length > 0 && !resolved && !problem) ? saved : [DEFAULT_ACCOUNT, ...saved];
}

function highestGeneration(found: Found, provider: CredentialProviderName, gbrainHome?: string): number {
  return Math.max(found.file?.grantGeneration ?? 0, found.entry?.meta.grant_generation ?? 0, vaultNow(gbrainHome)?.generations[idOf(provider, DEFAULT_ACCOUNT)] ?? 0, readGenerationWatermark(provider, gbrainHome));
}

/** The writers without a promise know only the readable file, so they refuse beside a vault that is or will be encrypted. */
function requireReadableStore(provider: CredentialProviderName, gbrainHome?: string): void {
  const { entry, locked } = find(provider, DEFAULT_ACCOUNT, gbrainHome);
  if (locked || entry || custodyUsed(gbrainHome)) throw new CredentialError('creds_internal', ' (this change has to go through the encrypted store)');
}

export function saveCredential(cred: ConnectorCredential, gbrainHome?: string): void {
  requireReadableStore(cred.provider, gbrainHome);
  if (ENCRYPTED_ONLY.has(cred.provider)) throw new CredentialError('creds_internal', ' (this sign-in has to go through the encrypted store)');
  ensureDir(gbrainHome);
  const target = credentialPath(cred.provider, gbrainHome);
  assertSecretFileUncommitted(target);
  withVaultLock(target, (assertHeld) => {
    const found = find(cred.provider, DEFAULT_ACCOUNT, gbrainHome);
    writeCredentialAtomic(target, { ...cred, grantGeneration: cred.grantGeneration ?? highestGeneration(found, cred.provider, gbrainHome) + 1 }, assertHeld, gbrainHome);
  });
}

/** Saves a sign-in whatever was saved before. */
export async function saveCredentialAsync(cred: ConnectorCredential, opts?: { gbrainHome?: string; waitMs?: number }): Promise<void> {
  await commitConnectorCredentialAsync(cred, opts);
}

/** Perplexity's sign-in opens everything of the account and its terms rule automatic reading out, so it is only ever kept encrypted. */
const ENCRYPTED_ONLY: ReadonlySet<CredentialProviderName> = new Set(['perplexity']);

export const savedOnlyEncrypted = (provider: CredentialProviderName): boolean => ENCRYPTED_ONLY.has(provider);

/** Throws when this sign-in may only be kept encrypted and nothing is set up here for that. */
export async function requireEncryption(provider: CredentialProviderName, gbrainHome?: string): Promise<void> {
  if (savedOnlyEncrypted(provider) && !await new FileVaultBackend(vaultPath(gbrainHome)).encrypted())
    throw new CredentialError('creds_input_invalid', ` (GBrain keeps the sign-in of ${provider} only encrypted, and encryption isn't set up on this computer; set it up once with gbrain custody init --recovery-out <new file>, then sign in again)`);
}

/**
 * Saves a sign-in: into the encrypted vault when there is one or when it has a name of its own, otherwise into the
 * readable file. `expectedGeneration` refuses a save that was prepared before another one. `preserveGeneration` only
 * changes what is known about the saved sign-in (its check dates and label), never its secret. A key the owner saved
 * under the same name without signing in is refused, not replaced, unless `ownKeyToo` says they chose that key.
 */
export async function commitConnectorCredentialAsync(
  cred: ConnectorCredential,
  opts?: { gbrainHome?: string; expectedGeneration?: number | null; preserveGeneration?: boolean; waitMs?: number; ownKeyToo?: boolean },
): Promise<ConnectorCredential> {
  const { provider } = cred, gbrainHome = opts?.gbrainHome, account = signInAccount(cred.account), id = idOf(provider, account);
  const target = credentialPath(provider, gbrainHome), vault = new FileVaultBackend(vaultPath(gbrainHome));
  ensureDir(gbrainHome);
  if (!opts?.preserveGeneration) await requireEncryption(provider, gbrainHome);
  const saved = await withVaultLockAsync(target, async (assertHeld) => {
    const found = find(provider, account, gbrainHome), existing = found.used, unencrypted = account === DEFAULT_ACCOUNT && damagedUnencrypted(gbrainHome);
    if (!unencrypted) requireOpen(found);
    const currentGen = existing ? (existing.grantGeneration ?? 0) : null;
    if (opts?.expectedGeneration !== undefined && currentGen !== opts.expectedGeneration) {
      throw new CredentialError('vault_generation_changed', ` for ${id} (read ${String(opts.expectedGeneration)}, now ${String(currentGen)})`);
    }
    if (opts?.preserveGeneration && existing) {
      const known = defined({
        verificationStatus: cred.verificationStatus ?? existing.verificationStatus, lastVerifiedAt: cred.lastVerifiedAt ?? existing.lastVerifiedAt,
        lastUsedAt: cred.lastUsedAt ?? existing.lastUsedAt, label: cred.label ?? existing.label,
      });
      const next: ConnectorCredential = { ...existing, ...known, grantGeneration: currentGen! };
      if (found.from === 'file') { if (!linkedFile(provider, gbrainHome)) writeCredentialAtomic(target, next, assertHeld, gbrainHome); }
      else await vault.changeEntry(id, current => current && isDeepStrictEqual(current.secret, found.entry!.secret) ? { ...current, meta: { ...current.meta, ...defined({
        verification_status: known.verificationStatus, last_verified_at: known.lastVerifiedAt, last_used_at: known.lastUsedAt, label: known.label,
      }) } } : undefined);
      return next;
    }
    const highest = highestGeneration(found, provider, gbrainHome);
    if (account === DEFAULT_ACCOUNT && (unencrypted || !await vault.encrypted())) {
      assertSecretFileUncommitted(target);
      const next: ConnectorCredential = { ...cred, grantGeneration: highest + 1 };
      delete next.account;
      writeCredentialAtomic(target, next, assertHeld, gbrainHome);
      if (found.entry?.secret.sign_in) await vault.changeEntry(id, current => current?.secret.sign_in ? null : undefined);
      return next;
    }
    let generation = 0;
    await vault.changeEntry(id, (current, inVault) => {
      assertHeld();
      if (opts?.expectedGeneration !== undefined && !isDeepStrictEqual(current, found.entry)) throw new CredentialError('vault_generation_changed', ` for ${id}`);
      if (current && !current.secret.sign_in && !(opts?.ownKeyToo && found.from === 'vault' && isDeepStrictEqual(current, found.entry))) {
        if (current.meta.service_login) throw new CredentialError('creds_input_invalid', ` (${id} is the login of the connected service ${provider}, which this sign-in would delete; save the sign-in under another account name)`);
        throw new CredentialError('creds_input_invalid', ` (${id} is another key, which a new sign-in would delete; remove it first with gbrain creds remove ${id}, or save this sign-in under another account name)`);
      }
      generation = Math.max(highest, inVault) + 1;
      return toEntry(cred, account, generation, found.file ? digestOf(found.file) : undefined);
    });
    const next: ConnectorCredential = defined({ ...cred, account: account === DEFAULT_ACCOUNT ? undefined : account, grantGeneration: generation });
    if (account === DEFAULT_ACCOUNT) {
      const back = find(provider, account, gbrainHome);
      if (back.from !== 'vault' || !sameSecrets(back.used!, next)) throw new CredentialError('creds_internal', ' (the encrypted sign-in did not read back as it was saved, so the one before it stays)');
      // Replaced by its owner, as the file always was by the next save.
      removeStoppedWrites(provider, assertHeld, gbrainHome);
      assertHeld();
      if (!linkedFile(provider, gbrainHome)) unlinkCredentialFile(target);
    }
    return next;
  }, opts?.waitMs);
  await backUpStoredKey(vault.path);
  return saved;
}

/** The saved sign-in that is used, or null when there is none, its file is damaged, or its vault can't be opened here. Never throws. */
export function loadCredential(provider: CredentialProviderName, gbrainHome?: string, account?: string): ConnectorCredential | null {
  return find(provider, account ?? DEFAULT_ACCOUNT, gbrainHome).used;
}

/** Where the used sign-in is: the readable file or the vault. Null when there is none. */
export function signInPath(provider: CredentialProviderName, account?: string, gbrainHome?: string): string | null {
  const { from } = find(provider, account ?? DEFAULT_ACCOUNT, gbrainHome);
  return from === 'vault' ? vaultPath(gbrainHome) : from && credentialPath(provider, gbrainHome);
}

/** Written first when a readable file goes for good: a sign-in saved after this delete must get a higher generation. */
function dropPlain(provider: CredentialProviderName, file: ConnectorCredential | null, assertHeld: () => void, gbrainHome?: string): boolean {
  const target = credentialPath(provider, gbrainHome);
  if (existsSync(target)) writeGenerationWatermark(provider, Math.max(file?.grantGeneration ?? 1, readGenerationWatermark(provider, gbrainHome)), assertHeld, gbrainHome);
  assertHeld();
  return unlinkCredentialFile(target);
}

/** Remove a saved credential under cross-process lock. Returns true if a file was deleted. */
export function deleteCredential(provider: CredentialProviderName, gbrainHome?: string): boolean {
  requireReadableStore(provider, gbrainHome);
  ensureDir(gbrainHome);
  return withVaultLock(credentialPath(provider, gbrainHome), (assertHeld) => dropPlain(provider, readPlain(provider, gbrainHome), assertHeld, gbrainHome));
}

/** Removes every copy of one saved sign-in, the readable one and the one in the vault, and no other key under that name unless `ownKeyToo`. Returns whether there was one. */
export async function deleteCredentialAsync(
  provider: CredentialProviderName,
  opts?: { gbrainHome?: string; expectedGeneration?: number | null; waitMs?: number; account?: string; ownKeyToo?: boolean },
): Promise<boolean> {
  const account = signInAccount(opts?.account), id = idOf(provider, account);
  ensureDir(opts?.gbrainHome);
  return withVaultLockAsync(credentialPath(provider, opts?.gbrainHome), async (assertHeld) => {
    const found = find(provider, account, opts?.gbrainHome);
    if (!found.file || !damagedUnencrypted(opts?.gbrainHome)) requireOpen(found);
    if (opts?.expectedGeneration !== undefined) {
      const currentGen = found.used ? (found.used.grantGeneration ?? 0) : null;
      if (currentGen !== opts.expectedGeneration) {
        throw new CredentialError('vault_generation_changed', ` for ${id} (read ${String(opts.expectedGeneration)}, now ${String(currentGen)})`);
      }
    }
    const inVault = found.entry?.secret.sign_in !== undefined || (opts?.ownKeyToo === true && found.from === 'vault');
    if (inVault) await new FileVaultBackend(vaultPath(opts?.gbrainHome)).changeEntry(id, current => {
      const same = isDeepStrictEqual(current, found.entry);
      if (!same && opts?.expectedGeneration !== undefined) throw new CredentialError('vault_generation_changed', ` for ${id}`);
      return same || current?.secret.sign_in ? null : undefined;
    });
    if (account !== DEFAULT_ACCOUNT) return inVault;
    removeStoppedWrites(provider, assertHeld, opts?.gbrainHome);
    return dropPlain(provider, found.file, assertHeld, opts?.gbrainHome) || inVault;
  }, opts?.waitMs);
}

const ENV_COOKIE = (p: CredentialProviderName) => `GBRAIN_CONNECTOR_${p.toUpperCase()}_COOKIE`;
const ENV_TOKEN = (p: CredentialProviderName) => `GBRAIN_CONNECTOR_${p.toUpperCase()}_TOKEN`;

/** Pure helper returning the canonical environment override names for a connector provider. */
export function connectorEnvVarNames(provider: CredentialProviderName): { cookieEnv: string; tokenEnv: string } {
  return { cookieEnv: ENV_COOKIE(provider), tokenEnv: ENV_TOKEN(provider) };
}

/** The sign-in to use and where it comes from. Null when there is none (the caller answers auth_required). */
export function resolveCredential(provider: CredentialProviderName, account?: string): ResolvedCredential | null {
  const name = signInAccount(account);
  const envCookie = name === DEFAULT_ACCOUNT ? process.env[ENV_COOKIE(provider)]?.trim() : undefined;
  const envToken = name === DEFAULT_ACCOUNT ? process.env[ENV_TOKEN(provider)]?.trim() : undefined;
  if (envCookie || envToken) {
    readFromVault.delete(proofKey(provider, name));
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
  return savedSignIn(provider, name);
}

/** For status: the sign-in to use, and why there may be one that can't be read. */
export function signInStatus(provider: CredentialProviderName, account?: string): { resolved: ResolvedCredential | null; problem: string | null } {
  try { return { resolved: resolveCredential(provider, account), problem: null }; } catch (error) {
    if (error instanceof CredentialError && error.code === 'vault_key_unavailable') return { resolved: null, problem: error.code };
    throw error;
  }
}

/** What to say where a saved sign-in can't be read (`signInStatus` has a `problem`). */
export const SIGN_INS_LOCKED = 'the saved sign-ins do not open here (run gbrain custody doctor, and gbrain creds status to see whether the file is damaged)';

/** The token of a service's readable file, for a setting that still names that file after the encrypted store took it over. */
export function tokenOfTakenOverFile(path: string): string | null {
  const provider = ofFile(path), saved = provider ? savedSignIn(provider) : null;
  return saved?.source === 'vault' ? saved.cred.accessToken ?? null : null;
}
const ofFile = (path: string): CredentialProviderName | undefined => SIGN_IN_PROVIDERS.find(name => resolve(path) === resolve(credentialPath(name)));
/** Call after the service accepted a token from `tokenOfTakenOverFile`, as with `connectorSignInWorked`. */
export async function takenOverFileWorked(path: string): Promise<void> {
  const provider = ofFile(path);
  if (provider) await connectorSignInWorked(provider);
}

/** Where an API token came from: a source's `--token-env` variable, the provider env override, the readable file or the vault. */
export interface ResolvedApiToken { token: string; source: 'token_env' | 'env' | 'file' | 'vault'; name: string; accountKind?: 'bot' | 'user' }

/**
 * An API-token provider's key for a source. A source that names `tokenEnv` reads only that variable (unset fails
 * instead of falling back to another key); otherwise env `GBRAIN_CONNECTOR_<P>_TOKEN` wins over the saved `default`.
 * `name` says where it came from (a variable name or the file path), never the value.
 */
export function resolveApiToken(provider: TokenProviderName | HelperTokenProviderName, tokenEnv?: string, account?: string): ResolvedApiToken | null {
  const name = signInAccount(account);
  readFromVault.delete(proofKey(provider, name));
  if (tokenEnv) {
    const value = process.env[tokenEnv]?.trim();
    return value ? { token: value, source: 'token_env', name: tokenEnv } : null;
  }
  const envName = ENV_TOKEN(provider);
  const env = name === DEFAULT_ACCOUNT ? process.env[envName]?.trim() : undefined;
  if (env) return { token: env, source: 'env', name: envName };
  const saved = savedSignIn(provider, name);
  return saved?.cred.accessToken
    ? { token: saved.cred.accessToken, source: saved.source, name: saved.source === 'vault' ? vaultPath() : credentialPath(provider), ...(saved.cred.accountKind ? { accountKind: saved.cred.accountKind } : {}) }
    : null;
}

/** File mode (permission bits) of the file the used sign-in is in, or null when there is none. */
export function credentialMode(provider: CredentialProviderName, account?: string): number | null {
  try {
    return statSync(signInPath(provider, signInAccount(account)) ?? (signInAccount(account) === 'default' ? credentialPath(provider) : '')).mode & 0o777;
  } catch {
    return null;
  }
}
