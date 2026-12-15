import type { BrainEngine } from '../../src/core/engine.ts';
import { sha256 } from '../../src/core/persistence/digest.ts';
import { ground, type Attestation, type Idea, type RecordOrigin } from '../../src/core/gnosis/records.ts';
import vectors from '../../docs/contracts/gnosis/v1/vectors.json';
import { provision } from '../../src/core/gnosis/provision.ts';
import { annotate } from '../../src/core/gnosis/review.ts';
import type { Recipe } from '../../src/core/gnosis/editor.ts';
import assert from 'node:assert/strict';

export async function changeMode(engine: BrainEngine, source: string, change: Parameters<typeof provision>[2]) {
  const preview = await provision(engine, source, change);
  assert.equal(preview.effects, 'none');
  assert.equal((await provision(engine, source, change, preview.expect)).effects, change.action);
}

export async function label(engine: BrainEngine, source: string, slug: string) {
  const page = await engine.getPage(slug, { sourceId: source });
  assert(page);
  const annotation = attest(page.compiled_truth);
  const scope = { source, slug };
  const preview = await annotate(engine, scope, annotation);
  assert((await annotate(engine, scope, annotation, { expect: preview.expect, requestId: crypto.randomUUID() })).applied);
}

export const processing = (slug: string, recipe: Recipe, budget = 100) => ({
  action: 'grant' as const, purpose: 'private_ideas' as const, origin: 'primary' as const, classification: 'private' as const,
  slug, budget, recipe, expires: new Date(Date.now() + 86_400_000).toISOString(),
});

export const bins = `☂\nB: Use two bins so wet parts dry separately.\nB: The second bin helped on Monday.\nB: On Friday both bins flooded.\n` +
  'A: The crew recorded the condition of the bins at the end of the shift.\n'.repeat(7);

export function attest(body: string): Attestation {
  const revision = sha256(body);
  const { author, source_type, channel } = vectors.sources.meeting.attribution;
  const bytes = Buffer.from(body);
  const turns: Attestation['turns'] = [];
  let offset = 0;
  for (const line of body.split('\n')) {
    const size = Buffer.byteLength(line);
    if (/^(Guest|Host|B|A): /.test(line)) {
      const speaker = line.startsWith('Guest:') ? 'guest' : line.startsWith('Host:') ? 'host' : line[0];
      const at = '2025-01-02T12:00:00Z';
      const mark = { status: 'verified' as const, revision_sha256: revision, authority_ref: 'turns-1', at,
        subject_ref: speaker, start_byte: offset, end_byte: offset + size };
      turns.push({ speaker: { ...mark, value: speaker, authority: 'trusted_turn' }, from: '2025-01-01T00:00:00Z', until: '2025-02-01T00:00:00Z',
        role: { ...mark, value: speaker === 'guest' ? 'guide' : speaker === 'B' ? 'maintainer' : 'presenter', authority: 'reviewer' } });
    }
    offset += size + 1;
  }
  const citation = (facet: typeof author) => ({ ...facet, status: 'verified' as const, revision_sha256: revision });
  if (body.startsWith('☂')) {
    const met = (value: string) => ({ ...citation(author), authority: 'reviewer', subject_ref: value, value,
      start_byte: 0, end_byte: Buffer.byteLength('☂') });
    return { revision, turns, metadata: { author: met('A'), channel: met('C'), book: met('D'), source_type: met('meeting') } };
  }
  return { revision, turns, metadata: {
    author: citation(author), source_type: citation(source_type), channel: citation(channel),
    book: { status: 'unknown', value: null },
  } };
}

export async function fixtureOrigin(engine: BrainEngine, pageId: number, body: string) {
  const [origin] = await engine.executeRaw<RecordOrigin & { idea_id: string }>(
    `UPDATE gnosis_generation_heads SET attestation=$1::text::jsonb WHERE page_id=$2
     RETURNING origin_ref,source_policy_ref,idea_id,attestation`, [JSON.stringify(attest(body)), pageId]);
  return origin;
}

export async function fixtureIdea(engine: BrainEngine, pageId: number, origin: RecordOrigin, body: string, id = crypto.randomUUID() as string) {
  const [policy] = await engine.executeRaw<{ policy_ref: string }>(
    `INSERT INTO gnosis_idea_policies(page_id,idea_id,permitted) VALUES($1,$2,true) RETURNING policy_ref`, [pageId, id]);
  const base = vectors.samples.verified.value;
  const quotes = base.evidence.map(edge => {
    const start_byte = Buffer.from(body).indexOf(edge.quote);
    return { ...edge, relation: edge.relation as Idea['evidence'][number]['relation'],
      start_byte, end_byte: start_byte + Buffer.byteLength(edge.quote) };
  });
  return {
    ...base, ...ground(origin, body, quotes), idea_id: id, generation_id: crypto.randomUUID(),
    source_policy_ref: origin.source_policy_ref, idea_policy_ref: policy.policy_ref,
    provenance: { ...base.provenance, revision_sha256: sha256(body), origin_ref: origin.origin_ref },
  } as Idea;
}
