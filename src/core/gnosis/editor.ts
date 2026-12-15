import { visit } from 'jsonc-parser';
import { digest } from '../persistence/digest.ts';
import { ground, maxBytes, profile, shape, type Idea, type Proposal, type Receipt, type RecordOrigin, type Route, type Score, type Stage } from './records.ts';

export const requested = { provider: 'fixture', model: 'local-editor', version: '1' };
export const routes: Record<Stage, Route> = {
  extract: { provider: 'fixture', model: 'extract', version: '1' },
  rewrite: { provider: 'fixture', model: 'rewrite', version: '1' },
  rate: { provider: 'fixture', model: 'rate', version: '1' },
};
export const rerate = { provider: 'fixture', model: 'fixture-v2', version: '2' };
export const routePin = digest({ requested, routes, rerate });
export interface Recipe { rewrite: boolean; rate: boolean }
export const recipePin = (recipe: Recipe) => digest({ profile, prompt: '1', rubric: '1', recipe });
export type Request = ReturnType<typeof request>;
export interface Reply { actual: Route; raw: string }
export class Hold extends Error {}

export function ratingInput(original: Idea): Proposal {
  const { title, claim, idea_type } = original;
  const evidence = original.evidence.map(({ quote, start_byte, end_byte, relation }) => ({ quote, start_byte, end_byte, relation }));
  return { key: 'selected', title, claim, idea_type, evidence };
}

export function request(stage: Stage, inputRef: string, text: string, prior?: Proposal, recipe = 'fixture-v1') {
  const input = { stage, schema_version: '1', profile_version: profile, input_ref: inputRef,
    payload: { recipe, text, ...(prior ? { prior } : {}) } };
  const packet = { ...input, input_sha256: digest(input) };
  shape('request', packet);
  return packet;
}

export function parseReply(reply: Reply) {
  if (typeof reply.raw !== 'string' || Buffer.byteLength(reply.raw) > maxBytes) throw new Hold('oversize');
  const objects: Set<string>[] = [];
  const fail = (): never => { throw new Hold('invalid_json'); };
  function enter() { if (++depth > 16) fail(); }
  let depth = 0;
  visit(reply.raw, {
    onObjectBegin() { enter(); objects.push(new Set()); },
    onObjectProperty(name) {
      const names = objects.at(-1)!;
      if (!name.isWellFormed() || names.has(name)) fail();
      names.add(name);
    },
    onObjectEnd() { depth--; objects.pop(); },
    onArrayBegin: enter,
    onArrayEnd() { depth--; },
    onLiteralValue(value) {
      if ((typeof value === 'string' && !value.isWellFormed()) || (typeof value === 'number' && !Number.isSafeInteger(value))) fail();
    },
    onError: fail,
  }, { disallowComments: true });
  return JSON.parse(reply.raw) as Record<string, unknown>;
}

export interface Output {
  proposals?: Proposal[];
  rewritten?: Proposal;
  score?: Score;
}

export function checkOutput(input: Request, response: Record<string, unknown>, origin: RecordOrigin): Output {
  try {
    shape('response', response);
    const { payload, ...echo } = response;
    const { payload: sent, ...expected } = input;
    if (digest(echo) !== digest(expected)) throw new Hold('wrong_input');
    if (input.stage === 'extract') {
      const { proposals } = payload as { proposals: Proposal[] };
      if (new Set(proposals.map(p => p.key)).size !== proposals.length) throw new Hold('duplicate_candidate');
      for (const item of proposals) ground(origin, sent.text, item.evidence);
      return { proposals };
    }
    const prior = sent.prior!;
    if ((payload as { key: string }).key !== prior.key) throw new Hold('wrong_target');
    if (input.stage === 'rewrite') {
      const rewritten = { ...prior, ...payload as Omit<Proposal, 'idea_type'> };
      ground(origin, sent.text, rewritten.evidence);
      return { rewritten };
    }
    const { components, reasons } = payload as Extract<Score, { status: 'completed' }>;
    return { score: { status: 'completed', components, reasons, total: Object.values(components).reduce((a, b) => a + b, 0) } };
  } catch (e) {
    if (e instanceof Hold) throw e;
    throw new Hold('invalid_response');
  }
}

export function completed(input: Request, response: unknown, actual: Route, now: number): Receipt {
  const upgrade = input.stage === 'rate' && input.payload.recipe === 'fixture-v2';
  if (!actual || digest(actual) !== digest(upgrade ? rerate : routes[input.stage])) throw new Hold('unknown_route');
  return { status: 'completed', requested: upgrade ? rerate : requested, actual, profile_version: profile, schema_version: '1', recipe_version: input.payload.recipe,
    prompt_version: '1', rubric_version: '1', input_sha256: input.input_sha256, output_sha256: digest(response),
    at: new Date(now).toISOString().replace(/\.\d{3}Z$/, 'Z') };
}
