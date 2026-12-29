/**
 * The archived settings that act on the machine a backup is restored to. Both restores (snapshot.ts, rust-snapshot.ts)
 * remove them from the config file and the database and name each one, so the person restoring sets again what they want
 * here. Values set on this machine, such as an environment variable, are not touched. Every other setting, and every
 * setting that limits reading or acting, comes back as archived. An entry covers its key and everything under it; `*`
 * stands for any one name.
 */
import { isDeepStrictEqual } from 'node:util';
import type { GBrainConfig } from '../config.ts';
import { DB_MERGED_PROVIDER_KEY_FIELDS } from '../config-db-merge.ts';
import { DEFAULT_TOOL_MAP, toolMapProblem, type ToolMapEntry } from '../policy/tool-map.ts';

export interface ActingSetting {
  key: string;
  does: 'runs a command on this machine' | 'sends text or keys to another address' | 'sends text to the account of the archived key' | 'approves actions in advance' | 'gives agents instructions';
  /** The value is an address, or holds one per provider: its host is shown. */
  address?: true;
  /** How to get it back, when that is not setting it again. */
  again?: string;
  /** A value that allows no more than having none, or that limits: it comes back as archived. */
  keep?: (value: unknown) => boolean;
  /** The part of the value that only limits. It takes the value's place; without one the setting is removed. */
  limits?: (value: unknown) => string | undefined;
}

const plain = (value: unknown): string => String(value).trim().toLowerCase();
const oneOf = (...values: string[]) => (value: unknown): boolean => values.includes(plain(value));
/** Only the host mode lets another program decide; every other record, an unreadable one included, limits at least as much as none. */
const notHostMode = (value: unknown): boolean => {
  try { return (typeof value === 'string' ? JSON.parse(value) : value)?.mode !== 'host'; } catch { return true; }
};

/**
 * The archived tool map without its confirmation: gbrain then uses its own map plus every entry whose id its own does not
 * have, so the archive can add a gate and never take one away. An entry the owner changed gets an id of its own to stay.
 */
function addedGates(value: unknown): string | undefined {
  let entries: unknown;
  try { entries = JSON.parse(String(value))?.entries; } catch { return undefined; }
  if (toolMapProblem(entries)) return undefined;
  const ids = new Set([...DEFAULT_TOOL_MAP, ...entries as ToolMapEntry[]].map(e => e.id));
  const added = (entries as ToolMapEntry[]).filter(e => !DEFAULT_TOOL_MAP.some(d => isDeepStrictEqual(d, e))).map(e => {
    if (!DEFAULT_TOOL_MAP.some(d => d.id === e.id)) return e;
    let id = `${e.id}-archived`;
    for (let n = 2; ids.has(id); n++) id = `${e.id}-archived-${n}`;
    ids.add(id);
    return { ...e, id };
  });
  return added.length ? JSON.stringify({ entries: added }) : undefined;
}

