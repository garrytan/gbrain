import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { parseSpeakerTurns, speakerAt } from '../src/core/cycle/synthesize-verify.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { samples, sources } from '../docs/contracts/gnosis/v1/vectors.json';

const passage = sources.meeting.body;
const edges = samples.verified.value.evidence;
const quotes = edges.map(edge => edge.quote);
const decoy = [
  'Host: Check the west gate before dusk.',
  'Host: Close the shutters if the wind turns.',
  'Clerk: Host asked whether amber lanterns hid the turning in rain.',
  'Clerk: In rain, amber lanterns stayed unlit on the shelf.',
].join('\n');

function speaker(text: string, quote: string) {
  const index = text.indexOf(quote);
  return index < 0 ? null : speakerAt(parseSpeakerTurns(text), index);
}

let db: PGLiteEngine;

beforeAll(async () => {
  db = new PGLiteEngine();
  await db.connect({});
  await db.initSchema();
  async function seed(slug: string, type: 'meeting' | 'atom', text: string, frontmatter = {}) {
    await db.putPage(slug, { type, title: 'Trail signals', compiled_truth: text, frontmatter });
    await installFixtureChunks(db, slug, [{ chunk_source: 'compiled_truth', chunk_text: text, chunk_index: 0 }]);
  }

  await seed('talks/trail', 'meeting', passage);
  const offset = passage.indexOf(quotes[0]);
  await seed('atoms/lanterns', 'atom', quotes[0], {
    atom_type: 'strategy', source_slug: 'talks/trail', source_quote_offset: [offset, offset + quotes[0].length],
  });
  await seed('talks/decoy', 'meeting', decoy);
}, 60_000);

afterAll(async () => {
  await db.disconnect();
});

test('direct passage search vs a manually seeded primary-only atom, with a speaker decoy', async () => {
  for (let run = 0; run < 2; run++) {
    const hits = await db.searchKeyword('amber lanterns', { sourceId: 'default' });
    expect(hits.map(hit => hit.slug).sort()).toEqual(['atoms/lanterns', 'talks/decoy', 'talks/trail']);
    const bySlug = new Map(hits.map(hit => [hit.slug, hit.chunk_text]));
    const full = bySlug.get('talks/trail')!;
    const primary = bySlug.get('atoms/lanterns')!;
    expect(full).toBe(passage);
    expect(primary).toBe(quotes[0]);
    expect(quotes.map(quote => speaker(full, quote))).toEqual(['Guest', 'Guest', 'Host']);
    expect(quotes.map(quote => speaker(primary, quote))).toEqual([null, null, null]);

    const bytes = Buffer.from(full);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(sources.meeting.revision_sha256);
    for (const { quote, start_byte, end_byte } of edges) {
      expect(bytes.indexOf(quote)).toBe(start_byte);
      expect(bytes.lastIndexOf(quote)).toBe(start_byte);
      expect(bytes.subarray(start_byte, end_byte).toString()).toBe(quote);
      expect(full.indexOf(quote)).not.toBe(start_byte);
    }
    const phrase = 'amber lanterns hid the turning';
    const ambiguous = await db.searchKeyword(`Host "${phrase}"`, { sourceId: 'default', types: ['meeting'] });
    expect(ambiguous.map(hit => hit.slug).sort()).toEqual(['talks/decoy', 'talks/trail']);
    expect(ambiguous.filter(hit => speaker(hit.chunk_text, phrase) === 'Host').map(hit => hit.slug))
      .toEqual(['talks/trail']);
    expect(speaker(bySlug.get('talks/decoy')!, phrase)).toBe('Clerk');
  }
}, 30_000);
