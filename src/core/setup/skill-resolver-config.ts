/**
 * skill-resolver-config.ts — the skill resolver's file-plane keys in
 * <config dir>/config.json, read and written engine-free:
 *
 *   skills.resolver.enabled            true while setup has the lane on for any harness
 *   skills.resolver.harnesses          the harnesses setup turned it on for
 *   skills.resolver.session_token_budget, skills.resolver.auto_rebuild
 *                                      (PR A's settings, src/core/skills/resolver/config.ts)
 *   skills.resolver.lane_payload_chars the hook lane's payload budget (500..10000, default 4000)
 *   skills.resolver.top_k, min_match, top_gate, pinned, per_harness.<harness>.{top_k,min_match,top_gate,dirs}
 *                                      the hook lane's turn settings (src/core/skills/resolver/config.ts)
 *   skills.resolver.router, router_model, router_timeout_ms, router_max_usd_per_day,
 *   router_base_url, router_api_key_env, router_usd_per_mtok, router_extra_body,
 *   router_prompt_version
 *                                      the model picker (src/core/skills/resolver/router.ts)
 *
 * A missing file is created with only these keys: no engine, no database, so
 * a brainless install stays brainless (loadConfig decides "a brain is
 * configured" from an engine, a database or a remote endpoint, never from
 * the file existing). A file that exists but cannot be read or parsed is
 * never rewritten: skill_resolver_config_unreadable.
 */
import { accessSync, constants as fsConstants, existsSync, lstatSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { atomicWriteTextFile } from '../bootstrap/atomic-write.ts';
import { assertConfigDirWriteAllowed } from '../gbrain-home-guard.ts';

export function assertSkillConfigWriteAllowed(targetPath: string, env?: NodeJS.ProcessEnv): void {
  assertConfigDirWriteAllowed(targetPath, env);
}
import { setCliExitVerdict } from '../cli-force-exit.ts';
import { laneTurnSettings, routerSettings, validateMinMatch, validateOwnerSenders, validatePinned, validateRouterBaseUrl, validateRouterExtraBody, validateRouterKeyEnv, validateRouterMaxUsd, validateRouterModel, validateRouterPromptVersion, validateRouterTimeout, validateRouterUsdPerMtok, validateSessionStart, validateSessionTokenBudget, validateSkillDirs, validateTopGate, validateTopK } from '../skills/resolver/config.ts';

const CONFIG_CAP_BYTES = 1024 * 1024;
const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** A JSON object file, or null when it is missing, unreadable or not an object. */
export function readJsonObjectSafe(path: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch { return null; }
}

export type ResolverConfigRead = { state: 'absent'; path: string } | { state: 'ok'; path: string; doc: Record<string, unknown> } | { state: 'unreadable'; path: string; why: string };

export function readResolverConfig(home: string): ResolverConfigRead {
  const path = join(home, 'config.json');
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })) return { state: 'absent', path };
    if (statSync(path).size > CONFIG_CAP_BYTES) return { state: 'unreadable', path, why: 'it is over 1 MB' };
    const raw = readFileSync(path, 'utf8');
    if (!raw.trim()) return { state: 'absent', path };
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { state: 'unreadable', path, why: 'it is not a JSON object' };
    return { state: 'ok', path, doc: v as Record<string, unknown> };
  } catch (e) {
    return { state: 'unreadable', path, why: e instanceof SyntaxError ? 'it is not valid JSON' : (e as Error).message };
  }
}

export function resolverSection(doc: Record<string, unknown>): Record<string, unknown> {
  const r = (doc.skills as { resolver?: unknown } | undefined)?.resolver;
  return r && typeof r === 'object' && !Array.isArray(r) ? r as Record<string, unknown> : {};
}

/** The harnesses setup has the lane on for (empty when off or unconfigured). */
export function resolverHarnesses(doc: Record<string, unknown> | null): string[] {
  if (!doc) return [];
  const r = resolverSection(doc);
  return r.enabled === true && Array.isArray(r.harnesses) ? r.harnesses.filter((h): h is string => typeof h === 'string') : [];
}

/**
 * Add or drop one harness. Returns what changed (nothing when the keys
 * already say so). Dropping the last harness removes enabled and harnesses,
 * then empty skills.resolver and skills objects, and a config.json left
 * empty. The caller has checked the file is readable.
 */
