/**
 * The identity-sibling lookup runs on every entity card, recall by entity and
 * context_pack. Its two arms (`title is X`, `title ends with ": X"`) each have
 * an index (idx_pages_title_lower_hash, idx_pages_trgm); written as
 * `lower(title) LIKE`, the suffix arm has none and the OR reads every page.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { readIdentitySiblings } from '../src/core/mentions/siblings.ts';

setDefaultTimeout(120_000);
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(
    `INSERT INTO pages (source_id, slug, type, title, compiled_truth)
     SELECT 'default', 'companies/filler-' || i, 'company', 'Filler ' || md5(i::text), 'x' FROM generate_series(1, 15000) i`);
  for (const [slug, title] of [
    ['companies/telostra', 'Telostra Robotics'], ['companies/telostra-crm', 'CRM: TELOSTRA Robotics'],
    ['companies/telostra-labs', 'Telostra Robotics Labs'],
    ['companies/under', 'Under_Score Works'], ['companies/under-decoy', 'CRM: UnderXScore Works'],
  ]) await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ('default', $1, 'company', $2, 'x')`, [slug, title]);
  // Without the type indexes, which win on cost at fixture size, the only indexed plan is one through the title indexes.
  await engine.executeRaw('DROP INDEX idx_pages_type');
  await engine.executeRaw('DROP INDEX idx_pages_source_type');
  await engine.executeRaw('VACUUM ANALYZE pages');
});
afterAll(async () => { await engine.disconnect(); });

const lookup = async (slug: string, title: string) => {
  let captured: { sql: string; params: unknown[] } | null = null;
  const real = engine.executeRaw.bind(engine);
  engine.executeRaw = (async (sql: string, params?: unknown[], opts?: never) => {
    if (/FROM pages/.test(sql) && /lower\(title\)/.test(sql)) captured = { sql, params: params ?? [] };
    return real(sql, params, opts);
  }) as typeof engine.executeRaw;
  try {
    const result = await readIdentitySiblings(engine, 'default', { slug, title }, { excludePrivate: false });
    return { result, captured: captured as { sql: string; params: unknown[] } | null };
  } finally {
    engine.executeRaw = real as typeof engine.executeRaw;
  }
};

describe('identity sibling lookup', () => {
  test('both title arms are read through their indexes', async () => {
    const { captured } = await lookup('companies/telostra', 'Telostra Robotics');
    expect(captured).not.toBeNull();
    // The fixture is small enough for a sequential scan to win on cost; the question is whether an indexed plan exists.
    await engine.executeRaw('SET enable_seqscan = off');
    await engine.executeRaw('SET enable_indexscan = off');
    const rows = await engine.executeRaw<Record<string, string>>(`EXPLAIN ${captured!.sql}`, captured!.params)
      .finally(async () => { await engine.executeRaw('RESET enable_seqscan'); await engine.executeRaw('RESET enable_indexscan'); });
    const plan = rows.map(r => r['QUERY PLAN']).join('\n');
    expect(plan).toContain('idx_pages_title_lower_hash');
    expect(plan).toContain('idx_pages_trgm');
  });

  test('a prefixed title in another case is still a sibling, a longer title is not', async () => {
    const { result } = await lookup('companies/telostra', 'Telostra Robotics');
    expect(result.pages.map(p => p.slug)).toEqual(['companies/telostra-crm']);
  });

  test('a LIKE metacharacter in the subject stays literal', async () => {
    const real = engine.executeRaw.bind(engine);
    const { captured } = await lookup('companies/under', 'Under_Score Works');
    const rows = await real<{ slug: string }>(captured!.sql, captured!.params);
    expect(rows.map(r => r.slug)).toEqual(['companies/under']);
  });
});
