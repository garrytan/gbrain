import type { RelayAnyIntentName, RelayIntentName } from './types.ts';

export const CRISIS_ALERT_INTENT = 'bobochang.crisis.alert.v1';

/** Intents routed deterministically into parent triage cards (`awaiting_parent`). */
export const PARENT_TRIAGED_INTENTS: ReadonlySet<RelayIntentName> = new Set<RelayIntentName>([
  'bobochang.youtube.channel_request.v1',
  'bobochang.chore.checkin.v1',
  'bobochang.reward.redeem.v1',
  'bobochang.watch_digest.submit.v1',
  'bobochang.crisis.alert.v1',
  'bobochang.ask_dad.note.v1',
  'bobochang.youtube.steering_action.v1',
]);

/** Intents whose handling hands a card to the parent's program. */
export const PARENT_CARD_INTENTS: ReadonlySet<RelayAnyIntentName> = new Set<RelayAnyIntentName>([
  ...PARENT_TRIAGED_INTENTS,
  'bobochang.youtube.video_permission.v1',
  'bobochang.activity.detailed_digest.v1',
]);
