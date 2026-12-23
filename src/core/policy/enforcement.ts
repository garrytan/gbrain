/**
 * The enforcement mode (decisions B and C). advisory (the default) answers advice only; enforced makes gbrain refuse its
 * own outside actions the policy denies, asks about or has no budget left for (dispatch-guard.ts); host answers advice
 * only and names the owner's host as the authority, so an owner whose host already decides sends is never overridden
 * (R94), and the no-policy ask-first default (decision I) is off.
 *
 * The mode is a reserved config key (`policy.enforcement`) holding the mode and the owner's proof bound to it. A missing
 * value reads as advisory, so nothing changes behavior until the owner turns it on. A stored value whose proof does not
 * verify (an upgrade changed the digest, or the record was edited) is never a silent advisory: it reads as unverified
 * with code policy_upgrade_reapproval. A claimed enforced mode, or one that cannot be read at all, stays enforced and
 * every verb asks (check.ts); a claimed advisory or host mode keeps that mode, so the owner's host is never overridden.
 */
import { createHash } from 'node:crypto';
import { readBrainRef } from '../brain-ref.ts';
import type { BrainEngine } from '../engine.ts';
import type { Action } from '../agent-output.ts';
import type { PolicyHookMarking } from '../setup/policy-hook.ts';
import { confirmOnTerminal, confirmRequiredError, OWNER_SESSION_ENFORCE_ROUTE, POLICY_ENFORCEMENT_KEY, withOwnerProof, type OwnerProof, type TerminalProbe } from './authority.ts';

/** What a harness policy hook's own command says about enforcement (setup/policy-hook.ts): enforced or not_enforced. */
export const POLICY_ENFORCEMENT_ENV = 'GBRAIN_POLICY_ENFORCEMENT';
/** The brain_ref that enforcement belongs to, beside it in the same command. */
export const POLICY_BRAIN_ENV = 'GBRAIN_POLICY_BRAIN';
/** A brain without a brain_ref, in the hook's command, the prefilter's map and a hook request. */
export const UNKNOWN_BRAIN = 'unknown';

export const ENFORCEMENT_MODES = ['advisory', 'enforced', 'host'] as const;
export type EnforcementMode = (typeof ENFORCEMENT_MODES)[number];

/** `on` and `off` are the CLI's aliases for enforced and advisory. */
export function parseEnforcementMode(raw: unknown): EnforcementMode | null {
  if (raw === 'on') return 'enforced';
  if (raw === 'off') return 'advisory';
  return (ENFORCEMENT_MODES as readonly unknown[]).includes(raw) ? raw as EnforcementMode : null;
}

/** What the owner's proof binds: the exact mode, so a proof for one mode never stands for another. */
export function enforcementDigest(mode: EnforcementMode): string {
  return createHash('sha256').update(`${POLICY_ENFORCEMENT_KEY}=${mode}`).digest('hex');
}

interface StoredEnforcement { mode: EnforcementMode; proof: OwnerProof }

export interface EnforcementRead {
  mode: EnforcementMode;
  proof: OwnerProof | null;
  /** The stored record does not verify; stored_mode is the mode it claims, or null when it cannot be read. */
  unverified: { code: 'policy_upgrade_reapproval'; stored_mode: EnforcementMode | null } | null;
}

export async function readEnforcement(engine: Pick<BrainEngine, 'getConfig'>): Promise<EnforcementRead> {
  const raw = await engine.getConfig(POLICY_ENFORCEMENT_KEY);
  if (raw === null || raw === undefined) return { mode: 'advisory', proof: null, unverified: null };
  let stored: Partial<StoredEnforcement> | null = null;
  try { stored = JSON.parse(raw) as Partial<StoredEnforcement>; } catch { stored = null; } // silent-read-ok: an unreadable record is reported unverified below and fails closed
  const claimed = stored && (ENFORCEMENT_MODES as readonly unknown[]).includes(stored.mode) ? stored.mode! : null;
  const proof = stored?.proof;
  if (claimed && proof && (proof.method === 'terminal' || proof.method === 'owner_session') && proof.digest === enforcementDigest(claimed)) return { mode: claimed, proof, unverified: null };
  return { mode: claimed === 'advisory' || claimed === 'host' ? claimed : 'enforced', proof: null, unverified: { code: 'policy_upgrade_reapproval', stored_mode: claimed } };
}

