/**
 * Whose session a context pack, delta or hook block is for. The brain owner's own sessions get the owner's private
 * notes and facts; every other session keeps the world view it had, and so does one whose owner cannot be told.
 *
 * - `gbrain context-pack` and `gbrain delta` on the brain's own machine are the owner's (OperationContext.remote is
 *   false), as for every other local command.
 * - A remote call is the owner's when its credential reads as the owner (CallerAccess.owner, access/caller.ts).
 * - A Claude Code or Codex hook is the owner's when the hook says so (commands/hook-own-session-claim.ts) and the harness's own
 *   connection is bound to the owner, or nobody else was ever a member. The stdio serve that answers may belong to another
 *   harness, so it goes by the binding the hook names. It reads exactly what the owner's own credential reads, so
 *   another member's pages stay closed.
 * - OpenClaw never is, nor a command it runs, unless that asks: other people can read along in its chats.
 *
 * `include_private: false` on a call, or `gbrain config set context.private_notes off`, keeps private notes out; an
 * unreadable setting counts as off.
 */
import type { BrainEngine } from '../engine.ts';
import type { FirstSessionLane } from '../onboard/first-session.ts';
import type { OperationContext } from '../ops/contract.ts';
import { appliesRemoteReadPolicy, callerIsOwner, currentCallerAccess, withCallerAccess, type CallerAccess } from '../search/private-visibility.ts';
import { withStrictWorldAccess } from './context-pack-bounded.ts';
import { startedByOpenClaw } from './session-speaker.ts';

/** What a hook of the owner's own session sends; `member` is absent when its harness's connection is bound to nobody. */
export interface OwnSessionClaim { member?: string }

export const PRIVATE_NOTES_KEY = 'context.private_notes';

/** On unless the owner turned it off. */
export async function privateNotesEnabled(engine: Pick<BrainEngine, 'getConfig'>): Promise<boolean> {
  try {
    const value = (await engine.getConfig(PRIVATE_NOTES_KEY))?.trim().toLowerCase();
    return !(value && ['off', 'false', '0', 'no'].includes(value));
  } catch { // silent-read-ok: an unreadable setting keeps private notes out
    return false;
  }
}

/**
 * Runs a context_pack or delta read with the privacy its caller asked for: `includePrivate` is true for a trusted local
 * caller that did not decline, and the owner's remote read that declined runs world-only. `declined` says the owner
 * asked for no private notes, per call or by the setting, which a local `include_private: true` overrides. `asOwner`
 * says that remote read is still about the owner, whom the world-only record no longer names. Any other
 * caller's read is unchanged, whatever it asks for.
 */
export async function withPackPrivacy<T>(ctx: OperationContext, asked: unknown, read: (includePrivate: boolean, declined: boolean, asOwner: boolean) => Promise<T>): Promise<T> {
  const local = !appliesRemoteReadPolicy(ctx.remote);
  if (!local && !callerIsOwner()) return read(false, false, false);
  const wanted = (local && asked === true) || (asked !== false && !(local && startedByOpenClaw(process.env)) && await privateNotesEnabled(ctx.engine));
  if (local) return read(wanted, !wanted, false);
  if (wanted) return read(false, false, false);
  const asOwner = (await import('../access/member-facts.ts')).ownerSpeaksForItself(ctx);
  const { hiddenSources } = currentCallerAccess();
  return withStrictWorldAccess(() => withCallerAccess({ hiddenSources }, () => read(false, true, asOwner)));
}

/**
 * The owner's access record for a hook session that claims to be the owner's own. Null when it is somebody else's (its
 * harness is bound to another member) or the setting is off; `unsure` when nobody can say: the harness is bound to nobody
 * on a brain that has or had another member (disabled ones included), another kind of serve answers (member-bound,
 * read-only, HTTP), or a read failed. Both keep private notes out.
 */
export async function ownSessionAccess(engine: BrainEngine, claim: OwnSessionClaim, lane: FirstSessionLane | undefined): Promise<Partial<CallerAccess> | 'unsure' | null> {
  if (!await privateNotesEnabled(engine)) return null;
  try {
    const { remoteCallerAccess, STDIO_MEMBER_KEY } = await import('../access/caller.ts');
    const read = (member?: string) => remoteCallerAccess(engine, undefined, undefined, 'stdio', null, member, true);
    const asked = await read(claim.member);
    if (asked.owner !== true && (claim.member !== undefined || (await engine.getConfig(STDIO_MEMBER_KEY))?.trim())) return null;
    if (lane !== 'owner') return 'unsure';
    if (asked.owner === true) return asked;
    if (asked.remotePolicy?.servesUnknown || asked.remotePolicy?.serves?.several) return 'unsure';
    const { listMembers } = await import('../access/members.ts');
    const owner = asked.remotePolicy?.ownerMember;
    if ((await listMembers(engine, { includeRemoved: true })).some((m) => m.id !== owner)) return 'unsure';
    if (!owner) return { ...asked, owner: true, hidePrivate: false, labelledOnly: false };
    const own = await read(owner);
    return own.owner === true ? own : 'unsure';
  } catch { // silent-read-ok: a binding that cannot be read keeps private notes out, and the session start says so
    return 'unsure';
  }
}