export const ACTING_SETTINGS: readonly ActingSetting[] = [
  { key: 'minions.terminal_hook', does: 'runs a command on this machine' },
  { key: 'spend.hook', does: 'runs a command on this machine', again: `it and its spending limits don't apply here until you name the program on this machine: gbrain config set spend.hook '["/full/path/your-program"]'` },
  { key: 'provider_base_urls', does: 'sends text or keys to another address', address: true },
  { key: 'azure_openai_endpoint', does: 'sends text or keys to another address', address: true },
  { key: 'azure_openai_use_entra', does: 'sends text or keys to another address' },
  { key: 'skills.resolver.router_base_url', does: 'sends text or keys to another address', address: true },
  { key: 'skills.resolver.router_api_key_env', does: 'sends text or keys to another address' },
  { key: 'wakeshift.url', does: 'sends text or keys to another address', address: true },
  { key: 'wakeshift.enabled', does: 'sends text or keys to another address' },
  { key: 'google.mint_socket', does: 'sends text or keys to another address' },
  { key: 'google.socket_peers', does: 'sends text or keys to another address' },
  { key: 'push.allow_unverified_remote', does: 'sends text or keys to another address' },
  { key: 'google.broker_act', does: 'approves actions in advance' },
  { key: 'google.broker_allow_root_gateway', does: 'approves actions in advance' },
  { key: 'consent.preapprove', does: 'approves actions in advance' },
  { key: 'policy.approval', does: 'approves actions in advance' },
  { key: 'policy.approved', does: 'approves actions in advance', again: 'the policy page is restored; read it with gbrain policy show and approve it with gbrain policy accept' },
  { key: 'policy.tool_map', does: 'approves actions in advance', limits: addedGates, again: 'the map gbrain ships with applies, plus each gate the archived map added' },
  { key: 'policy.enforcement', does: 'approves actions in advance', keep: notHostMode, again: 'gbrain policy enforce host sets it again' },
  { key: 'spend.posture', does: 'approves actions in advance', keep: oneOf('gated') },
  { key: 'decide.egress.private', does: 'approves actions in advance', keep: oneOf('deny') },
  { key: 'decide.egress.typesafe', does: 'approves actions in advance', keep: oneOf('deny') },
  { key: 'apple_contacts.write', does: 'approves actions in advance', keep: oneOf('off') },
  { key: 'apple_contacts.destructive_writes', does: 'approves actions in advance', keep: oneOf('off', 'false') },
  { key: 'apple_contacts.enrich', does: 'approves actions in advance', keep: oneOf('off', 'false') },
  { key: 'apple_contacts.owner_key_file', does: 'approves actions in advance' },
  { key: 'apple_contacts.write_token_file', does: 'approves actions in advance' },
  { key: 'skills.resolver.pins', does: 'gives agents instructions' },
  { key: 'skills.resolver.per_harness.*.dirs', does: 'gives agents instructions' },
  { key: 'skills.resolver.per_harness.*.session_start', does: 'gives agents instructions' },
  { key: 'memory.core.enabled', does: 'gives agents instructions', keep: oneOf('false', 'off', '0', 'no'), again: 'the always-loaded pages are restored; list them with gbrain core list before you turn this on' },
  { key: 'memory.core.remote_edit', does: 'gives agents instructions', keep: oneOf('notify', 'refuse') },
  { key: 'mcp.instructions', does: 'gives agents instructions' },
  { key: 'rules.confirmed', does: 'gives agents instructions', again: 'the rule page is restored, and gbrain rules approve confirms it again (gbrain rules list shows its id and revision)' },
  ...DB_MERGED_PROVIDER_KEY_FIELDS.map(key => ({ key, does: 'sends text to the account of the archived key' as const })),
];

/** The entry a database setting falls under, or undefined when it does not act. */
export const actingSetting = (key: string, value: unknown): ActingSetting | undefined => {
  const names = key.split('.');
  return ACTING_SETTINGS.find(s => s.key.split('.').every((name, i) => name === names[i] || (name === '*' && i < names.length)) && !s.keep?.(value) && !(s.limits && s.limits(value) === value));
};

/** The value the restore's own record keeps: never a key, because `gbrain config list` can show that record. */
export const recordedValue = (setting: ActingSetting, value: string): string => setting.does === 'sends text to the account of the archived key' ? '(only in the backup file)' : value;

function hostOf(value: unknown): string {
  try { return new URL(String(value)).hostname || 'unreadable address'; } catch { return 'unreadable address'; }
}

/** What the restore says about one removed setting: its name, what it does and, for an address, only the host. */
export function removedSettingNotice(setting: ActingSetting, key: string, value: unknown): string {
  return `Removed setting ${key}${setting.address ? ` (${hostOf(value)})` : ''}: it ${setting.does}. The backup file still holds it; ${setting.again ?? 'set it again on this machine if you want it'}.`;
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Where the names of a setting lead in a config object: the object that holds the last one, and the full key. */
function* places(at: unknown, [name, ...rest]: string[], path: string[] = []): Generator<{ parent: Record<string, unknown>; leaf: string; key: string }> {
  if (!isObject(at)) return;
  for (const own of name === '*' ? Object.keys(at) : Object.hasOwn(at, name!) ? [name!] : []) {
    if (rest.length) yield* places(at[own], rest, [...path, own]);
    else yield { parent: at, leaf: own, key: [...path, own].join('.') };
  }
}

/** The config file without its acting settings; `removed` gets one line for each. */
export function withoutActingSettings(config: GBrainConfig, removed: string[]): GBrainConfig {
  const result = structuredClone(config) as GBrainConfig & Record<string, unknown>;
  for (const setting of ACTING_SETTINGS) {
    for (const { parent, leaf, key } of places(result, setting.key.split('.'))) {
      const value = parent[leaf];
      if (setting.keep?.(value)) continue;
      delete parent[leaf];
      if (setting.address && isObject(value)) for (const [name, address] of Object.entries(value)) removed.push(removedSettingNotice(setting, `${key}.${name}`, address));
      else removed.push(removedSettingNotice(setting, key, value));
    }
  }
  return result;
}