export async function enforcementMode(engine: Pick<BrainEngine, 'getConfig'>): Promise<EnforcementMode> {
  return (await readEnforcement(engine)).mode;
}

/** The owner's one step for an unverified record: set the mode again, which writes a fresh proof. */
export function unverifiedFix(read: EnforcementRead): Action | null {
  if (!read.unverified) return null;
  const mode = read.unverified.stored_mode ?? 'enforced';
  return { argv: ['gbrain', 'policy', 'enforce', mode], consent: [], actor: 'user', requires_exclusive: false,
    why: `policy_upgrade_reapproval: the stored enforcement mode${read.unverified.stored_mode ? ` (${read.unverified.stored_mode})` : ''} no longer verifies, so gbrain treats it as ${read.mode}${read.mode === 'enforced' ? ' and every outside action asks' : ''} until the owner sets it again.`,
    user_message: `Your agent policy's enforcement mode needs confirming again. Run this in your own terminal: gbrain policy enforce ${mode} (or POST ${OWNER_SESSION_ENFORCE_ROUTE.replace(/^POST /, '')} in the owner session).` };
}

const MODE_LINES: Record<EnforcementMode, string> = {
  advisory: 'advisory: policy_check answers advice; your harness keeps its own approvals and gbrain refuses nothing.',
  enforced: 'enforced: gbrain refuses its own outside actions (a purge counts as delete) that the policy denies, asks about or has no budget left for, until you approve that one action.',
  host: 'host: your host decides; gbrain answers advice only and never overrides it, and no policy means no gbrain opinion.',
};

export function describeMode(mode: EnforcementMode): string {
  return MODE_LINES[mode];
}

/** gbrain policy enforce: the owner confirms at the terminal, or `proof` comes from the owner session. */
export async function setEnforcement(engine: BrainEngine, mode: EnforcementMode, opts: { proof?: (digest: string) => OwnerProof; probe?: TerminalProbe } = {}): Promise<{ status: 'unchanged' | 'changed'; mode: EnforcementMode; was: EnforcementMode; hooks: PolicyHookMarking[] }> {
  const read = await readEnforcement(engine);
  const was = read.mode;
  const { reconcilePolicyHooks } = await import('../setup/policy-hook.ts');
  if (was === mode && !read.unverified) return { status: 'unchanged', mode, was, hooks: await reconcilePolicyHooks(engine) };
  const digest = enforcementDigest(mode);
  const argv = ['gbrain', 'policy', 'enforce', mode];
  const proof = opts.proof ? opts.proof(digest)
    : await confirmOnTerminal({ argv, digest, probe: opts.probe, subject: 'enforcement change', route: OWNER_SESSION_ENFORCE_ROUTE,
      summary: [`Enforcement: ${was}${read.unverified ? ' (its stored record no longer verifies)' : ''} → ${mode}`, describeMode(mode)] });
  if (proof.digest !== digest || proof.method === 'narrowing_only') throw confirmRequiredError(argv, { reason: 'declined' }, '', OWNER_SESSION_ENFORCE_ROUTE);
  const brain = await readBrainRef(engine);
  await withOwnerProof(proof, () => engine.setConfig(POLICY_ENFORCEMENT_KEY, JSON.stringify({ mode, proof } satisfies StoredEnforcement)));
  // Before anything else that can fail. Turning it on goes into the hooks without asking the brain again; turning it off needs
  // the brain to still say so, or a late or cut-off request could take away what the owner turned on again meanwhile.
  const hooks = await reconcilePolicyHooks(engine, { ...(mode === 'enforced' ? { saved: { enforced: true, proven: true, brain } } : {}), confirmed: was === 'enforced' });
  const saved = await import('./saved-rules.ts');
  await (mode === 'enforced' ? saved.holdSavedRules(engine) : saved.dropSavedRuleCopies(engine));
  return { status: 'changed', mode, was, hooks };
}
