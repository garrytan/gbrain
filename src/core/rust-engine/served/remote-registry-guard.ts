/**
 * The source registry and config reads a member key sends over the served wire (multi-user trunk; ruling
 * EMBER-mu2-srcconfig-A:0335-PST). A member key may send any read on the remote read list as a raw frame, so these
 * reads, which take no page policy, are cut to what the member may see:
 *  - readSourceRow and getSourceStrictness answer a source outside the caller's grant as missing (null, false);
 *  - listSourceLocalPaths lists the local paths of the granted sources' own rows, each once (the brain-wide list is not
 *    read, so no other source shapes the answer);
 *  - hasGuestSource answers for the sources whose pages the caller reads (its grant, plus the default core block:
 *    remote-arg-scope.ts coreGrant). Every guest note lives in a guest source and a member's reads are cut to those
 *    sources, so a member whose sources hold no guest source reads no guest note to stamp;
 *  - getConfig, getConfigValues and listConfigKeys read only the keys remote-config-classes.ts lets a member read:
 *    getConfig and getConfigValues refuse a key it may not read (permission_denied, read_out_of_scope; nothing is
 *    read), and a key whose value is a source id (VALUE_NAMES_SOURCE: sources.default) when that value names a
 *    source outside the grant (nothing is returned); listConfigKeys leaves such keys out.
 * Only a call a member key sent is cut: the served session tells remote-member-policy.ts so for each call it wraps
 * (the `memberKey` flag of the frame path and the held-transaction path), and the cut also needs the remote mark. A
 * local caller, the owner's own process and an owner token run every read unchanged. getWorktreeBinding, readOwnerOnlySourceConfig and readScopeSourceConfigs are scoped
 * for every remote caller by remote-arg-scope.ts.
 */
import { opError } from '../../ops/contract.ts';
import { isRemoteCaller } from '../../remote-caller.ts';
import type { BrainEngine } from '../../engine.ts';
import { coreGrant, grantedSources } from './remote-arg-scope.ts';
import { memberMayReadConfig, memberMayReadConfigValue, VALUE_NAMES_SOURCE } from './remote-config-classes.ts';

type Member = (...args: unknown[]) => Promise<unknown>;
type Grant = ReadonlySet<string>;
type Guard = (engine: BrainEngine, grant: Grant, plain: Member, args: unknown[]) => Promise<unknown>;

/** The one refusal of a source-registry or config read a member key may not make. */
export function registryReadRefusal(member: string, why: string): Error {
  return opError('permission_denied', `${member} was refused for this member key: ${why}, so nothing was read.`,
    'A member key reads only the settings and sources its grant covers; the brain owner reads the rest.',
    { reason: 'read_out_of_scope', retryable: false, why, detail: `member=${member} via=served caller=member_key read=nothing` });
}

const VALUE_OUTSIDE = 'the config value names a source outside the grant';

const inGrant = (grant: Grant, id: unknown): boolean => typeof id === 'string' && grant.has(id);

function configKeys(member: string, keys: unknown): string[] {
  if (!Array.isArray(keys) || !keys.every(k => typeof k === 'string')) throw registryReadRefusal(member, 'its keys are not a list of strings');
  return keys as string[];
}

/** The closed table of reads this guard cuts for a member key. */
const REGISTRY_GUARDS: Readonly<Record<string, Guard>> = {
  readSourceRow: async (_e, grant, plain, [sourceId, ...rest]) => (inGrant(grant, sourceId) ? plain(sourceId, ...rest) : null),
  getSourceStrictness: async (_e, grant, plain, [sourceId, ...rest]) => (inGrant(grant, sourceId) ? plain(sourceId, ...rest) : false),
  // Built from the granted rows alone, never intersected with the brain-wide list, so no other source shapes the answer.
  listSourceLocalPaths: async (engine, grant) => {
    const paths = new Set<string>();
    for (const id of [...grant].sort()) {
      const path = (await engine.readSourceRow(id))?.local_path;
      if (path) paths.add(path);
    }
    return [...paths];
  },
  hasGuestSource: async engine => (await engine.listGuestSourceIds([...coreGrant()])).length > 0,
  getConfig: async (_e, grant, plain, [key, ...rest]) => {
    if (typeof key !== 'string' || !memberMayReadConfig(key, grant)) throw registryReadRefusal('getConfig', 'the config key is owner-only or names a source outside the grant');
    const value = await plain(key, ...rest);
    if (!memberMayReadConfigValue(key, value as string | null, grant)) throw registryReadRefusal('getConfig', VALUE_OUTSIDE);
    return value;
  },
  getConfigValues: async (_e, grant, plain, [keys, ...rest]) => {
    const list = configKeys('getConfigValues', keys);
    if (!list.every(key => memberMayReadConfig(key, grant))) throw registryReadRefusal('getConfigValues', 'a config key is owner-only or names a source outside the grant');
    const rows = (await plain(list, ...rest)) as Array<{ key: string; value: string }>;
    if (!rows.every(row => memberMayReadConfigValue(row.key, row.value, grant))) throw registryReadRefusal('getConfigValues', VALUE_OUTSIDE);
    return rows;
  },
  listConfigKeys: async (engine, grant, plain, args) => {
    const keys = ((await plain(...args)) as string[]).filter(key => memberMayReadConfig(key, grant));
    const valued = keys.filter(key => VALUE_NAMES_SOURCE.has(key));
    if (!valued.length) return keys;
    // A value-checked key stays only when its value was read and names a granted source (a row gone meanwhile is left out).
    const shown = new Set((await engine.getConfigValues(valued)).filter(row => memberMayReadConfigValue(row.key, row.value, grant)).map(row => row.key));
    return keys.filter(key => !VALUE_NAMES_SOURCE.has(key) || shown.has(key));
  },
};

/** The members this guard cuts, for the tests that pin it. */
export const REGISTRY_GUARD_MEMBERS: readonly string[] = Object.freeze(Object.keys(REGISTRY_GUARDS));

/**
 * `plain` cut for a call a member key sent (`memberKey`) when `member` is a source-registry or config read; undefined
 * for any other member.
 */
export function remoteRegistryGuard(engine: object, member: string, plain: Member, memberKey: boolean): Member | undefined {
  const guard = Object.hasOwn(REGISTRY_GUARDS, member) ? REGISTRY_GUARDS[member]! : undefined;
  if (!guard) return undefined;
  return (...args) => (memberKey && isRemoteCaller()
    ? guard(engine as BrainEngine, grantedSources() ?? new Set(), plain, args)
    : plain(...args));
}
