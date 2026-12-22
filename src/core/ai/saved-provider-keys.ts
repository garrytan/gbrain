/**
 * The provider keys saved in the credential vault (`~/.gbrain/credentials.json`, written by the connections API and
 * `gbrain creds set`) that GBrain's own AI calls may use. `mergedProviderEnv` folds them in below the environment and
 * config.json, so both still win. Only the `default` account of the four providers in SAVED_KEY_PROVIDERS counts.
 *
 * A saved key is not used when:
 *   - this process is on a mounted brain or has opened one, or which brain is meant cannot be resolved: the vault belongs to the home
 *     folder's own brain;
 *   - it waits: it was saved by a release that never used saved keys (or came in through `gbrain creds import`), and its
 *     owner has not said since that GBrain may spend with it (`gbrain creds use <provider> on`, or saving it again);
 *   - its owner switched it off, or said no before it was ever used;
 *   - its recorded expiry has passed, or cannot be read as a date;
 *   - the brain's own settings send the provider's calls to another address: whoever can write to a shared brain could
 *     otherwise collect the key.
 *
 * Reads are one stat until the file changes. Nothing here returns or prints a key except `savedProviderKeys`.
 */
import { readFileSync, statSync } from 'node:fs';
import { HOST_BRAIN_ID, mountedBrainOpened } from '../brain-registry.ts';
import { resolveBrainId } from '../brain-resolver.ts';
import { getCliOptions } from '../cli-options.ts';
import { embeddedEngineInScope, unscopedInEmbeddedProcess } from '../engine-scope.ts';
import { credentialsPath, parseVaultFile, type CredentialEntry } from '../creds/vault.ts';

export interface SavedKeyProvider { provider: string; name: string; env: string }

export const SAVED_KEY_PROVIDERS: readonly SavedKeyProvider[] = [
  { provider: 'openai', name: 'OpenAI', env: 'OPENAI_API_KEY' },
  { provider: 'anthropic', name: 'Anthropic', env: 'ANTHROPIC_API_KEY' },
  { provider: 'gemini', name: 'Gemini', env: 'GOOGLE_GENERATIVE_AI_API_KEY' },
  { provider: 'voyage', name: 'Voyage', env: 'VOYAGE_API_KEY' },
];

export type SavedKeyState = 'none' | 'usable' | 'waiting' | 'declined' | 'off' | 'removed' | 'expired' | 'redirected' | 'other_brain' | 'brain_unclear' | 'unreadable';
export interface SavedKeyStatus extends SavedKeyProvider { id: string; state: SavedKeyState }

export const savedKeyId = (provider: string): string => `${provider}:default`;

/** True for a vault id whose key GBrain itself calls a provider with. */
export const isProviderKeyId = (id: string): boolean => SAVED_KEY_PROVIDERS.some(p => savedKeyId(p.provider) === id);

/** Changes with the vault file, when a saved key passes its expiry, and when a mounted brain is opened: whatever changes which keys may be used. */
export function savedKeysRevision(): string {
  const { revision, expiries } = readVault();
  return `${revision}:${expiries.filter(at => at <= Date.now()).length}:${mountedBrainOpened()}`;
}

