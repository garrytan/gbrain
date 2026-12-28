/**
 * A fact saved with `remember` can be about a page without being on it: it was saved first, or a connector writes the page.
 * A fact taken from a conversation is about the page it names.
 *
 * 1. Protects: such a fact keeps the readers it had when its page is deleted for good, by the owner or by the nightly cleanup.
 * 2. Fails when: a member's answers differ before and after, or the owner loses the fact.
 * 3. Real seams: remember, extract_facts (stubbed model), put_page, delete_page, the nightly cleanup and a member's recall and search, managed writing on and off.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { __setChatTransportForTests, configureGateway, resetGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import { keptBrain, type KeptBrain } from './helpers/kept-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

const PAGE = 'people/alice-example', FACT = 'Alice moves to the orchard office in spring';
const page = (label?: string) => ['---', 'title: Alice Example', 'type: person', ...(label ? [label] : []), '---', 'Alice is a neighbour.', ''].join('\n');
const LABELS = ['visibility: private', 'access: private', 'readable_by: [member:owner-example]'];
const remember = (at: KeptBrain, entity: string) => at.call('remember', { fact: FACT, entity, provenance: 'a call', visibility: 'world' });
const extract = async (at: KeptBrain) => {
  await at.engine.setConfig('facts.default_visibility', 'world');
  configureGateway({ env: { ANTHROPIC_API_KEY: 'test' } });
  __setChatTransportForTests(async (): Promise<ChatResult> => ({
    text: JSON.stringify({ facts: [{ fact: FACT, kind: 'fact', entity: PAGE, confidence: 0.9, notability: 'high' }] }),
    blocks: [], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'test:stub', providerId: 'test',
  }));
  try { await at.call('extract_facts', { turn_text: 'We talked about Alice and her move to the orchard office in spring.' }); } finally { __setChatTransportForTests(null); }
};
afterAll(() => { __setChatTransportForTests(null); resetGateway(); });
const ways = { purge: (at: KeptBrain) => at.call('delete_page', { slug: PAGE, purge: true }), cleanup: async (at: KeptBrain) => { await at.remove(PAGE); await at.night(); } };

/** The member's lookups that show the fact. */
const seen = async (at: KeptBrain, entity: string) => {
  const found: string[] = [];
  for (const [tool, params] of [['recall', { entity }], ['recall', { query: 'orchard office' }], ['recall', { entity, include_expired: true }], ['search', { query: 'orchard office spring' }]] as const) {
    if ((await at.member(tool, params)).includes(FACT)) found.push(`${tool} ${JSON.stringify(params)}`);
  }
  return found;
};
const facts = (at: KeptBrain) => at.engine.executeRaw<{ visibility: string; live: boolean }>('SELECT visibility, expired_at IS NULL AS live FROM facts WHERE fact = $1', [FACT]);

for (const backend of testBackends()) for (const managed of [true, false]) describe(`facts saved about a page (${backend}, managed writing ${managed ? 'on' : 'off'})`, () => {
  const it = (name: string, run: (at: KeptBrain) => Promise<void>) => test(name, () => keptBrain(backend, managed, run), 180_000);

  for (const [way, erase] of Object.entries(ways)) {
    for (const [name, label, entity] of [...LABELS.map(label => [label, label, PAGE]), ['a name with a sign', LABELS[0], 'Alice Example+']] as const) it(`same readers after a ${way} (${name})`, async at => {
      await remember(at, entity!);
      await at.put(PAGE, page(label));
      expect(await seen(at, entity!)).toEqual([]);
      await erase(at);
      expect(await at.engine.executeRaw('SELECT 1 FROM pages WHERE slug = $1', [PAGE])).toEqual([]);
      expect(await seen(at, entity!)).toEqual([]);
      const rows = await facts(at);
      expect(rows).toHaveLength(1);
      if (rows[0]!.live) expect(JSON.stringify(await at.call('recall', { entity }))).toContain(FACT);
      else expect({ managed, way }).toEqual({ managed: false, way: 'cleanup' });
    });

    for (const label of LABELS) it(`same readers after a ${way} for a fact from a conversation (${label})`, async at => {
      await at.put(PAGE, page(label));
      await extract(at);
      expect(await facts(at)).toHaveLength(1);
      expect(await seen(at, PAGE)).toEqual([]);
      await erase(at);
      expect(await at.engine.executeRaw('SELECT 1 FROM pages WHERE slug = $1', [PAGE])).toEqual([]);
      expect(await seen(at, PAGE)).toEqual([]);
    });

    it(`a fact about an open page stays as it was after a ${way}`, async at => {
      await remember(at, PAGE);
      await at.put(PAGE, page());
      expect(await seen(at, PAGE)).not.toEqual([]);
      await erase(at);
      expect((await facts(at)).map(row => row.visibility)).toEqual(['world']);
    });
  }
});
