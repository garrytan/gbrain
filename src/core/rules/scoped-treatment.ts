/** How a scoped owner correction is treated: only what the owner chose, never read out of the words. Pure: no engine, no imports. */
export const SCOPED_DISPOSITIONS = ['allow', 'draft_only', 'ask', 'deny'] as const;
export type ScopedDisposition = typeof SCOPED_DISPOSITIONS[number];
/** `send` corrections can hold a send; `guidance` ones are only shown and never block one. */
export const SCOPED_ACTIONS = ['send', 'guidance'] as const;
export type ScopedAction = typeof SCOPED_ACTIONS[number];

export interface ScopedTreatment {
  disposition: ScopedDisposition;
  action_class: ScopedAction;
  provenance: string;
  /** The number of the saved correction this one replaces, when the owner or his agent named one. */
  replaces?: number;
}

/** What --sends takes. Left out, the correction is shown and holds nothing. */
export const SEND_CHOICES = ['draft-only', 'ask-first', 'never'] as const;
export type SendChoice = typeof SEND_CHOICES[number];
const SEND_DISPOSITION: Record<SendChoice, ScopedDisposition> = { 'draft-only': 'draft_only', 'ask-first': 'ask', never: 'deny' };

export function treatmentFor(sends: SendChoice | null): Pick<ScopedTreatment, 'disposition' | 'action_class'> {
  return sends ? { action_class: 'send', disposition: SEND_DISPOSITION[sends] } : { action_class: 'guidance', disposition: 'allow' };
}

const HELD = '; gbrain also stops the send itself if you turned policy enforcement on';

export function describeTreatment(t: Pick<ScopedTreatment, 'disposition' | 'action_class'>): string {
  if (t.action_class === 'guidance') return 'shown to your agents when it applies; it never blocks a send';
  return t.disposition === 'draft_only' ? `draft only: agents are told to prepare a draft and not send it${HELD}`
    : t.disposition === 'ask' ? `ask first: agents are told to ask you before they send${HELD}`
      : t.disposition === 'deny' ? `do not send: agents are told not to make a matching send${HELD}` : 'agents may make a matching send';
}

/** The treatment a stored rule page carries, or null when it carries none or a malformed one. */
export function parseTreatment(value: unknown): ScopedTreatment | null {
  if (!value || typeof value !== 'object') return null;
  const o = value as Record<string, unknown>;
  if (!SCOPED_DISPOSITIONS.includes(o.disposition as ScopedDisposition) || !SCOPED_ACTIONS.includes(o.action_class as ScopedAction)) return null;
  if (typeof o.provenance !== 'string' || !o.provenance.trim()) return null;
  if (o.replaces !== undefined && !(Number.isSafeInteger(o.replaces) && (o.replaces as number) > 0)) return null;
  return { disposition: o.disposition as ScopedDisposition, action_class: o.action_class as ScopedAction, provenance: o.provenance.trim(), ...(o.replaces !== undefined ? { replaces: o.replaces as number } : {}) };
}
