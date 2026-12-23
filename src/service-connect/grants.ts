/**
 * The owner's rules for connected services: which approved endpoint each
 * service has, and what one user, brain, client and account may call on it.
 * The file (~/.gbrain/services.json, 0600) names credentials, never holds one.
 */
import { existsSync } from 'node:fs';
import { atomicWriteFileSync } from '../core/atomic-write.ts';
import { loadMounts } from '../core/brain-registry.ts';
import { gbrainPath } from '../core/config.ts';
import { withVaultLockAsync } from '../core/creds/vault.ts';
import { assertSecureEndpoint, readPrivateText } from '../core/harness/credentials.ts';
import { ownerRefusal } from './refusal.ts';

export interface Principal { user: string; brain: string; client: string }
export interface ServiceGrant extends Principal { service: string; account: string; tools: string[]; /** Tools that may change data. */ writes?: string[] }
export interface ServiceRules {
  version: 1;
  /** When the owner agreed that logins and keys are saved on this computer without encryption. Goes away once the vault encrypts them. */
  unencrypted_logins_allowed_at?: string;
  services: Array<{ name: string; url: string }>;
  grants: ServiceGrant[];
}
export interface GrantedService { name: string; url: string; account: string; tools: ReadonlySet<string>; writes: ReadonlySet<string> }

const MAX_BYTES = 256 * 1024;
const SERVICE_NAME = /^[a-z][a-z0-9-]{0,47}$/;
/** The vault's own spelling, so a rule can't quietly reach an account it doesn't spell out. */
const ACCOUNT = /^[^\s,:\p{C}]{1,128}$/u;
/** What the owner is asked about has to look like what it is, so no spaces and no characters that hide or reorder text. */
const NAME = /^[^\s,\p{C}]{1,256}$/u;
const DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ADDRESS = /^[\x21-\x7e]{1,256}$/;
/** What the owner gave can't become a rule. */
export class InputError extends Error {}

/** What the owner accepts when saving without encryption; the terminal and the owner's page show the same sentence. */
export const UNENCRYPTED_WARNING = "GBrain will save logins and keys for services on this computer without encryption, so anyone who can read this account's files or a copy of them can use those services.";

export const isName = (v: unknown): v is string => typeof v === 'string' && NAME.test(v);

export const servicesPath = () => gbrainPath('services.json');

/** Throws on anything it doesn't fully understand, so nothing is granted from half a rule. */
function checked(raw: { version?: unknown; unencrypted_logins_allowed_at?: unknown; services?: unknown; grants?: unknown } | null): ServiceRules {
  if (raw?.version !== 1 || !Array.isArray(raw.services) || !Array.isArray(raw.grants)) throw new InputError('expected version 1 with services and grants lists');
  const allowed = raw.unencrypted_logins_allowed_at;
  if (allowed !== undefined && (typeof allowed !== 'string' || !DATE.test(allowed) || Number.isNaN(Date.parse(allowed)))) throw new InputError('unencrypted_logins_allowed_at must be a date that gbrain services allow-unencrypted wrote');
  const names = new Set<string>();
  for (const s of raw.services as Array<Record<string, unknown>>) {
    if (typeof s?.name !== 'string' || !SERVICE_NAME.test(s.name) || typeof s.url !== 'string' || !ADDRESS.test(s.url)) throw new InputError('every service needs a lowercase name and a url in plain characters');
    if (names.has(s.name)) throw new InputError(`service ${s.name} is listed twice`);
    try { assertSecureEndpoint(s.url); } catch (e) { throw new InputError(`the address of ${s.name} can't be used: ${(e as Error).message}`); }
    names.add(s.name);
  }
  const seen = new Set<string>();
  for (const g of raw.grants as Array<Partial<Record<keyof ServiceGrant, unknown>>>) {
    if (!g || ![g.user, g.brain, g.client, g.service, g.account].every(isName) || !Array.isArray(g.tools) || !g.tools.every(isName)) {
      throw new InputError('every grant needs user, brain, client, service, account and a tools list, all without spaces or hidden characters');
    }
    if (g.writes !== undefined && (!Array.isArray(g.writes) || !g.writes.every(isName))) throw new InputError('writes must be a list of tools, without spaces or hidden characters');
    const both = (g.writes as string[] | undefined)?.find(t => (g.tools as string[]).includes(t));
    if (both) throw new InputError(`${both} is listed as a tool that reads and as one that changes data`);
    if (!names.has(g.service as string)) throw new InputError(`a grant names the unknown service ${g.service}`);
    assertAccount(g.account as string);
    const slot = slotOf(g as ServiceGrant);
    if (seen.has(slot)) throw new InputError(`${g.client} has two grants for ${g.service}; keep one account per client`);
    seen.add(slot);
  }
  return raw as unknown as ServiceRules;
}