export function setResolverHarness(read: Exclude<ResolverConfigRead, { state: 'unreadable' }>, harness: string, on: boolean, dryRun: boolean): { changed: boolean; keys: string[]; deletedFile: boolean } {
  const doc = read.state === 'ok' ? structuredClone(read.doc) : {};
  const before = resolverHarnesses(read.state === 'ok' ? read.doc : null);
  const next = on ? [...new Set([...before, harness])].sort() : before.filter((h) => h !== harness);
  const r = resolverSection(doc);
  const changed = on ? !(before.includes(harness) && r.enabled === true) : before.includes(harness) || (next.length === 0 && ('enabled' in r || 'harnesses' in r));
  if (!changed) return { changed: false, keys: [], deletedFile: false };
  if (next.length) Object.assign(r, { enabled: true, harnesses: next });
  else { delete r.enabled; delete r.harnesses; }
  const skills = (doc.skills && typeof doc.skills === 'object' && !Array.isArray(doc.skills) ? doc.skills : {}) as Record<string, unknown>;
  if (Object.keys(r).length) skills.resolver = r; else delete skills.resolver;
  if (Object.keys(skills).length) doc.skills = skills; else delete doc.skills;
  const keys = ['skills.resolver.enabled', 'skills.resolver.harnesses'];
  const deletedFile = Object.keys(doc).length === 0;
  if (!dryRun) {
    assertSkillConfigWriteAllowed(read.path);
    if (deletedFile) { try { unlinkSync(read.path); } catch { /* never created */ } }
    else atomicWriteTextFile(read.path, `${JSON.stringify(doc, null, 2)}\n`, { freshMode: 0o600 });
  }
  return { changed: true, keys, deletedFile };
}

export const SKILL_RESOLVER_KEY_PREFIX = 'skills.resolver.';
/** The leaves `gbrain config set|unset|get` accepts (harnesses is setup's: --skill-loading resolve|off). */
export const SKILL_RESOLVER_CONFIG_LEAVES = ['enabled', 'session_token_budget', 'auto_rebuild', 'lane_payload_chars', 'top_k', 'min_match', 'top_gate', 'pinned', 'per_harness.<harness>.top_k', 'per_harness.<harness>.min_match', 'per_harness.<harness>.top_gate', 'per_harness.<harness>.dirs', 'per_harness.<claude-code|codex>.session_start', 'per_harness.hermes.owner_sender_ids', 'per_harness.openclaw.router', 'router', 'router_model', 'router_timeout_ms', 'router_max_usd_per_day', 'router_base_url', 'router_api_key_env', 'router_usd_per_mtok', 'router_extra_body', 'router_prompt_version'] as const;
const PER_HARNESS_LEAF = /^per_harness\.([a-z-]+)\.(top_k|min_match|top_gate|dirs|session_start|owner_sender_ids|router)$/;

