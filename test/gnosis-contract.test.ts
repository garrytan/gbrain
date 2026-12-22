import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import Ajv2020 from 'ajv/dist/2020.js';
import schema from '../docs/contracts/gnosis/v1/schema.json';
import vectors from '../docs/contracts/gnosis/v1/vectors.json';
import { ATOM_TYPES } from '../src/core/cycle/extract-atoms-schema.ts';

const sha256 = (data: string) => createHash('sha256').update(data).digest('hex');

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
}

const digest = (value: unknown) => sha256(canonical(value));
const ajv = new Ajv2020({ strict: true });
ajv.addSchema(schema, 'gnosis');

type Fixture = Record<string, any>;
const samples: Record<string, Fixture> = vectors.samples;
const requests: Record<string, Fixture> = vectors.requests;
const sources: Record<string, Fixture> = vectors.sources;

function exact(text: string, edge: Fixture) {
  const bytes = Buffer.from(text);
  return edge.start_byte < edge.end_byte && edge.end_byte <= bytes.length &&
    bytes.subarray(edge.start_byte, edge.end_byte).equals(Buffer.from(edge.quote));
}

function mapEdge(source: Fixture, text: string, edge: Fixture) {
  if (!exact(text, edge) || source.revision_sha256 !== sha256(source.body)) return null;
  const matches = source.map.filter((part: Fixture) =>
    part.start_byte <= edge.start_byte && edge.end_byte <= part.end_byte);
  if (matches.length !== 1) return null;
  const delta = matches[0].body_start_byte - matches[0].start_byte;
  const span = { ...edge, start_byte: edge.start_byte + delta, end_byte: edge.end_byte + delta };
  if (!exact(source.body, span)) return null;
  return span;
}

function validResponse(value: Fixture, context: Fixture) {
  const { payload, ...echo } = value;
  const { payload: input, ...expected } = requests[context.request];
  if (!same(echo, expected) || Buffer.byteLength(canonical(value)) > 262144) return false;
  if (value.stage !== 'extract' && input.prior.key !== payload.key) return false;
  if (value.stage === 'rate') return true;
  const candidates: Fixture[] = value.stage === 'extract' ? payload.proposals : [payload];
  if (new Set(candidates.map(item => item.key)).size !== candidates.length) return false;
  return candidates.every(item => {
    const spans = new Set(item.evidence.map((edge: Fixture) => `${edge.start_byte}:${edge.end_byte}`));
    return spans.size === item.evidence.length &&
      item.evidence.every((edge: Fixture) => mapEdge(sources[context.source], input.text, edge));
  });
}

function receipt(sample: Fixture) {
  const request = requests[sample.context.request];
  const stage = request.stage as keyof typeof vectors.worker.actual;
  return {
    status: 'completed', requested: vectors.worker.requested, actual: vectors.worker.actual[stage],
    schema_version: request.schema_version, profile_version: request.profile_version,
    recipe_version: request.payload.recipe, prompt_version: '1', rubric_version: '1',
    at: vectors.worker.at, input_sha256: request.input_sha256, output_sha256: digest(sample.value),
  };
}

function validRecord(idea: Fixture, context: Fixture) {
  const source = sources[context.source];
  const proposal = samples[context.proposal];
  const original = proposal.value.payload.proposals.find((item: Fixture) => item.key === context.key);
  const rewrite = samples[context.rewrite];
  const rating = samples[context.rating];
  if (!original || !same(idea.attribution, source.attribution) ||
      idea.source_policy_ref !== vectors.worker.source_policy_ref ||
      idea.idea_policy_ref !== vectors.worker.idea_policy_ref ||
      idea.provenance.origin_ref !== source.origin_ref || idea.provenance.revision_sha256 !== source.revision_sha256 ||
      idea.profile_version !== proposal.value.profile_version) return false;
  const skipped = { status: 'skipped' };
  if (!same(idea.stages, {
    extract: receipt(proposal), rewrite: rewrite ? receipt(rewrite) : skipped, rate: rating ? receipt(rating) : skipped,
  })) return false;
  if (rewrite && !same(requests[rewrite.context.request].payload.prior, original)) return false;
  const final = rewrite ? { ...original, ...rewrite.value.payload } : original;
  if (idea.claim !== final.claim || idea.title !== final.title || idea.idea_type !== final.idea_type) return false;
  const text = requests[(rewrite ?? proposal).context.request].payload.text;
  const edges = final.evidence.map((edge: Fixture) => {
    const span = mapEdge(source, text, edge);
    if (!span) return null;
    const turn = source.turns.find((turn: Fixture) =>
      turn.start_byte <= span.start_byte && span.end_byte <= turn.end_byte);
    return {
      ...span, origin_ref: source.origin_ref, revision_sha256: source.revision_sha256, quote_sha256: sha256(edge.quote),
      speaker: turn ? { status: 'verified', value: turn.value } : { status: 'unknown', value: null },
    };
  });
  if (!same(edges, idea.evidence)) return false;
  const relations = new Set(edges.map((edge: Fixture) => edge.relation));
  const status = relations.has('contradict') ? 'contested' : relations.has('support') ? 'supported' : 'primary_only';
  if (idea.evidence_status !== status) return false;
  if (!rating) return idea.score.status === 'skipped';
  if (!same(requests[rating.context.request].payload.prior, final)) return false;
  const { components, reasons } = rating.value.payload;
  const total = Object.values<number>(components).reduce((a, b) => a + b, 0);
  return same(idea.score, { status: 'completed', components, reasons, total });
}