/** The brain a rule belongs to: named, or the only one. A folder or an environment variable never picks it, because the agent controls both; that includes GBRAIN_MOUNTS_PATH. */
export function brainFor(named?: string | null): string {
  const mounts = loadMounts(gbrainPath('mounts.json')).filter(m => m.enabled !== false);
  if (!named && mounts.length === 0) return 'host';
  if (named === 'host' || mounts.some(m => m.id === named)) return named!;
  const known = ['host', ...mounts.map(m => m.id)].join(', ');
  throw ownerRefusal('service_brain_unclear', named ? `There is no brain named ${named} here.` : 'This computer has more than one brain.', `Name one with --brain. Known brains: ${known}.`);
}

export function assertAccount(account: string): void {
  if (!ACCOUNT.test(account) || account !== account.toLowerCase()) throw new InputError(`account ${JSON.stringify(account)} must be lowercase, without spaces, commas or colons`);
}

/** One client reaches a service through one account; a second grant for the same slot would be ambiguous. */
export const slotOf = (g: Omit<ServiceGrant, 'account' | 'tools' | 'writes'>) => JSON.stringify([g.user, g.brain, g.client, g.service]);

/** The owner's rules. No file means none. */
export function readRules(path = servicesPath()): ServiceRules {
  if (!existsSync(path)) return { version: 1, services: [], grants: [] };
  try {
    return checked(JSON.parse(readPrivateText(path, MAX_BYTES)));
  } catch (e) {
    throw ownerRefusal('service_grants_invalid', `The service rules file can't be used: ${e instanceof SyntaxError ? 'invalid JSON' : (e as Error).message}.`, 'Ask the owner to correct ~/.gbrain/services.json.');
  }
}

/** Throws if `change` can't be made. Runs before the owner is asked, so the question never shows something that isn't a valid name. */
export function checkChange(change: (rules: ServiceRules) => void): void {
  const rules = readRules();
  change(rules);
  checked(rules);
}

/** Change the rules under a lock. The result is checked before it replaces the file, and a broken file is never overwritten. */
export function editRules(change: (rules: ServiceRules) => void, path = servicesPath()): Promise<ServiceRules> {
  return withVaultLockAsync(path, assertHeld => {
    const rules = readRules(path);
    change(rules);
    checked(rules);
    const text = `${JSON.stringify(rules, null, 2)}\n`;
    if (Buffer.byteLength(text) > MAX_BYTES) throw new InputError('the rules file would become too large');
    atomicWriteFileSync(path, text, { mode: 0o600, afterStagingFlush: assertHeld });
    return rules;
  });
}

/** The services this exact principal may use, read fresh on every call so an edit reaches clients that are already running. */
export function grantedServices(who: Principal, path = servicesPath()): Map<string, GrantedService> {
  const { services, grants } = readRules(path);
  const urls = new Map(services.map(s => [s.name, s.url]));
  return new Map(grants
    .filter(g => g.user === who.user && g.brain === who.brain && g.client === who.client)
    .map(g => [g.service, { name: g.service, url: urls.get(g.service)!, account: g.account, tools: new Set(g.tools), writes: new Set(g.writes) }]));
}