function parseLeafValue(leaf: string, value: string): { ok: true; value: boolean | number | string | string[] | number[] | Record<string, unknown> } | { ok: false; error: string } {
  const turnKey = leaf.match(PER_HARNESS_LEAF)?.[2] ?? leaf;
  const key = `${SKILL_RESOLVER_KEY_PREFIX}${leaf}`;
  try {
    if (turnKey === 'top_k') return { ok: true, value: validateTopK(/^\d+$/.test(value) ? Number(value) : NaN, key) };
    if (turnKey === 'min_match') return { ok: true, value: validateMinMatch(value, key) };
    if (turnKey === 'top_gate') return { ok: true, value: validateTopGate(/^\d+(\.\d+)?$/.test(value) ? Number(value) : NaN, key) };
    if (turnKey === 'dirs') return { ok: true, value: validateSkillDirs(value.split(',').map(s => s.trim()).filter(Boolean), key) };
    if (leaf === 'pinned') return { ok: true, value: validatePinned(value.split(',').map(s => s.trim()).filter(Boolean), key) };
    if (turnKey === 'session_start') return { ok: true, value: validateSessionStart(value, key) };
    if (leaf === 'router_model') return { ok: true, value: validateRouterModel(value, key) };
    if (leaf === 'router_timeout_ms') return { ok: true, value: validateRouterTimeout(/^\d+$/.test(value) ? Number(value) : NaN, key) };
    if (leaf === 'router_max_usd_per_day') return { ok: true, value: validateRouterMaxUsd(/^\d+(\.\d+)?$/.test(value) ? Number(value) : NaN, key) };
    if (leaf === 'router_base_url') return { ok: true, value: validateRouterBaseUrl(value, key) };
    if (leaf === 'router_api_key_env') return { ok: true, value: validateRouterKeyEnv(value, key) };
    if (leaf === 'router_usd_per_mtok') return { ok: true, value: validateRouterUsdPerMtok(value.split(',').map(x => /^\d+(\.\d+)?$/.test(x.trim()) ? Number(x.trim()) : NaN), key) };
    if (leaf === 'router_extra_body') { let j: unknown = null; try { j = JSON.parse(value); } catch { /* not JSON: the validator names the shape */ } return { ok: true, value: validateRouterExtraBody(j, key) }; }
    if (leaf === 'router_prompt_version') return { ok: true, value: validateRouterPromptVersion(/^\d+$/.test(value) ? Number(value) : NaN, key) };
    if (turnKey === 'owner_sender_ids') return { ok: true, value: validateOwnerSenders(value.split(',').map(s => s.trim()).filter(Boolean), key) };
  } catch (e) { return { ok: false, error: (e as Error).message.slice(key.length + 1) }; }
  if (leaf === 'enabled' || leaf === 'auto_rebuild' || turnKey === 'router') {
    if (value === 'true' || value === 'false') return { ok: true, value: value === 'true' };
    return { ok: false, error: 'must be true or false' };
  }
  const n = /^\d+$/.test(value) ? Number(value) : NaN;
  if (leaf === 'lane_payload_chars') return Number.isSafeInteger(n) && n >= 500 && n <= 10_000 ? { ok: true, value: n } : { ok: false, error: 'must be a whole number of characters from 500 to 10000 (default 4000)' };
  try { return { ok: true, value: validateSessionTokenBudget(n, `${SKILL_RESOLVER_KEY_PREFIX}session_token_budget`) }; } catch (e) { return { ok: false, error: (e as Error).message }; }
}

/**
 * `gbrain config set|unset|get skills.resolver.<leaf>`, engine-free (before
 * any brain connection, on a brainless install and on a thin client alike):
 * the file plane is the only plane these keys have. A per_harness entry that
 * is not an object (a hand-edited null, list or scalar) reads as unset, and
 * set or unset replaces it with {}. Returns false for a key or action this
 * does not own.
 */