/**
 * Runs a hook read as the owner's own session when it is one, else as every push read before; `unsure` says the claim
 * could not be settled, `worldTools` that the owner's harness is bound to nobody, so its own tools open no private page.
 */
export async function withHookSession<T>(engine: BrainEngine, claim: OwnSessionClaim | undefined | false, lane: FirstSessionLane | undefined, read: (own: boolean, unsure: boolean, worldTools: boolean) => Promise<T>): Promise<T> {
  const access = claim && typeof claim === 'object' ? await ownSessionAccess(engine, claim, lane) : null;
  if (!claim || !access || access === 'unsure') return read(false, access === 'unsure', false);
  const { STDIO_MEMBER_KEY } = await import('../access/caller.ts');
  const worldTools = claim.member === undefined && !(await engine.getConfig(STDIO_MEMBER_KEY))?.trim();
  return withCallerAccess(access, () => read(true, false, worldTools));
}

/** Whose connection a remote call came over: the brain owner's, another member's, nobody's, or `off` with the setting. */
export type ConnectionOwner = 'owner' | 'other' | 'unbound' | 'off';

/**
 * `context_pack` with a `window`: what a hook adds to a prompt when its harness reaches this brain over HTTP. Only the
 * owner's own credential gets notes, by the same rules as a hook on the brain's machine; every other caller gets `session`
 * alone. With `include_private: false` that is all the owner's gets too: the hook asks so before it sends anybody the prompt.
 */
export async function ownerTurn(ctx: OperationContext, window: string, asked: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { MEMORY_VERBS_VERSION } = await import('../verbs.ts');
  const session: ConnectionOwner = !await privateNotesEnabled(ctx.engine) ? 'off'
    : callerIsOwner() ? 'owner' : currentCallerAccess().identity.some((p) => p.startsWith('member:')) ? 'other' : 'unbound';
  const reply = (text: string) => ({ protocol_version: MEMORY_VERBS_VERSION, entities: [], cards: [], open_threads: [], facts: [], entity_facts: [], text, session });
  if (session !== 'owner' || asked.include_private === false) return reply('');
  const [{ assembleTurnContext }, { parseWindow }, { lexicalArmsEnabled }, { sourceScopeOpts }, { proactiveEligibility }] = await Promise.all([
    import('./turn-context.ts'), import('./volunteer.ts'), import('./reflex.ts'), import('../ops/context.ts'), import('../eligibility/registry.ts')]);
  const scope = sourceScopeOpts(ctx);
  const readable = scope.sourceIds ?? [scope.sourceId ?? 'default'];
  const home = ctx.sourceId && readable.includes(ctx.sourceId) ? ctx.sourceId : readable[0]!;
  const turn = await assembleTurnContext(ctx.engine, {
    sourceId: home, pageSourceIds: [...new Set([home, ...readable])], window: parseWindow(window), ownSession: true, lexicalArms: lexicalArmsEnabled(ctx.config),
    eligibility: await proactiveEligibility(ctx, 'hook.user_prompt', { minTrust: asked.min_trust }),
    ...(typeof asked.prior_context === 'string' ? { priorContextText: asked.prior_context } : {}),
    ...(typeof asked.session_id === 'string' ? { sessionId: asked.session_id } : {}),
  });
  return reply(turn.text);
}

/** The one line a session start says when GBrain can't tell whose session it is: why, or the command that settles it. */
export function ownSessionNote(harness: string | undefined, unbound: boolean | 'server' | 'several'): string {
  const command = unbound === 'server' ? 'gbrain auth rescope --token <name> --member <owner>` on the brain\'s machine' : `gbrain setup ${harness === 'codex' ? 'codex' : 'claude-code'} --stdio-member <owner>\``;
  return "GBrain can't tell whose session this is, so it left the owner's private notes out."
    + (unbound === 'several' ? ' The settings here name more than one gbrain connection, or one from this project\'s files; with only one, in the owner\'s own settings, it can tell.'
      : unbound ? ` If this is the owner's session, bind its connection once: \`${command}.` : '');
}