function validReader(value: Fixture, context: Fixture) {
  const { accepted, current, source_read, idea_read } = context.rights;
  if (!accepted || !current || !source_read || !idea_read) return false;
  const { source_policy_ref, idea_policy_ref, sensitivity, visibility, provenance, stages, attribution, ...publicFields } =
    samples[context.record].value;
  const project = (fields: Record<string, Fixture>, key: string) =>
    Object.fromEntries(Object.entries(fields).map(([name, entry]) => [
      name, Object.hasOwn(entry, key) ? { status: entry.status, [key]: entry[key] } : { status: entry.status },
    ]));
  return same(value, { ...publicFields, stages: project(stages, 'actual'), attribution: project(attribution, 'value') });
}

function conforms(definition: string, value: Fixture, context: Fixture): boolean {
  switch (definition) {
    case 'request': {
      const { input_sha256, ...input } = value;
      return input_sha256 === digest(input);
    }
    case 'response': return validResponse(value, context);
    case 'verifiedIdea': return validRecord(value, context);
    case 'readerIdea': return validReader(value, context);
    case 'book':
    case 'social': {
      const source = sources[context.source];
      return value.primary.revision_sha256 === sha256(source.body) && exact(source.body, value.primary) &&
        (definition !== 'book' || value.page_range.first <= value.page_range.last);
    }
    case 'legacy':
    case 'receipt': return true;
    default: throw new Error(`No fixture check for ${definition}`);
  }
}

function materialize(row: typeof vectors.cases[number]) {
  const sample = samples[row.sample];
  let value = structuredClone(sample.value);
  const patch: { op: string; path: string; value?: unknown }[] = row.patch ?? [];
  for (const op of patch) {
    if (op.op !== 'add' && op.op !== 'remove') throw new Error(`Unsupported operation: ${op.op}`);
    if (op.path === '') {
      value = op.value;
      continue;
    }
    const parts = op.path.slice(1).split('/');
    const key = parts.pop()!;
    const parent = parts.reduce((object, key) => object[key], value);
    if (op.op === 'remove') {
      expect(Object.hasOwn(parent, key)).toBe(true);
      if (Array.isArray(parent)) parent.splice(Number(key), 1);
      else delete parent[key];
    } else if (Array.isArray(parent)) {
      parent.splice(key === '-' ? parent.length : Number(key), 0, op.value);
    } else parent[key] = op.value;
  }
  return { definition: sample.definition, value, context: { ...sample.context, ...row.context } };
}

describe('gnosis contract v1', () => {
  test('the pair is pinned together and uses the native idea types', () => {
    expect(vectors.schema_sha256).toBe('b1ed7400bbd811ed612952779d4addccc5727f5821dae1bac614ecc926deba82');
    expect(digest(schema)).toBe(vectors.schema_sha256);
    expect(digest(vectors)).toBe('98b8ef5506eedf1943db3156ae4132096cea283dfadf6cf05d99acd9be2ebb17');
    expect(schema.$defs.ideaType.enum).toEqual([...ATOM_TYPES]);
    expect(new Set(vectors.cases.map(row => row.name)).size).toBe(vectors.cases.length);
    for (const { input_sha256, ...request } of Object.values(requests)) {
      expect(digest(request)).toBe(input_sha256);
    }
    for (const source of Object.values(sources)) {
      expect(sha256(source.body)).toBe(source.revision_sha256);
    }
  });

  for (const row of vectors.cases) {
    test(row.name, () => {
      const { definition, context, value } = materialize(row);
      const validate = ajv.getSchema(`gnosis#/$defs/${definition}`);
      if (!validate) throw new Error(`Missing definition: ${definition}`);
      const valid = validate(value) && conforms(definition, value, context);
      expect(valid).toBe(row.valid);
      if (valid) expect(JSON.parse(canonical(value))).toEqual(value);
    });
  }
});
