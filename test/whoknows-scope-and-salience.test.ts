/**
 * #10462 / #10463:
 * 1. Salience lifts matching experts rather than halving salience-0 entities,
 *    so an exact named entity with salience 0 is not outranked by a weaker
 *    match with high salience and is never penalized below missing/NaN salience.
 * 2. Both `gbrain whoknows` and `gbrain eval whoknows` thread real config,
 *    active-pack expert types, and `readPolicyOpts(ctx)` source scope matching
 *    MCP `find_experts`, so non-federated / out-of-scope sources never rank.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { rankCandidates, runWhoknows, type CandidateInput } from '../src/commands/whoknows.ts';
import { runEvalWhoknows } from '../src/commands/eval-whoknows.ts';
import { withEnv } from './helpers/with-env.ts';

describe('#10462: salience lifts experts without halving salience-0 entities', () => {
  test('a stronger-matching salience-0 entity outranks a weaker-matching high-salience page', () => {
    const candidates: CandidateInput[] = [
      { slug: 'companies/other-brand', source_id: 'default', title: 'Other Brand', type: 'company', raw_match: 0.44, days_since_effective: 30, salience_raw: 0.777 },
      { slug: 'companies/named-brand', source_id: 'default', title: 'Named Brand', type: 'company', raw_match: 0.531, days_since_effective: 30, salience_raw: 0 },
    ];
    const ranked = rankCandidates(candidates, 5);
    expect(ranked[0]!.slug).toBe('companies/named-brand');
    expect(ranked[0]!.factors.salience_factor).toBeCloseTo(1.0, 5);
    expect(ranked[1]!.factors.salience_factor).toBeGreaterThan(1.0);
  });

  test('salience 0 is never penalized below missing/NaN salience', () => {
    const [zero, missing, nan] = rankCandidates([
      { slug: 'a-zero', source_id: 'default', title: 'Zero', type: 'person', raw_match: 0.5, days_since_effective: 30, salience_raw: 0 },
      { slug: 'b-missing', source_id: 'default', title: 'Missing', type: 'person', raw_match: 0.5, days_since_effective: 30, salience_raw: null },
      { slug: 'c-nan', source_id: 'default', title: 'NaN', type: 'person', raw_match: 0.5, days_since_effective: 30, salience_raw: NaN },
    ], 5);
    expect(zero!.factors.salience_factor).toBeGreaterThanOrEqual(missing!.factors.salience_factor);
    expect(zero!.factors.salience_factor).toBeCloseTo(nan!.factors.salience_factor, 5);
  });
});

describe('#10462 / #10463: whoknows CLI and eval whoknows respect source scope and pack types', () => {
  let engine: PGLiteEngine;
  let dir: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-whoknows-scope-'));
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    await engine.initSchema();
    await engine.executeRaw(
      `INSERT INTO sources (id, name, config) VALUES ('archive', 'archive', '{"federated": false}'::jsonb) ON CONFLICT (id) DO NOTHING`,
    );
    const body = (t: string) => `---\ntype: person\ntitle: ${t}\n---\n# ${t}\n\nZyxquartz retrieval specialist.`;
    await importFromContent(engine, 'people/live-zyx', body('Live Zyx'), { sourceId: 'default', noEmbed: true });
    await importFromContent(engine, 'people/archive-zyx', body('Archive Zyx'), { sourceId: 'archive', noEmbed: true });
    writeFileSync(
      join(dir, 'fixture.jsonl'),
      JSON.stringify({ query: 'zyxquartz retrieval specialist', expected_top_3_slugs: ['people/live-zyx'] }) + '\n',
    );
  }, 60_000);

  afterAll(async () => {
    await engine.disconnect();
    rmSync(dir, { recursive: true, force: true });
  });

  test('gbrain whoknows CLI omits pages from a non-federated source outside default scope', async () => {
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
    try {
      await withEnv({ GBRAIN_HOME: join(dir, 'home'), GBRAIN_SOURCE: undefined }, async () => {
        await runWhoknows(engine, ['zyxquartz retrieval specialist', '--json']);
      });
    } finally {
      console.log = origLog;
    }
    const results = JSON.parse(lines.join('\n')) as Array<{ slug: string }>;
    expect(results.map((r) => r.slug)).toContain('people/live-zyx');
    expect(results.map((r) => r.slug)).not.toContain('people/archive-zyx');
  });

  test('gbrain eval whoknows omits pages from a non-federated source outside default scope', async () => {
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
    try {
      await withEnv({ GBRAIN_HOME: join(dir, 'home'), GBRAIN_SOURCE: undefined }, async () => {
        await runEvalWhoknows(engine, [join(dir, 'fixture.jsonl'), '--skip-replay', '--json']);
      });
    } finally {
      console.log = origLog;
    }
    const report = JSON.parse(lines.join('\n')) as { quality: { rows: Array<{ actual_top_3: string[] }> } };
    const top3 = report.quality.rows[0]!.actual_top_3;
    expect(top3).toContain('people/live-zyx');
    expect(top3).not.toContain('people/archive-zyx');
  });
});
