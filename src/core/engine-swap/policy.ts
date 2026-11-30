/**
 * The swap readiness policy (docs/designs/RUST_ENGINE.md "Swap readiness"): the values a readiness verdict depends on
 * that an approved policy may change. Today that is criterion 1's minimum shadow duration.
 *
 * It is a policy value, not a flag. The swap plan resolves the minimum in force for the brain (`policyInForce`), passes
 * it to the readiness evaluator and prints it under criterion 1. `policyHash()` is part of the shadow evidence epoch,
 * so changing the version, the base duration or the unwaivable list starts a new epoch; overrides, their expiry and
 * their binding are not inputs to it. Only this file sets the policy, and a change is a reviewed commit. A duration
 * with an expiry date falls back to the design's default once the date has passed.
 *
 * Privacy, fingerprints, topology, platform, capabilities, recovery drills, caught-up following and the final digests
 * are never part of a policy: `UNWAIVABLE` names them, and the evaluator applies them whatever the policy says.
 */
import { createHash } from 'node:crypto';
import { brainRefFor } from '../brain-ref.ts';

/** The design's default: at least 14 days of shadowing in the epoch. */
export const DEFAULT_SHADOW_MIN_DAYS = 14;

export type ShadowDuration =
  | { kind: 'days'; days: number; expires?: string }
  | { kind: 'not_required'; expires?: string };

/** The ruling behind an override, quoted as given: the words, who gave them, when and where. */
export interface OverrideRuling {
  words: string;
  by: string;
  /** Local time of the ruling, as the ruling states it. */
  at: string;
  place: string;
}

/**
 * A dated override of criterion 1's duration. It applies only while `now` is before `expires`, and never to a brain
 * with managed storage (which the swap refuses anyway). A `brain_ref` binds it to the one brain whose
 * `brainRefFor(persistence_brain.brain_id)` equals it; a null `brain_ref` applies it to every brain without managed
 * storage. Once it expires the policy's own duration (14 days) stands again.
 */
export interface ShadowOverride {
  id: string;
  brain_ref: string | null;
  shadow_min: { kind: 'days'; days: number };
  expires: string;
  ruling: OverrideRuling;
}

export interface ReadinessPolicy {
  version: 1;
  /** Criterion 1's minimum shadow duration. */
  shadow_min: ShadowDuration;
  /** Who approved this value and when (`D14`, or the ruling that changed it). */
  approved_by: string;
  /** Dated per-brain overrides of `shadow_min`; the first that applies wins. */
  overrides?: readonly ShadowOverride[];
}

/** The approved policy. Change it only with the maintainer's ruling, and name the ruling in `approved_by`. */
export const READINESS_POLICY: ReadinessPolicy = {
  version: 1,
  shadow_min: { kind: 'days', days: DEFAULT_SHADOW_MIN_DAYS },
  approved_by: 'D14 (docs/designs/RUST_ENGINE.md "Swap readiness")',
  overrides: [{
    // C1 of the opt-in swap ask (the maintainer's dated ruling, "Do it", 2026-11-21 at 1:17 PM PST) kept the opt-in
    // swap with a dated 5-day override of criterion 1. The swap opens Thu Dec 3 (SWAP_OPENS_AT), after the swap safety
    // checks, so the opt-in swap itself runs from then. A1 (below) applies the override to every opt-in brain until the
    // end of Dec 8 PST: `brain_ref` null means every brain without managed storage, and the expiry is 2026-12-09 at
    // 12:00 AM PST.
    id: 'c1-dec1-swap',
    brain_ref: null,
    shadow_min: { kind: 'days', days: 5 },
    expires: '2026-12-09T08:00:00.000Z',
    ruling: {
      words: 'Do it', by: 'the maintainer', at: '2026-11-25 at 3:20 PM PST',
      place: 'maintainer ruling (2026-11-25, A1)',
    },
  }],
};