export function runSkillResolverConfigKey(args: string[], home: string): boolean {
  if (args[1] === SKILL_SAVE_DIR_KEY) return runSkillSaveDirConfigKey(args, home);
  if (args[1]?.startsWith(SKILL_FOLLOW_KEY_PREFIX)) return runSkillFollowConfigKey(args, home);
  const [action, key, ...rest] = args;
  if (!key?.startsWith(SKILL_RESOLVER_KEY_PREFIX) || !['set', 'unset', 'get'].includes(action ?? '')) return false;
  const leaf = key.slice(SKILL_RESOLVER_KEY_PREFIX.length);
  const fail = (msg: string): true => { console.error(`[config] ${msg}`); setCliExitVerdict(1); return true; };
  if (leaf === 'harnesses') return fail(`${key} is written by gbrain setup <claude-code|codex|hermes> --skill-loading resolve (and removed by --skill-loading off); nothing was written.`);
  const nested = leaf.match(PER_HARNESS_LEAF);
  if (!nested && !(SKILL_RESOLVER_CONFIG_LEAVES as readonly string[]).includes(leaf)) return fail(`Unknown config key "${key}". skills.resolver keys: ${SKILL_RESOLVER_CONFIG_LEAVES.join(', ')}. Nothing was written.`);
  const read = readResolverConfig(home);
  if (read.state === 'unreadable') return fail(`${read.path} cannot be read (${read.why}); fix it first (skill_resolver_config_unreadable). Nothing was written.`);
  const doc = read.state === 'ok' ? structuredClone(read.doc) : {};
  const section = resolverSection(doc);
  const perHarness = (section.per_harness && typeof section.per_harness === 'object' && !Array.isArray(section.per_harness) ? section.per_harness : {}) as Record<string, Record<string, unknown>>;
  const stored: unknown = nested && Object.hasOwn(perHarness, nested[1]!) ? perHarness[nested[1]!] : undefined;
  const replaced = !!nested && stored !== undefined && !isPlainObject(stored);
  const holder: Record<string, unknown> = !nested ? section : isPlainObject(stored) ? stored : (perHarness[nested[1]!] = {});
  const field = nested ? nested[2]! : leaf;
  if (action === 'get') {
    if (holder[field] === undefined) return fail(`Config key not found: ${key}`);
    console.log(typeof holder[field] === 'string' ? holder[field] : JSON.stringify(holder[field]));
    return true;
  }
  if (action === 'unset') {
    if (!(field in holder) && !replaced) return fail(`Config key not found: ${key}`);
    delete holder[field];
  } else {
    const value = field !== 'session_start' ? rest.find((a) => !a.startsWith('-')) : rest.includes('--') ? rest[rest.indexOf('--') + 1] : rest.find((a) => !/^--?[A-Za-z]/.test(a));
    if (value === undefined) return fail(`usage: gbrain config set ${key} <value>`);
    const parsed = parseLeafValue(leaf, value);
    if (!parsed.ok) return fail(`${key} ${parsed.error}`);
    holder[field] = parsed.value;
  }
  if (nested) {
    for (const [h, o] of Object.entries(perHarness)) if (isPlainObject(o) && Object.keys(o).length === 0) delete perHarness[h];
    if (Object.keys(perHarness).length) section.per_harness = perHarness; else delete section.per_harness;
    try { laneTurnSettings(section, nested[1]!); } catch (e) { return fail(`${(e as Error).message} Nothing was written.`); }
  }
  const skills = (doc.skills && typeof doc.skills === 'object' && !Array.isArray(doc.skills) ? doc.skills : {}) as Record<string, unknown>;
  if (Object.keys(section).length) skills.resolver = section; else delete skills.resolver;
  if (Object.keys(skills).length) doc.skills = skills; else delete doc.skills;
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  if (Buffer.byteLength(text) > CONFIG_CAP_BYTES) return fail(`${key}: the config file would be over 1 MB, which gbrain cannot read back. Nothing was written.`);
  assertSkillConfigWriteAllowed(read.path);
  if (Object.keys(doc).length === 0) unlinkSync(read.path);
  else atomicWriteTextFile(read.path, text, { freshMode: 0o600 });
  console.log(action === 'set' ? `Set ${key} = ${JSON.stringify(holder[field])} (file plane: ${read.path})` : `Unset ${key} (file plane)`);
  const invalid = !nested && leaf.startsWith('router') ? routerSettings(section).invalid : nested?.[1] === 'openclaw' && nested[2] === 'router' ? routerSettings(section, 'openclaw').invalid : null;
  if (invalid) console.error(`[config] warning: ${invalid} Until this is fixed the picker does not run, and turns with router on report config_invalid.`);
  return true;
}

export const SKILL_SAVE_DIR_KEY = 'skills.save_dir';

/** The nearest existing ancestor of an absolute path, when it is a writable folder (so the path exists or can be created). */
function creatableParent(path: string): { ok: true } | { ok: false; checked: string } {
  let cur = path;
  for (;;) {
    if (existsSync(cur)) {
      try { if (!statSync(cur).isDirectory()) return { ok: false, checked: cur }; accessSync(cur, fsConstants.W_OK); return { ok: true }; } catch { return { ok: false, checked: cur }; }
    }
    const parent = dirname(cur);
    if (parent === cur) return { ok: false, checked: cur };
    cur = parent;
  }
}

/**
 * gskills G5: `gbrain config set|unset|get skills.save_dir`, file plane and engine-free. The folder must be
 * absolute and exist or be creatable; an unreadable config.json is refused, never replaced.
 */
