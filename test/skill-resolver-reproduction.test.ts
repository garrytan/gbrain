/**
 * Ranker v2 calibration & determinism regression over the Step 1 gbrain fixture.
 *
 * 1. Protects: the v2 BM25F ranker (gbrain-skill-lex-v2, non-empty field
 *    averages, sub-linear long-field length dampening, triggers/routing/refs
 *    indexed in both D and T variants, and one-way conversational intent
 *    expansions) stays deterministic across builds and preserves high top-5
 *    recall against the Step 1 gbrain fixture (71 skills, 240 test turns).
 * 2. Fails when: a tokenizer, weight, tie-order or variant-selection change
 *    breaks determinism or causes a large recall drop on long multi-sentence
 *    turns.
 * 3. Fixture: test/fixtures/skill-resolver/step1-golden-gbrain.json.gz holds
 *    gbrain's own skills as the eval pinned them (this repository's text,
 *    MIT) and the Step 1 test-split turns (placeholders only), with the v1
 *    prototype's top-5 per turn, except four variant T turns (t161, t167, t180, t211)
 *    where that pick was wrong: they hold the top-5 of @gskills/core 1.3.2. No third-party skill text is vendored (F6).
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { buildSkillIndex, openCatalog, resolveSkills } from '../src/core/skills/resolver/index.ts';
import { CJK_SLUG_CHARS } from '../src/core/cjk.ts';
import { RANKER_VERSION } from '../src/core/skills/resolver/index-format.ts';
import { TOKENIZER_ID } from '../src/core/skills/resolver/tokenize.ts';

interface Golden {
  skills: { id: string; name: string; description: string; triggers: string[]; routing: string[]; body: string }[];
  turns: { id: string; text: string }[];
  golden: Record<'D' | 'T', Record<string, string[]>>;
}
const G = JSON.parse(gunzipSync(readFileSync(join(import.meta.dir, 'fixtures/skill-resolver/step1-golden-gbrain.json.gz'))).toString('utf8')) as Golden;

async function topFive(home: string, catalog: string, turns: { id: string; text: string }[]): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const t of turns) {
    const r = await resolveSkills({ message: t.text, top_k: 5, top_gate: 0 }, { home, catalogs: [catalog], sessionTokenBudget: 50_000 });
    out[t.id] = r.output.suggestions.map(s => s.id);
  }
  return out;
}

describe('the v2 product ranker stays deterministic and preserves Step 1 gbrain recall', () => {
  test('the fixture has no CJK text', () => {
    const cjk = new RegExp(`[${CJK_SLUG_CHARS}]`);
    expect(G.skills.length).toBe(71);
    expect(G.turns.length).toBe(240);
    expect(JSON.stringify(G.skills).match(cjk)).toBeNull();
    expect(G.turns.some(t => cjk.test(t.text))).toBe(false);
  });

  for (const variant of ['D', 'T'] as const) {
    test(`variant ${variant}: deterministic v2 build with >=90% Step 1 top-1-in-top-5 retention`, async () => {
      const home = mkdtempSync(join(tmpdir(), 'skres-repro-'));
      try {
        const skills = G.skills.map(s => ({ ...s, ...(variant === 'D' ? { triggers: [], routing: [] } : {}) }));
        // Variant T needs a quarter of the catalog to carry triggers; gbrain's own skills all do.
        const f = join(home, 'cat.json');
        writeFileSync(f, JSON.stringify(skills));
        const receipt = await buildSkillIndex({ catalog: 'golden', fromJson: f }, { home });
        expect(receipt.ranker.variant).toBe(variant);
        expect(receipt.ranker.version).toBe(RANKER_VERSION);
        expect(receipt.ranker.tokenizer).toBe(TOKENIZER_ID);
        const first = await topFive(home, 'golden', G.turns);
        const second = await topFive(home, 'golden', G.turns);
        expect(second).toEqual(first);
        let retained = 0;
        for (const t of G.turns) {
          const refTop1 = G.golden[variant][t.id]?.[0];
          if (refTop1 ? first[t.id]!.includes(refTop1) : first[t.id]!.length === 0) retained++;
        }
        expect(retained / G.turns.length).toBeGreaterThanOrEqual(0.9);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }, 60_000);
  }
});

const EVAL = process.env.GBRAIN_TEST_SKILL_RANKER_EVAL_DIR;
describe.skipIf(!EVAL)('full Step 1 catalog regression (GBRAIN_TEST_SKILL_RANKER_EVAL_DIR)', () => {
  test('v2 hit@5 stays within 2 hits of the v1 arms-test.json baseline across 250/750/1500 skills', async () => {
    const dir = EVAL!;
    const rl = (p: string) => readFileSync(join(dir, p), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    const all = rl('data/catalog.jsonl') as (Record<string, unknown> & { id: string; tier: string })[];
    const turns = rl('data/test.jsonl') as { id: string; text: string; acceptable: string[] }[];
    const arms = JSON.parse(readFileSync(join(dir, 'results/arms-test.json'), 'utf8')).table;
    const tiers: Record<string, string[]> = { 250: ['core'], 750: ['core', 'pad750'], 1500: ['core', 'pad750', 'pad1500'] };
    const home = mkdtempSync(join(tmpdir(), 'skres-full-'));
    const report: string[] = [];
    try {
      for (const variant of ['D', 'T'] as const) {
        for (const size of ['250', '750', '1500']) {
          const cat = all.filter(s => tiers[size]!.includes(s.tier)).map(s => ({ id: s.id, name: s.name as string, description: s.description as string, triggers: variant === 'T' ? (s.triggers as string[]) : [], body: s.body as string }));
          const catName = `full-${variant.toLowerCase()}-${size}`;
          const file = join(home, `${catName}.json`);
          writeFileSync(file, JSON.stringify(cat));
          await buildSkillIndex({ catalog: catName, fromJson: file }, { home });
          const handle = openCatalog([catName], { home });
          const inCat = new Set(cat.map(s => s.id));
          let n = 0;
          let hits = 0;
          try {
            for (const t of turns) {
              const acc = t.acceptable.filter(id => inCat.has(id));
              if (!acc.length) continue;
              n++;
              const res = await handle.resolve({ message: t.text, top_k: 5, top_gate: 0 });
              const top5 = res.output.suggestions.slice(0, 5).map(s => s.id);
              if (top5.some(id => acc.includes(id))) hits++;
            }
          } finally {
            handle.close();
          }
          const baseHits = Math.round((arms[variant][size].per_turn.A5.hit5 as number) * n);
          report.push(`${variant} ${size}: ${hits}/${n} vs v1 ${baseHits}/${n}`);
          expect(hits).toBeGreaterThanOrEqual(baseHits - 2);
        }
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
    console.log(report.join('\n'));
  }, 600_000);
});