/** When the opt-in swap opens: Thu 2026-12-03 00:00 Pacific. A run (`--yes` or `--resume`) before it refuses `swap_not_open`. */
export const SWAP_OPENS_AT = '2026-12-03T08:00:00.000Z';

/**
 * The highest adapter number already assigned (2026-11-29 table, PR numbers): 46 on master, 47 PR 10710, 48 this build,
 * 49 the multiuser branch, 50 PR 10410, 51 PR 10690, 52 the watermark PR, 53 PR 10623. Multiuser bumps take 54 and up.
 */
export const ASSIGNED_ADAPTER_NUMBERS_THROUGH = 53;

/**
 * The lowest shadow adapter number (the `adapter<N>` in the epoch's recorded adapter identity) whose evidence a swap
 * run accepts. Five fixes must be in the adapter that produced the evidence: PR 10623, PR 10673, PR 10710 (the
 * privport owner-only flags fix), the D1 strict-mode fix and the privport Dec 4 privacy fix (the seven serve-time
 * privacy items that PR 10710's final review marks "blocks the swap until fixed": items 1-6 and 8, in the seed, the
 * read pool and the Rust owner-only marks). Three of them have no adapter number yet, so until all five have landed
 * the floor is a closed value far above every assigned number and every multiuser bump: every swap run is refused.
 * When all five have landed, set this to the first adapter number that carries all five, with the ruling that names
 * it (test/engine-swap-guards.serial.test.ts pins the value).
 */
export const SWAP_MIN_ADAPTER_VERSION = 1000;

/** The brain reference an override binds: a one-way digest of `persistence_brain.brain_id` (src/core/brain-ref.ts). */
export { brainRefFor };

export type OverrideMiss = 'another_brain' | 'expired' | 'managed' | 'unknown_brain';

/** The policy in force for one brain at `now`: the base policy, or the base with an applying override's duration. */
export interface PolicyInForce {
  policy: ReadinessPolicy;
  /** The override that applies, else the first one listed with why it does not; null when none is listed. */
  override: { id: string; applies: boolean; why: OverrideMiss | null; expires: string; ruling: OverrideRuling } | null;
  /** The policy as the plan prints it, naming the override, its expiry and the ruling's words, time and place. */
  text: string;
  /** Part of the plan hash: it differs when an override applies, so an approved plan cannot carry one elsewhere. */
  hash: string;
  brain_ref: string | null;
}

/** What the policy needs to know about the brain besides its identity. `managed` comes from `readManagedMode`. */
export interface BrainFacts {
  managed: boolean;
}

function overrideMiss(o: ShadowOverride, ref: string | null, brain: BrainFacts, now: Date): OverrideMiss | null {
  const expiry = Date.parse(o.expires);
  if (!Number.isFinite(expiry) || now.getTime() >= expiry) return 'expired';
  // Fail closed: only an explicit `managed: false` lets an override apply.
  if (brain.managed !== false) return 'managed';
  if (o.brain_ref === null) return null;
  if (ref === null) return 'unknown_brain';
  return ref === o.brain_ref ? null : 'another_brain';
}

const MISS_TEXT: Record<OverrideMiss, string> = {
  another_brain: 'it is for another brain',
  expired: 'it has expired',
  managed: 'this brain uses managed storage',
  unknown_brain: 'this brain has no persistence identity',
};

function quote(r: OverrideRuling): string {
  return `${r.by}, "${r.words}" (${r.place}, ${r.at})`;
}

/**
 * Resolves the policy for the brain whose `persistence_brain.brain_id` is `brainId` (null when unknown) and whose
 * managed mode is `brain.managed`. The swap plan passes the result to `evaluateReadiness`.
 */
