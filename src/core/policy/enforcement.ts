/**
 * The enforcement mode (decisions B and C). advisory (the default) answers advice only; enforced makes gbrain refuse its
 * own outside actions the policy denies, asks about or has no budget left for (dispatch-guard.ts); host answers advice
 * only and names the owner's host as the authority, so an owner whose host already decides sends is never overridden
 * (R94), and the no-policy ask-first default (decision I) is off.
 *
 * The mode is a reserved config key (`policy.enforcement`) holding the mode and the owner's proof bound to it. A
 * missing, unreadable or unproven value reads as advisory, so nothing changes behavior until the owner turns it on.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { confirmOnTerminal, confirmRequiredError, OWNER_SESSION_ENFORCE_ROUTE, POLICY_ENFORCEMENT_KEY, withOwnerProof, type OwnerProof, type TerminalProbe } from './authority.ts';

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

export async function readEnforcement(engine: Pick<BrainEngine, 'getConfig'>): Promise<{ mode: EnforcementMode; proof: OwnerProof | null }> {
  const raw = await engine.getConfig(POLICY_ENFORCEMENT_KEY);
  if (!raw) return { mode: 'advisory', proof: null };
  try {
    const stored = JSON.parse(raw) as StoredEnforcement;
    const mode = (ENFORCEMENT_MODES as readonly unknown[]).includes(stored.mode) ? stored.mode : null;
    const proof = stored.proof;
    if (!mode || !proof || (proof.method !== 'terminal' && proof.method !== 'owner_session') || proof.digest !== enforcementDigest(mode)) return { mode: 'advisory', proof: null };
    return { mode, proof };
  } catch {
    return { mode: 'advisory', proof: null }; // silent-read-ok: an unreadable mode is advisory, the default that changes no behavior
  }
}

export async function enforcementMode(engine: Pick<BrainEngine, 'getConfig'>): Promise<EnforcementMode> {
  return (await readEnforcement(engine)).mode;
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
export async function setEnforcement(engine: BrainEngine, mode: EnforcementMode, opts: { proof?: (digest: string) => OwnerProof; probe?: TerminalProbe } = {}): Promise<{ status: 'unchanged' | 'changed'; mode: EnforcementMode; was: EnforcementMode }> {
  const was = await enforcementMode(engine);
  if (was === mode) return { status: 'unchanged', mode, was };
  const digest = enforcementDigest(mode);
  const argv = ['gbrain', 'policy', 'enforce', mode];
  const proof = opts.proof ? opts.proof(digest)
    : await confirmOnTerminal({ argv, digest, probe: opts.probe, subject: 'enforcement change', route: OWNER_SESSION_ENFORCE_ROUTE,
      summary: [`Enforcement: ${was} → ${mode}`, describeMode(mode)] });
  if (proof.digest !== digest || proof.method === 'narrowing_only') throw confirmRequiredError(argv, { reason: 'declined' }, '', OWNER_SESSION_ENFORCE_ROUTE);
  await withOwnerProof(proof, () => engine.setConfig(POLICY_ENFORCEMENT_KEY, JSON.stringify({ mode, proof } satisfies StoredEnforcement)));
  return { status: 'changed', mode, was };
}
