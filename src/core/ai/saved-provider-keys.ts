/**
 * The provider keys saved in the credential vault (`~/.gbrain/credentials.json`, written by the connections API and
 * `gbrain creds set`) that GBrain's own AI calls may use. `mergedProviderEnv` folds them in below the environment and
 * config.json, so both still win, except over a key marked `meta.use_first_at`: its owner typed it on the connections
 * page to be used first (`firstSavedKeys`). Only the `default` account of the four providers in SAVED_KEY_PROVIDERS counts.
 *
 * A saved key, marked or not, is not used when:
 *   - this process is on a mounted brain or has opened one, or which brain is meant cannot be resolved: the vault belongs to the home
 *     folder's own brain;
 *   - it waits: it was saved by a release that never used saved keys (or came in through `gbrain creds import`), and its
 *     owner has not said since that GBrain may spend with it (`gbrain creds use <provider> on`, or saving it again);
 *   - its owner switched it off, or said no before it was ever used;
 *   - its recorded expiry has passed, or cannot be read as a date;
 *   - config.json exists but cannot be read: a key or an address in it would have come first;
 *   - the brain's own settings send the provider's calls to another address: whoever can write to a shared brain could
 *     otherwise collect the key.
 *
 * Reads are three stats until a file changes. Nothing here returns or prints a key except `savedProviderKeys` and `firstSavedKeys`.
 */
import { readFileSync, statSync } from 'node:fs';
import { HOST_BRAIN_ID, mountedBrainOpened } from '../brain-registry.ts';
import { resolveBrainId } from '../brain-resolver.ts';
import { getCliOptions } from '../cli-options.ts';
import { configPath } from '../config.ts';
import { embeddedEngineInScope, unscopedInEmbeddedProcess } from '../engine-scope.ts';
import { readConfigFileStrict } from '../gbrain-home-guard.ts';
import { credentialsPath, readUsedKeys, readVaultFileNow, usedKeysPath, type CredentialEntry, type GitHubSourceYes } from '../creds/vault.ts';

export interface SavedKeyProvider { provider: string; name: string; env: string }

export const SAVED_KEY_PROVIDERS: readonly SavedKeyProvider[] = [
  { provider: 'openai', name: 'OpenAI', env: 'OPENAI_API_KEY' },
  { provider: 'anthropic', name: 'Anthropic', env: 'ANTHROPIC_API_KEY' },
  { provider: 'gemini', name: 'Gemini', env: 'GOOGLE_GENERATIVE_AI_API_KEY' },
  { provider: 'voyage', name: 'Voyage', env: 'VOYAGE_API_KEY' },
];

/** Saved keys GBrain uses outside AI calls: Exa's web search and GitHub sources. A GitHub source also needs its owner's yes for that source (`savedGitHubUse`). */
export const SERVICE_KEY_PROVIDERS: readonly SavedKeyProvider[] = [
  { provider: 'exa', name: 'Exa', env: 'EXA_API_KEY' },
  { provider: 'github', name: 'GitHub', env: 'GH_TOKEN' },
];
export const ALL_SAVED_KEY_PROVIDERS: readonly SavedKeyProvider[] = [...SAVED_KEY_PROVIDERS, ...SERVICE_KEY_PROVIDERS];
const isService = (p: SavedKeyProvider): boolean => SERVICE_KEY_PROVIDERS.some(s => s.provider === p.provider);

export type SavedKeyState = 'none' | 'usable' | 'waiting' | 'declined' | 'off' | 'removed' | 'expired' | 'redirected' | 'config_unreadable' | 'other_brain' | 'brain_unclear' | 'unreadable';
/** `stopped`: GBrain called the provider with a saved key before and may not now, so the provider refuses instead of handing its work to another one. */
/** `first`: the saved key is marked to go before every other key. It is used that way only while `state` is 'usable'. */
export interface SavedKeyStatus extends SavedKeyProvider { id: string; state: SavedKeyState; stopped: boolean; first: boolean }