export function runSkillSaveDirConfigKey(args: string[], home: string): boolean {
  const [action, key, ...rest] = args;
  if (key !== SKILL_SAVE_DIR_KEY || !['set', 'unset', 'get'].includes(action ?? '')) return false;
  const fail = (msg: string, exit = 1): true => { console.error(`[config] ${msg}`); setCliExitVerdict(exit); return true; };
  const read = readResolverConfig(home);
  if (read.state === 'unreadable') return fail(`${read.path} cannot be read (${read.why}); fix it first (skill_resolver_config_unreadable). Nothing was written.`);
  const doc = read.state === 'ok' ? structuredClone(read.doc) : {};
  const skills = (doc.skills && typeof doc.skills === 'object' && !Array.isArray(doc.skills) ? doc.skills : {}) as Record<string, unknown>;
  if (action === 'get') {
    if (typeof skills.save_dir !== 'string') return fail(`Config key not found: ${key}`);
    console.log(skills.save_dir);
    return true;
  }
  if (action === 'unset') {
    if (!('save_dir' in skills)) return fail(`Config key not found: ${key}`);
    delete skills.save_dir;
  } else {
    const value = rest.find((a) => !a.startsWith('-'))?.trim();
    if (!value) return fail(`usage: gbrain config set ${key} <absolute folder>`, 2);
    if (!isAbsolute(value) || value.split(/[\\/]/).includes('..')) return fail(`${key} must be an absolute folder with no '..' segments; got "${value}" (skill_save_dir_invalid). Nothing was written.`, 2);
    const abs = normalize(value);
    const parent = creatableParent(abs);
    if (!parent.ok) return fail(`${key} ${abs} cannot be created: ${parent.checked} is not a writable folder (skill_save_dir_invalid). Nothing was written.`, 2);
    skills.save_dir = abs;
  }
  if (Object.keys(skills).length) doc.skills = skills; else delete doc.skills;
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  assertSkillConfigWriteAllowed(read.path);
  if (Object.keys(doc).length === 0) { if (read.state === 'ok') unlinkSync(read.path); }
  else atomicWriteTextFile(read.path, text, { freshMode: 0o600 });
  console.log(action === 'set' ? `Set ${key} = ${JSON.stringify(skills.save_dir)} (file plane: ${read.path})` : `Unset ${key} (file plane)`);
  return true;
}

export const SKILL_FOLLOW_KEY_PREFIX = 'skills.follow.';
export const SKILL_FOLLOW_KEYS = ['enabled', 'publish', 'source'] as const;
const FOLLOW_SOURCE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface SkillFollowConfig {
  enabled?: boolean;
  publish?: boolean;
  source?: string;
}

/** Read skills.follow.* from config.json (engine-free, never throws). */
export function readSkillFollowConfig(home: string): SkillFollowConfig {
  const read = readResolverConfig(home);
  if (read.state !== 'ok') return {};
  const skills = isPlainObject(read.doc.skills) ? read.doc.skills : null;
  const follow = skills && isPlainObject(skills.follow) ? skills.follow : null;
  if (!follow) return {};
  return {
    ...(typeof follow.enabled === 'boolean' ? { enabled: follow.enabled } : {}),
    ...(typeof follow.publish === 'boolean' ? { publish: follow.publish } : {}),
    ...(typeof follow.source === 'string' && FOLLOW_SOURCE_RE.test(follow.source) ? { source: follow.source } : {}),
  };
}

/** Update skills.follow.* in config.json atomically; null unsets a leaf. */
export function writeSkillFollowConfig(home: string, patch: { enabled?: boolean | null; publish?: boolean | null; source?: string | null }): void {
  if (patch.source === 'default') throw new Error('skills.follow.source cannot be "default"; use a dedicated personal skills source id.');
  const read = readResolverConfig(home);
  if (read.state === 'unreadable') throw new Error(`${read.path} cannot be read (${read.why})`);
  const doc = read.state === 'ok' ? structuredClone(read.doc) : {};
  const skills = isPlainObject(doc.skills) ? { ...doc.skills } : {};
  const follow = isPlainObject(skills.follow) ? { ...skills.follow } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v === null) delete follow[k];
    else follow[k] = v;
  }
  if (Object.keys(follow).length) skills.follow = follow; else delete skills.follow;
  if (Object.keys(skills).length) doc.skills = skills; else delete doc.skills;
  assertSkillConfigWriteAllowed(read.path);
  if (Object.keys(doc).length === 0) { if (read.state === 'ok') unlinkSync(read.path); }
  else atomicWriteTextFile(read.path, `${JSON.stringify(doc, null, 2)}\n`, { freshMode: 0o600 });
}

