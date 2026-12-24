/** Which policy name an MCP request stands under, and whether it may ask at all. Whatever can't be told is refused. */
import { STDIO_MEMBER_KEY, stdioMemberIdentity } from '../access/caller.ts';
import type { BrainEngine } from '../engine.ts';
import type { AuthInfo } from '../ops/contract.ts';
import { currentCallerAccess, OWNER_MEMBER_KEY, readServesPolicy } from '../search/private-visibility.ts';
import type { Caller } from './access.ts';

export interface Connection {
  auth?: AuthInfo;
  transport?: string;
  /** `false` only for `gbrain call` on this machine. */
  remote?: boolean;
  stdioMember?: string;
  /** The call reads as another member (`--as`). */
  asMember?: boolean;
}

/** Any member except the brain's owner is restricted. */
async function isOwner(engine: BrainEngine, member: string): Promise<boolean> {
  return (await engine.getConfig(OWNER_MEMBER_KEY))?.trim() === member;
}

/** A connection that is bound to nobody is the owner's only as long as the brain serves one person. */
const servesOne = async (engine: BrainEngine): Promise<boolean> => !(await readServesPolicy(engine)).several;

async function stdioAllowed(engine: BrainEngine, registered: string | undefined): Promise<boolean> {
  const member = registered ?? (await engine.getConfig(STDIO_MEMBER_KEY))?.trim();
  if (!member) return registered === undefined && await servesOne(engine);
  return await isOwner(engine, member) && (await stdioMemberIdentity(engine, member)).includes(`member:${member}`);
}

/** The local pipe, or a verified token. A request on behalf of somebody else has no name of its own in the policy. */
export async function mcpCaller(engine: BrainEngine, { auth, transport, remote, stdioMember, asMember }: Connection): Promise<Caller> {
  const { audience, actor } = currentCallerAccess(), forOther = Boolean(asMember || audience || actor);
  const allowed = async (check: () => Promise<boolean>): Promise<boolean> => {
    try { return !forOther && await check(); } catch { return false; } // silent-read-ok: a member binding that can't be read is treated as restricted
  };
  if (!auth && (remote === false || transport === 'stdio')) {
    const own = await allowed(() => stdioAllowed(engine, stdioMember));
    return { principal: own ? 'mcp-stdio' : 'mcp-stdio-member', allowed: own };
  }
  const principal = auth?.principal, member = auth?.member;
  if (!principal) return { principal: 'mcp-unidentified', allowed: false };
  return { principal: `mcp:${principal.kind}:${principal.id}`, allowed: member !== undefined && await allowed(() => member === null ? servesOne(engine) : isOwner(engine, member!.id)) };
}