export function policyInForce(base: ReadinessPolicy, brainId: string | null, now: Date, brain: BrainFacts): PolicyInForce {
  const ref = brainId ? brainRefFor(brainId) : null;
  const { overrides, ...plain } = base;
  const list = overrides ?? [];
  const hit = list.find(o => overrideMiss(o, ref, brain, now) === null);
  const shown = hit ?? list[0];
  const why = shown && !hit ? overrideMiss(shown, ref, brain, now) : null;
  const scope = hit?.brain_ref === null ? 'every brain without managed storage' : 'this brain only';
  const policy: ReadinessPolicy = hit
    ? { ...plain, shadow_min: { ...hit.shadow_min, expires: hit.expires }, approved_by: `${quote(hit.ruling)}; override ${hit.id}, ${scope}` }
    : plain;
  const note = shown && why ? `; override ${shown.id} (${quote(shown.ruling)}, until ${shown.expires}) does not apply: ${MISS_TEXT[why]}` : '';
  return {
    policy,
    override: shown ? { id: shown.id, applies: !!hit, why, expires: shown.expires, ruling: shown.ruling } : null,
    text: describePolicy(policy, now) + note,
    hash: createHash('sha256').update(JSON.stringify({ policy: policyHash(policy), override: hit?.id ?? null, brain_ref: hit ? ref : null }))
      .digest('hex').slice(0, 16),
    brain_ref: ref,
  };
}

/** The criterion 1 line the swap report prints: the minimum in force and where it comes from. */
export function shadowMinLine(p: PolicyInForce, now: Date): string {
  const e = effectiveShadowMin(p.policy, now);
  const value = e.required ? `${e.days} days` : 'not required';
  if (p.override?.applies && !e.expired) return `minimum in force: ${value}, from override ${p.override.id} until ${p.override.expires}`;
  const miss = p.override && p.override.why ? ` (override ${p.override.id} does not apply: ${MISS_TEXT[p.override.why]})` : '';
  return `minimum in force: ${value}, the default${miss}`;
}

/** What no policy can waive (the design's list); the evaluator checks each whatever the policy says. */
export const UNWAIVABLE = [
  'privacy', 'fingerprints', 'topology', 'platform', 'capabilities', 'recovery_drills', 'caught_up_following', 'final_digests',
] as const;

/** The duration in force at `now`: an expired value falls back to the design's default. */
export function effectiveShadowMin(policy: ReadinessPolicy, now: Date): { required: boolean; days: number; expired: boolean } {
  const d = policy.shadow_min;
  const expired = d.expires !== undefined && Number.isFinite(Date.parse(d.expires)) && now.getTime() >= Date.parse(d.expires);
  if (expired || (d.expires !== undefined && !Number.isFinite(Date.parse(d.expires)))) {
    return { required: true, days: DEFAULT_SHADOW_MIN_DAYS, expired: true };
  }
  if (d.kind === 'not_required') return { required: false, days: 0, expired: false };
  if (!Number.isFinite(d.days) || d.days < 0) return { required: true, days: DEFAULT_SHADOW_MIN_DAYS, expired: false };
  return { required: true, days: d.days, expired: false };
}

/** The policy as the plan prints it. */
export function describePolicy(policy: ReadinessPolicy, now: Date): string {
  const e = effectiveShadowMin(policy, now);
  const d = policy.shadow_min;
  const value = d.kind === 'not_required' ? 'not required' : `${d.days} days`;
  const expiry = d.expires ? ` until ${d.expires}` : '';
  const fallback = e.expired ? ` (expired; ${DEFAULT_SHADOW_MIN_DAYS} days applies)` : '';
  return `minimum shadow duration ${value}${expiry}${fallback}; approved by ${policy.approved_by}`;
}

/** The readiness-policy hash: part of the plan hash and of the evidence epoch. */
export function policyHash(policy: ReadinessPolicy): string {
  return createHash('sha256').update(JSON.stringify({ v: policy.version, shadow_min: policy.shadow_min, unwaivable: UNWAIVABLE })).digest('hex').slice(0, 16);
}
