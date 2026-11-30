/** The job-proposal signals, in their fixed tie-break order (no imports, so operation definitions can read it). */
export const PROPOSE_SIGNALS = ['waiting_on_you', 'owe_reply', 'meeting_prep', 'repeat_question', 'bulk_senders'] as const;
export type ProposeSignal = typeof PROPOSE_SIGNALS[number];
