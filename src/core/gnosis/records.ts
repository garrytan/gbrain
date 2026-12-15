import Ajv2020 from 'ajv/dist/2020.js';
import schema from '../../../docs/contracts/gnosis/v1/schema.json';
import { digest, jsonBytes, sha256 } from '../persistence/digest.ts';

export const pins = {
  schema: 'b1ed7400bbd811ed612952779d4addccc5727f5821dae1bac614ecc926deba82',
  vectors: '98b8ef5506eedf1943db3156ae4132096cea283dfadf6cf05d99acd9be2ebb17',
};
const validator = new Ajv2020({ strict: true });
validator.addSchema(schema, 'gnosis');
export const maxBytes = 256 * 1024;
export const profile = 'local-v1';
export class Hold extends Error {}

export function shape(definition: string, value: unknown) {
  const valid = validator.getSchema(`gnosis#/$defs/${definition}`);
  if (!valid?.(value)) throw Error('invalid_record');
}

export async function bundleIdentity() {
  const vectors = (await import('../../../docs/contracts/gnosis/v1/vectors.json')).default;
  return { schema: digest(schema), vectors: digest(vectors), profile };
}

export async function verifyBundle() {
  const observed = await bundleIdentity();
  if (observed.schema !== pins.schema || observed.vectors !== pins.vectors) throw Error('schema_mismatch');
}

type UnknownFacet = { status: 'unknown' | 'unavailable' | 'absent'; value: null };
type KnownFacet = {
  status: 'verified'; value: string; subject_ref: string; revision_sha256: string;
  start_byte: number; end_byte: number; at: string; authority: string; authority_ref: string;
};
export type Facet = UnknownFacet | KnownFacet;
type Attribution = Record<'speaker' | 'author' | 'role_at_event' | 'channel' | 'book' | 'source_type', Facet>;
export interface Attestation {
  revision: string;
  metadata: Omit<Attribution, 'speaker' | 'role_at_event'>;
  turns: Array<{ speaker: KnownFacet; role: Facet; from?: string; until?: string }>;
}

export interface Quote {
  start_byte: number; end_byte: number; quote: string; relation: 'primary' | 'support' | 'contradict';
}
export interface Proposal {
  key: string; title: string; claim: string; idea_type: string; evidence: Quote[];
}
export type Route = { provider: string; model: string; version: string };
export type Stage = 'extract' | 'rewrite' | 'rate';
export type Receipt = { status: 'skipped' } | {
  status: 'completed'; requested: Route; actual: Route; schema_version: string; profile_version: string;
  recipe_version: string; prompt_version: string; rubric_version: string; at: string; input_sha256: string; output_sha256: string;
};
export type Score = { status: 'skipped'; total: null; components: null; reasons: null } |
  { status: 'completed'; total: number; components: Record<string, number>; reasons: Record<string, string> };

export interface RecordOrigin {
  origin_ref: string; source_policy_ref: string; attestation: Attestation;
}
type Edge = Quote & { origin_ref: string; revision_sha256: string; quote_sha256: string; speaker: Pick<Facet, 'status' | 'value'> };
export interface Idea extends Omit<Proposal, 'key' | 'evidence'> {
  schema_version: string; profile_version: string; idea_id: string; generation_id: string;
  source_policy_ref: string; idea_policy_ref: string; sensitivity: 'private'; visibility: 'private';
  evidence: Edge[]; evidence_status: 'contested' | 'supported' | 'primary_only'; attribution: Attribution;
  provenance: { origin_ref: string; revision_sha256: string }; score: Score; stages: Record<Stage, Receipt>;
}

function span(bytes: Buffer, start: number, end: number) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > bytes.length ||
      (bytes[start] & 0xc0) === 0x80 || (bytes[end] & 0xc0) === 0x80) throw Error('invalid_span');
  return bytes.subarray(start, end);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function verifyAttestation(attested: Attestation, body: string) {
  if (!isRecord(attested) || typeof attested.revision !== 'string' ||
      !isRecord(attested.metadata) || !Array.isArray(attested.turns)) throw Error('invalid_record');
  if (Object.keys(attested).some(k => k !== 'revision' && k !== 'metadata' && k !== 'turns')) throw Error('invalid_record');
  if (Object.hasOwn(attested.metadata, 'speaker') || Object.hasOwn(attested.metadata, 'role_at_event')) {
    throw Error('invalid_record');
  }
  const bytes = Buffer.from(body);
  if (sha256(bytes) !== attested.revision || jsonBytes(attested) > maxBytes) throw Error('stale_attestation');
  const unknown = { status: 'unknown', value: null };
  shape('attribution', { ...attested.metadata, speaker: unknown, role_at_event: unknown });
  for (const facet of Object.values(attested.metadata)) {
    if (!isRecord(facet)) throw Error('invalid_record');
    if (facet.status !== 'verified') continue;
    if (facet.revision_sha256 !== attested.revision || facet.subject_ref !== facet.value ||
        !['reviewer', 'trusted_citation'].includes(facet.authority)) throw Error('invalid_citation');
    span(bytes, facet.start_byte, facet.end_byte);
  }
  let last = 0;
  for (const entry of attested.turns) {
    if (!isRecord(entry) || !isRecord(entry.speaker) || !isRecord(entry.role)) throw Error('invalid_record');
    if (Object.keys(entry).some(k => !['speaker', 'role', 'from', 'until'].includes(k))) throw Error('invalid_record');
    const { speaker, role, from, until } = entry;
    if ((from !== undefined && typeof from !== 'string') || (until !== undefined && typeof until !== 'string')) {
      throw Error('invalid_role');
    }
    shape('attribution', { ...attested.metadata, speaker, role_at_event: role });
    if (speaker.status !== 'verified' || speaker.revision_sha256 !== attested.revision ||
        speaker.subject_ref !== speaker.value || speaker.start_byte < last ||
        !['reviewer', 'trusted_turn'].includes(speaker.authority)) throw Error('invalid_speaker');
    const turn = span(bytes, speaker.start_byte, speaker.end_byte);
    if (turn.includes(10) || (speaker.start_byte && bytes[speaker.start_byte - 1] !== 10) ||
        (speaker.end_byte < bytes.length && bytes[speaker.end_byte] !== 10)) throw Error('ambiguous_turn');
    last = speaker.end_byte;
    if (role.status !== 'verified') continue;
    const event = Date.parse(speaker.at);
    if (role.subject_ref !== speaker.value || role.at !== speaker.at || role.revision_sha256 !== attested.revision ||
        role.start_byte !== speaker.start_byte || role.end_byte !== speaker.end_byte || role.authority !== 'reviewer' ||
        !from || !until || !(Date.parse(from) <= event && event < Date.parse(until))) throw Error('invalid_role');
  }
}