export const savedKeyId = (provider: string): string => `${provider}:default`;

/** True for a vault id whose key GBrain itself calls a provider with. */
export const isProviderKeyId = (id: string): boolean => ALL_SAVED_KEY_PROVIDERS.some(p => savedKeyId(p.provider) === id);

/** Changes with whatever changes which keys may be used: the vault's files, a key passing its expiry, the brain in use, and config.json turning unreadable. */
export function savedKeysRevision(): string {
  const { revision, expiries } = readVault();
  return `${revision}:${expiries.filter(at => at <= Date.now()).length}:${vaultBrain()}:${configReadable()}`;
}

/** 'absent' only when there is no such file (or no valid home); one that can't be looked at has the error as its revision. */
function fileRevision(path: () => string): string {
  try {
    const st = statSync(path());
    return `${path()}:${st.ino}:${st.ctimeMs}:${st.size}`;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code && code !== 'ENOENT' && code !== 'ENOTDIR' ? code : 'absent';
  }
}

let configSeen: { revision: string; readable: boolean } | null = null;
function configReadable(): boolean {
  const revision = fileRevision(configPath);
  if (configSeen?.revision !== revision) {
    let readable = true;
    try { readConfigFileStrict(configPath); } catch { readable = false; } // silent-read-ok: reported as state 'config_unreadable'
    configSeen = { revision, readable };
  }
  return configSeen.readable;
}

/** `keyFile`: where the machine key is that opens an encrypted vault. */
interface VaultRead { revision: string; keyFile: string | null; entries: Record<string, CredentialEntry> | null; used: Record<string, string>; expiries: number[] }
let cached: VaultRead | null = null;
/** Every saved provider key this process has read, so a call that was under way when its key was removed is still scrubbed from the error. */
const seen = new Set<string>();
export const seenSavedKeys = (): Record<string, string> => Object.fromEntries([...seen].map((value, i) => [`SEEN_${i}_API_KEY`, value]));

/** The vault as last written; `entries` is null when one of its files exists but cannot be read. */
function readVault(): VaultRead {
  const vaultFile = fileRevision(credentialsPath);
  const usedFile = fileRevision(() => usedKeysPath(credentialsPath()));
  const revisionWith = (keyFile: string | null) => `${vaultFile}|${usedFile}|${keyFile === null ? '' : fileRevision(() => keyFile)}`;
  if (cached?.revision === revisionWith(cached?.keyFile ?? null)) return cached;
  let keyFile: string | null = null;
  let entries: Record<string, CredentialEntry> | null = {};
  let used: Record<string, string> = {};
  if (usedFile !== 'absent') {
    try { used = readUsedKeys(credentialsPath()); } catch { // silent-read-ok: any provider may have been in use, so each counts as one, and the state is 'unreadable'
      used = Object.fromEntries(ALL_SAVED_KEY_PROVIDERS.map(p => [savedKeyId(p.provider), 'unknown']));
      entries = null;
    }
  }
  if (entries && vaultFile !== 'absent') {
    try {
      const raw = readFileSync(credentialsPath(), 'utf-8');
      if (raw.trim() !== '') {
        const read = readVaultFileNow(raw);
        keyFile = read.keyFile;
        entries = read.file?.credentials ?? null; // null: encrypted, and this computer's machine key doesn't open it
      }
    } catch { // silent-read-ok: reported as state 'unreadable'; the parse error itself can quote a secret
      entries = null;
    }
  }
  const saved = ALL_SAVED_KEY_PROVIDERS.flatMap(p => entries?.[savedKeyId(p.provider)] ?? []);
  for (const { secret } of saved) if (secret?.token?.trim()) seen.add(secret.token.trim());
  cached = { revision: revisionWith(keyFile), keyFile, entries, used, expiries: saved.map(e => Date.parse(e.secret?.expiry ?? '')).filter(Number.isFinite) };
  return cached;
}