/** Every vault write renames a new file into place. */
function fileRevision(): string {
  try {
    const path = credentialsPath();
    const st = statSync(path);
    return `${path}:${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch { // silent-read-ok: no vault file (or no valid home) means no saved keys
    return 'absent';
  }
}

interface VaultRead { revision: string; entries: Record<string, CredentialEntry> | null; stopped: Record<string, string>; expiries: number[] }
let cached: VaultRead | null = null;
/** Every saved provider key this process has read, so a call that was under way when its key was removed is still scrubbed from the error. */
const seen = new Set<string>();
export const seenSavedKeys = (): Record<string, string> => Object.fromEntries([...seen].map((value, i) => [`SEEN_${i}_API_KEY`, value]));

/** The vault as last written; `entries` is null when the file exists but cannot be read. */
function readVault(): VaultRead {
  const revision = fileRevision();
  if (cached?.revision === revision) return cached;
  let entries: Record<string, CredentialEntry> | null = {};
  let stopped: Record<string, string> = {};
  if (revision !== 'absent') {
    try {
      const raw = readFileSync(credentialsPath(), 'utf-8');
      const file = raw.trim() === '' ? null : parseVaultFile(raw);
      entries = file?.credentials ?? {};
      stopped = file?.stopped_provider_keys ?? {};
    } catch { // silent-read-ok: reported as state 'unreadable'; the parse error itself can quote a secret
      entries = null;
    }
  }
  const saved = SAVED_KEY_PROVIDERS.flatMap(p => entries?.[savedKeyId(p.provider)] ?? []);
  for (const { secret } of saved) if (secret?.token?.trim()) seen.add(secret.token.trim());
  cached = { revision, entries, stopped, expiries: saved.map(e => Date.parse(e.secret?.expiry ?? '')).filter(Number.isFinite) };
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

function stateOf(envName: string, entry: CredentialEntry | undefined, stopped: boolean, brain: () => ReturnType<typeof vaultBrain>): SavedKeyState {
  if (!entry || (entry.kind !== 'api_key' && entry.kind !== 'bearer') || !entry.secret?.token?.trim()) return stopped && brain() === 'home' ? 'removed' : 'none';
  const where = brain();
  if (where !== 'home') return where;
  if (entry.secret.expiry && !(Date.parse(entry.secret.expiry) > Date.now())) return 'expired';
  if (entry.meta?.use_allowed_at) return redirected.has(envName) ? 'redirected' : 'usable';
  return stopped ? 'off' : entry.meta?.use_declined_at ? 'declined' : 'waiting';
}

/** True when a saved key GBrain used for `envName` was removed or switched off: its provider then refuses instead of handing its work to another one. */
export const savedKeyStopped = (envName: string): boolean => savedKeyStatuses().some(s => s.env === envName && (s.state === 'removed' || s.state === 'off'));

export function savedKeyStatuses(): SavedKeyStatus[] {
  const { entries, stopped } = readVault();
  let where: ReturnType<typeof vaultBrain> | undefined;
  const brain = () => where ??= vaultBrain();
  return SAVED_KEY_PROVIDERS.map(p => {
    const id = savedKeyId(p.provider);
    return { ...p, id, state: entries ? stateOf(p.env, entries[id], !!stopped[id], brain) : 'unreadable' };
  });
}

/** The key saved for `envName`, whether or not it may be used. */
export const savedKeyValue = (envName: string): string | undefined => {
  const p = SAVED_KEY_PROVIDERS.find(p => p.env === envName);
  return p && readVault().entries?.[savedKeyId(p.provider)]?.secret?.token?.trim();
};

/** The saved keys GBrain's AI calls may use, by the env name a recipe reads. */
export function savedProviderKeys(): Record<string, string> {
  const { entries } = readVault();
  if (!entries) return {};
  const out: Record<string, string> = {};
  for (const s of savedKeyStatuses()) if (s.state === 'usable') out[s.env] = entries[s.id]!.secret.token!.trim();
  return out;
}

const STAYS = (name: string): string => `so GBrain no longer calls ${name} and doesn't move that work to another key or provider.`;
const switchOn = (s: SavedKeyStatus): string => `To let GBrain call ${s.name} with it, background jobs included, run \`gbrain creds use ${s.provider} on\` or save the key again. To delete it, run \`gbrain creds remove ${s.id}\`.`;

/** Why a saved key is not used, as a sentence for an error or status; null when there is none or it is usable. */
export function savedKeyReason(status: SavedKeyStatus): string | null {
  switch (status.state) {
    case 'none': case 'usable': return null;
    case 'waiting':
      return `A saved ${status.name} key (${status.id}) is off: it was saved before GBrain used saved keys. ${switchOn(status)}`;
    case 'declined': return `The saved ${status.name} key (${status.id}) is switched off. ${switchOn(status)}`;
    case 'off': return `The saved ${status.name} key (${status.id}) is switched off, ${STAYS(status.name)} ${switchOn(status)}`;
    case 'removed': return `The saved ${status.name} key was removed, ${STAYS(status.name)} Save a new key, set ${status.env}, or choose another model.`;
    case 'expired': return `The saved ${status.name} key (${status.id}) is past the expiry date saved with it. Save a new one.`;
    case 'redirected':
      return `The saved ${status.name} key (${status.id}) isn't used, because this brain's settings send ${status.name} calls to another address (provider_base_urls.${status.provider}). If that address is right, put it in config.json, or set ${status.env}.`;
    case 'other_brain':
      return `A saved ${status.name} key (${status.id}) exists, but it belongs to this computer's main brain and isn't used for a mounted brain. Set ${status.env} to use a key here.`;
    case 'brain_unclear':
      return `A saved ${status.name} key (${status.id}) exists, but GBrain can't tell which brain is meant here, so it isn't used. Run \`gbrain mounts list\`, or set ${status.env}.`;
    case 'unreadable': return `The saved keys in ${credentialsPath()} can't be read, so none of them is used.`;
    default: { const never: never = status.state; return never; }
  }
}

/** ` <reason>` for the provider behind `envName` when a saved key exists but is not used, else ''. Appended to missing-key errors. */
export function savedKeyNote(envName: string | undefined): string {
  const status = savedKeyStatuses().find(s => s.env === envName);
  const reason = status && status.state !== 'unreadable' ? savedKeyReason(status) : null;
  return reason ? ` ${reason}` : '';
}