export function ground(origin: RecordOrigin, body: string, quotes: Quote[]) {
  const attested = origin.attestation;
  const bytes = Buffer.from(body);
  const revision = sha256(bytes);
  if (attested?.revision !== revision) throw Error('stale_attestation');
  const unknown: UnknownFacet = { status: 'unknown', value: null };
  const attribution: Attribution = { ...attested.metadata, speaker: unknown, role_at_event: unknown };
  const check = (facet: Facet) => {
    if (facet.status !== 'verified') return;
    if (facet.revision_sha256 !== revision) throw Error('stale_attestation');
    span(bytes, facet.start_byte, facet.end_byte);
  };
  Object.values(attested.metadata).forEach(check);
  const seen = new Set<string>();
  const evidence = quotes.map(({ relation, start_byte, end_byte, quote }) => {
    const key = `${start_byte}:${end_byte}`;
    if (seen.has(key) || !span(bytes, start_byte, end_byte).equals(Buffer.from(quote))) throw Error('invalid_span');
    seen.add(key);
    const matches = attested.turns.filter(({ speaker }) => speaker.start_byte < end_byte && speaker.end_byte > start_byte);
    const turn = matches[0];
    if (attested.turns.length) {
      if (matches.length !== 1 || turn.speaker.start_byte > start_byte || turn.speaker.end_byte < end_byte ||
          turn.speaker.subject_ref !== turn.speaker.value) throw Error('ambiguous_turn');
      check(turn.speaker);
      check(turn.role);
      if (turn.role.status === 'verified' && (turn.role.subject_ref !== turn.speaker.value ||
          turn.role.at !== turn.speaker.at || !turn.from || !turn.until ||
          !(Date.parse(turn.from) <= Date.parse(turn.speaker.at) && Date.parse(turn.speaker.at) < Date.parse(turn.until)))) throw Error('invalid_role');
    }
    const speaker = turn?.speaker ?? unknown;
    if (relation === 'primary') {
      attribution.speaker = speaker;
      attribution.role_at_event = turn?.role ?? unknown;
    }
    return { relation, start_byte, end_byte, quote, quote_sha256: sha256(quote), revision_sha256: revision,
      origin_ref: origin.origin_ref, speaker: { status: speaker.status, value: speaker.value } };
  });
  const evidence_status: Idea['evidence_status'] = evidence.some(edge => edge.relation === 'contradict') ? 'contested'
    : evidence.some(edge => edge.relation === 'support') ? 'supported' : 'primary_only';
  return { attribution, evidence, evidence_status };
}

export function validateIdea(idea: Idea, origin: RecordOrigin, body: string) {
  shape('verifiedIdea', idea);
  if (idea.profile_version !== profile || idea.source_policy_ref !== origin.source_policy_ref ||
      idea.provenance.origin_ref !== origin.origin_ref || idea.provenance.revision_sha256 !== sha256(body)) throw Error('origin_mismatch');
  const { attribution, evidence, evidence_status, score } = idea;
  if (digest(ground(origin, body, evidence)) !== digest({ attribution, evidence, evidence_status })) throw Error('invalid_grounding');
  if (idea.stages.rate.status !== score.status || (score.status === 'completed' &&
      score.total !== Object.values(score.components).reduce((n, component) => n + component, 0))) throw Error('invalid_score');
  for (const stage of Object.values(idea.stages)) {
    if (stage.status === 'completed' && (stage.profile_version !== profile || stage.actual.provider !== 'fixture' ||
        stage.requested.provider !== 'fixture')) throw Error('unsupported_receipt');
  }
}

export function boundedSet(previous: Idea[], edits: Idea[], restore = false) {
  const ids = new Set(edits.map(idea => idea.idea_id));
  if (!edits.length || ids.size !== edits.length) throw new Hold('invalid_assignment');
  const next = [...edits, ...(restore ? [] : previous.filter(idea => !ids.has(idea.idea_id)))];
  if (next.length > 16 || jsonBytes(next) > maxBytes || jsonBytes({ previous, next }) > 2 * maxBytes) throw new Hold('generation_overflow');
  return next;
}