/** Whether this process is on the brain the vault belongs to. */
export function vaultBrain(): 'home' | 'other_brain' | 'brain_unclear' {
  if (embeddedEngineInScope() || unscopedInEmbeddedProcess()) return 'other_brain'; // an embedded engine has only the keys in its own settings
  if (mountedBrainOpened()) return 'other_brain'; // a call can now be for that brain, whatever the options say
  try {
    return resolveBrainId(getCliOptions().brain) === HOST_BRAIN_ID ? 'home' : 'other_brain';
  } catch { // silent-read-ok: an unresolvable brain is refused by the command itself; here it only withholds the saved key
    return 'brain_unclear';
  }
}

/** Env names whose provider the live gateway calls at an address from the brain's own settings (saved-key-sync.ts keeps it). */
let redirected: ReadonlySet<string> = new Set();
/** Returns the names that were redirected before and no longer are. */
export function setRedirectedKeys(names: readonly string[]): string[] {
  const released = [...redirected].filter(name => !names.includes(name));
  redirected = new Set(names);
  return released;
}

function stateOf(envName: string, entry: CredentialEntry | undefined, used: boolean, brain: () => ReturnType<typeof vaultBrain>): SavedKeyState {
  if (!entry || (entry.kind !== 'api_key' && entry.kind !== 'bearer') || !entry.secret?.token?.trim()) return used && brain() === 'home' ? 'removed' : 'none';
  const where = brain();
  if (where !== 'home') return where;
  if (entry.secret.expiry && !(Date.parse(entry.secret.expiry) > Date.now())) return 'expired';
  if (entry.meta?.use_allowed_at) return !configReadable() ? 'config_unreadable' : redirected.has(envName) ? 'redirected' : 'usable';
  return used ? 'off' : entry.meta?.use_declined_at ? 'declined' : 'waiting';
}

export const savedKeyStopped = (envName: string): boolean => savedKeyStatuses().some(s => s.env === envName && s.stopped);

export function savedKeyStatuses(providers: readonly SavedKeyProvider[] = SAVED_KEY_PROVIDERS): SavedKeyStatus[] {
  const { entries, used } = readVault();
  let where: ReturnType<typeof vaultBrain> | undefined;
  const brain = () => where ??= vaultBrain();
  return providers.map(p => {
    const id = savedKeyId(p.provider);
    const state = entries ? stateOf(p.env, entries[id], !!used[id], brain) : 'unreadable';
    return { ...p, id, state, stopped: !!used[id] && state !== 'usable' && brain() === 'home', first: !!entries?.[id]?.meta?.use_first_at };
  });
}

function usableKeys(which: (status: SavedKeyStatus) => boolean): Record<string, string> {
  const { entries } = readVault();
  if (!entries) return {};
  const out: Record<string, string> = {};
  for (const s of savedKeyStatuses()) if (s.state === 'usable' && which(s)) out[s.env] = entries[s.id]!.secret.token!.trim();
  return out;
}

/** The saved keys GBrain's AI calls may use, by the env name a recipe reads. */
export const savedProviderKeys = (): Record<string, string> => usableKeys(() => true);

/** Those of them that go before a key from the environment, config.json or the brain's settings. */
export const firstSavedKeys = (): Record<string, string> => usableKeys(s => s.first);

/** Whether a key saved now with the wish to go first would be used on this process's brain. */
export const savedKeyCanGoFirst = (envName: string): boolean => vaultBrain() === 'home' && configReadable() && !redirected.has(envName) && readVault().entries !== null;

/** The saved Exa or GitHub key, while its owner lets GBrain use it. */
export function savedServiceKey(provider: 'exa' | 'github'): string | null {
  const status = savedKeyStatuses(SERVICE_KEY_PROVIDERS).find(s => s.provider === provider)!;
  return status.state === 'usable' ? readVault().entries![status.id]!.secret.token!.trim() : null;
}

export interface SourceIdentity { id: string; created_at: Date | string }

