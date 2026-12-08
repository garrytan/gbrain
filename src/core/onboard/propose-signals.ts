/** The job-proposal signals, in their fixed tie-break order (no imports, so operation definitions can read it). */
export const PROPOSE_SIGNALS = ['waiting_on_you', 'owe_reply', 'meeting_prep', 'repeat_question', 'bulk_senders', 'repeat_task', 'repasted_context'] as const;
export type ProposeSignal = typeof PROPOSE_SIGNALS[number];