/** Add (at the end, so harness user folders win name clashes) or remove a directory from skills.resolver.per_harness.<harness>.dirs. */
export function setHarnessSkillDir(home: string, harness: 'claude-code' | 'codex', dir: string, present: boolean): boolean {
  const read = readResolverConfig(home);
  if (read.state === 'unreadable') return false;
  const abs = normalize(dir);
  const doc = read.state === 'ok' ? structuredClone(read.doc) : {};
  const skills = isPlainObject(doc.skills) ? { ...doc.skills } : {};
  const resolver = isPlainObject(skills.resolver) ? { ...skills.resolver } : {};
  const perHarness = isPlainObject(resolver.per_harness) ? { ...resolver.per_harness } : {};
  const entry = isPlainObject(perHarness[harness]) ? { ...(perHarness[harness] as Record<string, unknown>) } : {};
  const before = Array.isArray(entry.dirs) ? entry.dirs.filter((x): x is string => typeof x === 'string') : [];
  const next = present
    ? (before.includes(abs) ? before : [...before, abs])
    : before.filter(d => d !== abs);
  if (JSON.stringify(next) === JSON.stringify(before)) return false;
  if (next.length) entry.dirs = next; else delete entry.dirs;
  if (Object.keys(entry).length) perHarness[harness] = entry; else delete perHarness[harness];
  if (Object.keys(perHarness).length) resolver.per_harness = perHarness; else delete resolver.per_harness;
  if (Object.keys(resolver).length) skills.resolver = resolver; else delete skills.resolver;
  if (Object.keys(skills).length) doc.skills = skills; else delete doc.skills;
  assertSkillConfigWriteAllowed(read.path);
  if (Object.keys(doc).length === 0) { if (read.state === 'ok') unlinkSync(read.path); }
  else atomicWriteTextFile(read.path, `${JSON.stringify(doc, null, 2)}\n`, { freshMode: 0o600 });
  return true;
}

/** G2: gbrain config set|unset|get skills.follow.<enabled|publish|source>, file plane and engine-free. */
export function runSkillFollowConfigKey(args: string[], home: string): boolean {
  const [action, key, ...rest] = args;
  if (!key?.startsWith(SKILL_FOLLOW_KEY_PREFIX) || !['set', 'unset', 'get'].includes(action ?? '')) return false;
  const leaf = key.slice(SKILL_FOLLOW_KEY_PREFIX.length);
  const fail = (msg: string, exit = 1): true => { console.error(`[config] ${msg}`); setCliExitVerdict(exit); return true; };
  if (!(SKILL_FOLLOW_KEYS as readonly string[]).includes(leaf)) {
    return fail(`Unknown config key "${key}". skills.follow keys: ${SKILL_FOLLOW_KEYS.map(k => SKILL_FOLLOW_KEY_PREFIX + k).join(', ')}. Nothing was written.`, 2);
  }
  const read = readResolverConfig(home);
  if (read.state === 'unreadable') return fail(`${read.path} cannot be read (${read.why}); fix it first (skill_resolver_config_unreadable). Nothing was written.`);
  const cur = readSkillFollowConfig(home) as Record<string, unknown>;
  if (action === 'get') {
    if (cur[leaf] === undefined) return fail(`Config key not found: ${key}`);
    console.log(typeof cur[leaf] === 'string' ? cur[leaf] : JSON.stringify(cur[leaf]));
    return true;
  }
  if (action === 'unset') {
    if (cur[leaf] === undefined) return fail(`Config key not found: ${key}`);
    writeSkillFollowConfig(home, { [leaf]: null });
    console.log(`Unset ${key} (file plane)`);
    return true;
  }
  const raw = rest.find((a) => !a.startsWith('-'))?.trim();
  if (raw === undefined) return fail(`usage: gbrain config set ${key} ${leaf === 'source' ? '<source_id>' : 'true|false'}`, 2);
  if (leaf === 'enabled' || leaf === 'publish') {
    if (raw !== 'true' && raw !== 'false') return fail(`${key} must be true or false; got "${raw}". Nothing was written.`, 2);
    writeSkillFollowConfig(home, { [leaf]: raw === 'true' });
    console.log(`Set ${key} = ${raw} (file plane: ${read.path})`);
    return true;
  }
  if (!FOLLOW_SOURCE_RE.test(raw)) return fail(`${key} must be a lowercase source id (a-z, 0-9, _ and -, up to 64); got "${raw}". Nothing was written.`, 2);
  if (raw === 'default') return fail(`${key} cannot be "default" (the default memory source stays untouched); use a dedicated source id such as personal-skills. Nothing was written.`, 2);
  writeSkillFollowConfig(home, { source: raw });
  console.log(`Set ${key} = ${JSON.stringify(raw)} (file plane: ${read.path})`);
  return true;
}