/** The saved GitHub key and the private repositories its owner allowed for this source, or null when the source may not use it. */
export function savedGitHubUse(source: SourceIdentity): { token: string; privateRepos: GitHubSourceYes['private_repos'] } | null {
  const token = savedServiceKey('github');
  const sources = readVault().entries?.[savedKeyId('github')]?.meta?.github_sources;
  const yes = sources && Object.hasOwn(sources, source.id) ? sources[source.id] : undefined;
  const same = !!yes && Date.parse(yes.source_created_at) === new Date(source.created_at).getTime();
  return token && same && Array.isArray(yes.private_repos) ? { token, privateRepos: yes.private_repos } : null;
}

const STAYS = (name: string): string => `so GBrain no longer calls ${name} and doesn't move that work to another key or provider.`;
const switchOn = (s: SavedKeyStatus): string => `To let GBrain call ${s.name} with it${isService(s) ? '' : ', background jobs included'}, run \`gbrain creds use ${s.provider} on\`${s.state === 'waiting' ? ' or save the key again' : ''}. To delete it, run \`gbrain creds remove ${s.id}\`.`;

/** Why a saved key is not used, as a sentence for an error or status; null when there is none or it is usable. */
export function savedKeyReason(status: SavedKeyStatus): string | null {
  switch (status.state) {
    case 'none': case 'usable': return null;
    case 'waiting':
      return `A saved ${status.name} key (${status.id}) is off: it was saved before GBrain used saved keys. ${switchOn(status)}`;
    case 'declined': return `The saved ${status.name} key (${status.id}) is switched off. ${switchOn(status)}`;
    case 'off': return `The saved ${status.name} key (${status.id}) is switched off, ${STAYS(status.name)} ${switchOn(status)}`;
    case 'removed': return `The saved ${status.name} key was removed, ${STAYS(status.name)} Save a new key${isService(status) ? ` or set ${status.env}` : `, set ${status.env}, or choose another model`}.`;
    case 'expired': return `The saved ${status.name} key (${status.id}) is past the expiry date saved with it. Save a new one.`;
    case 'redirected':
      return `The saved ${status.name} key (${status.id}) isn't used, because this brain's settings send ${status.name} calls to another address (provider_base_urls.${status.provider}). If that address is right, put it in config.json, or set ${status.env}.`;
    case 'config_unreadable':
      return `The saved ${status.name} key (${status.id}) isn't used while ${configPath()} can't be read, because a key or an address in that file would come first. Repair the file, or set ${status.env}.`;
    case 'other_brain':
      return `A saved ${status.name} key (${status.id}) exists, but it belongs to this computer's main brain and isn't used for a mounted brain. Set ${status.env} to use a key here.`;
    case 'brain_unclear':
      return `A saved ${status.name} key (${status.id}) exists, but GBrain can't tell which brain is meant here, so it isn't used. Run \`gbrain mounts list\`, or set ${status.env}.`;
    case 'unreadable': return `The saved keys can't be read, so none of them is used. ${cached?.keyFile != null ? 'They are encrypted and don\'t open with this computer\'s machine key. Run `gbrain creds encrypt`; it repairs that or says what is missing.' : `Check ${credentialsPath()} and used-provider-keys.json beside it.`}`;
    default: { const never: never = status.state; return never; }
  }
}

/** ` <reason>` for every provider whose saved key was stopped, else ''. */
export const stoppedKeysNote = (): string => savedKeyStatuses().filter(s => s.stopped).map(s => ` ${savedKeyReason(s)}`).join('');

/** ` <reason>` for the provider behind `envName` when a saved key exists but is not used, else ''. Appended to missing-key errors. */
export function savedKeyNote(envName: string | undefined): string {
  const status = savedKeyStatuses(ALL_SAVED_KEY_PROVIDERS).find(s => s.env === envName);
  const reason = status && (status.state !== 'unreadable' || status.stopped) ? savedKeyReason(status) : null;
  return reason ? ` ${reason}` : '';
}
