/**
 * Which attached libraries this host's own agent session may read right now.
 *
 * Answers the same question the library tools answer for a local stdio caller, for
 * callers that have no request context: the serve socket and OpenClaw's prompt
 * assembly. A configured member binding, owner or restriction always needs a live
 * grant; a binding that no longer resolves to a member gets nothing.
 */
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { readLiveMember, type MemberBindingVia } from '../engine-sql/access-control.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { resolveAuthorizedLibraries } from './grants.ts';

type AccessEngine = Pick<BrainEngine, 'executeRaw' | 'getConfig'>;

async function setting(engine: AccessEngine, key: string): Promise<string | null> {
  const value = await engine.getConfig(key).catch((e) => {
    rethrowCapabilityRefusal(e);
    if (isMissingSchemaObject(e, 'table', ['config'])) return null;
    throw e;
  });
  return value?.trim() || null;
}

async function boundMember(engine: AccessEngine, via: MemberBindingVia, key: string) {
  return readLiveMember(engine, via, key).catch((e) => {
    rethrowCapabilityRefusal(e);
    if (isMissingSchemaObject(e, 'table', ['access_members', 'access_group_members'])) return null;
    throw e;
  });
}

export async function readHostLibrarySlugs(engine: AccessEngine, opts: {
  /** --stdio-member of the serve. */
  stdioMember?: string;
  /** GBRAIN_ENFORCED_MEMBER: like a bound member, and never the owner. */
  enforcedMember?: string;
} = {}): Promise<string[]> {
  const [restricted, owner, configuredMember] = await Promise.all([
    setting(engine, 'access.restrictions_present'),
    setting(engine, 'access.owner_member'),
    setting(engine, 'mcp.stdio_member'),
  ]);
  const enforced = opts.enforcedMember !== undefined;
  const flagMember = (opts.enforcedMember ?? opts.stdioMember)?.trim() || null;
  const governed = restricted === '1' || owner !== null || enforced || flagMember !== null || configuredMember !== null;
  const member = flagMember
    ? await boundMember(engine, 'member', flagMember)
    : configuredMember && !enforced
      ? await boundMember(engine, 'stdio_config', 'mcp.stdio_member')
      : null;
  const isOwner = !enforced && owner !== null && member?.id === owner;
  const libraries = await resolveAuthorizedLibraries(engine, {
    isTrustedLocalCli: false,
    isUnrestrictedLocalStdio: !governed,
    requiredPrincipalSets: governed ? [member ? [`member:${member.id}`, ...(member.groups ?? []).map((g) => `group:${g}`)] : []] : [],
    isOwner,
    restricted: governed && !isOwner,
  });
  return libraries.map((l) => l.library_slug);
}
