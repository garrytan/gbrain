/**
 * The newest model per seat for every eval, judge and panel. Evals read this
 * list, never `TIER_DEFAULTS`: that table is what an ordinary install runs,
 * and an eval moving to a new model must not move a user's default.
 *
 * `frontier-models.json` is this repository's copy of the list in
 * garrytan/gstack (`lib/eval-frontier.json`), which is checked against the
 * providers every day; `.github/workflows/eval-frontier-sync.yml` opens a pull
 * request when the two differ. A new id also needs its recipe and price rows.
 *
 * A changed judge starts a new series: rerun the baseline with the new judge
 * before comparing scores.
 */
import { splitProviderModelId } from '../model-id.ts';
import frontier from './frontier-models.json' with { type: 'json' };

export type FrontierSeat = keyof typeof frontier.models;

/** The `provider:model` id in a seat. */
export function frontierModel(seat: FrontierSeat): string {
  return `${seat.slice(0, seat.indexOf('/'))}:${frontier.models[seat]}`;
}

/** The judge for answers `answerModel` wrote: the OpenAI seat, or Opus when the answers are OpenAI's, so no model grades its own family. */
export function frontierJudgeFor(answerModel: string): string {
  const { provider, model } = splitProviderModelId(answerModel);
  return provider === 'openai' || /^(?:openai\/|gpt-|o\d)/i.test(model) ? frontierModel('anthropic/opus') : frontierModel('openai/frontier');
}
