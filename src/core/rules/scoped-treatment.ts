/** How a scoped owner correction is treated, read from the owner's own words. Pure: no engine, no imports. */
export const SCOPED_DISPOSITIONS = ['allow', 'draft_only', 'ask', 'deny'] as const;
export type ScopedDisposition = typeof SCOPED_DISPOSITIONS[number];
/** `send` corrections can hold a send; `guidance` ones are only shown and never block one. */
export const SCOPED_ACTIONS = ['send', 'guidance'] as const;
export type ScopedAction = typeof SCOPED_ACTIONS[number];

export interface ScopedTreatment {
  disposition: ScopedDisposition;
  action_class: ScopedAction;
  provenance: string;
  keep_existing?: true;
}

const NEGATED = /\b(?:never|don'?t|do not|no longer|stop|not|without|avoid|hold off)\b/i;
const SEND = /\b(?:auto-?send|send|sends|sending|sent|publish|publishes|publishing|forward|forwards|forwarding)\b/i;
const DRAFT = /\b(?:drafts?[ -]only|only (?:an? )?drafts?|just (?:an? )?drafts?|as (?:an? )?drafts?|drafts? (?:it|them|first|for me)|(?:prepare|make|write|create|leave|keep)\b[^.;]{0,40}\bdrafts?)\b/i;
const AUTOMATIC = /\b(?:auto-?send|automatically|automatic)\b/i;
const ASK = /\b(?:ask me|ask first|check with me|(?:until|unless|before) i (?:approve|confirm|say|ok|okay|review)|my (?:approval|ok|okay|go-ahead|sign-off))\b/i;

/** How the owner's own words are treated. The owner sees this reading and confirms it before anything is saved. */
export function readTreatment(text: string): Pick<ScopedTreatment, 'disposition' | 'action_class'> {
  const words = text.replace(/[\u2018\u2019]/g, "'");
  const negated = NEGATED.test(words);
  if (SEND.test(words) || DRAFT.test(words)) {
    if (DRAFT.test(words) || (negated && AUTOMATIC.test(words))) return { action_class: 'send', disposition: 'draft_only' };
    if (ASK.test(words)) return { action_class: 'send', disposition: 'ask' };
    return { action_class: 'send', disposition: negated ? 'deny' : 'allow' };
  }
  return { action_class: 'guidance', disposition: negated ? 'deny' : 'allow' };
}

export function describeTreatment(t: Pick<ScopedTreatment, 'disposition' | 'action_class'>): string {
  if (t.action_class === 'guidance') return 'guidance your agents are shown when it applies; it never blocks a send';
  return t.disposition === 'draft_only' ? 'draft only: agents prepare a draft and do not send it'
    : t.disposition === 'ask' ? 'ask first: agents ask you before they send'
      : t.disposition === 'deny' ? 'do not send: agents do not make a matching send' : 'agents may make a matching send';
}

/** The treatment a stored rule page carries, or null when it carries none or a malformed one. */
export function parseTreatment(value: unknown): ScopedTreatment | null {
  if (!value || typeof value !== 'object') return null;
  const o = value as Record<string, unknown>;
  if (!SCOPED_DISPOSITIONS.includes(o.disposition as ScopedDisposition) || !SCOPED_ACTIONS.includes(o.action_class as ScopedAction)) return null;
  if (typeof o.provenance !== 'string' || !o.provenance.trim()) return null;
  return { disposition: o.disposition as ScopedDisposition, action_class: o.action_class as ScopedAction, provenance: o.provenance.trim(), ...(o.keep_existing === true ? { keep_existing: true as const } : {}) };
}
