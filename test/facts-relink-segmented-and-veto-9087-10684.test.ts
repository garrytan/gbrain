/**
 * #9087 + #10684:
 *   - facts relink supports segmented entity pages (<= 24 MiB) and skips > 24 MiB pages
 *     with page_too_large in both dry-run and apply without aborting other pages.
 *   - subject inference reports which unresolved tokens vetoed mention relinking (vetoed_by /
 *     vetoed_tokens), expands built-in non-name abbreviations (RFP, SOW, SLA...), and honors
 *     opt-in GBRAIN_FACTS_NON_NAME_TOKENS / extraNonNameTokens while still letting real pages compete.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PAGE_MAX_BYTES } from '../src/core/page-size-policy.ts';
import { fenceTrustMarker } from '../src/core/eligibility/fence-overlay.ts';
import { setRowTier } from '../src/core/trust/page-handlers.ts';
import { inferFactSubject, parseNonNameTokens } from '../src/core/facts/subject-infer.ts';
import { runFactsRelink } from '../src/core/facts/relink.ts';
import { formatRelinkReport } from '../src/commands/facts.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const CONFIG = { engine: 'pglite' } as unknown as GBrainConfig;

for (const backend of testBackends()) describe(`facts relink segmented pages & veto reporting (${backend}, #9087/#10684)`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
  }, 180_000);

  afterAll(async () => { await disposePersistenceConsumer(engine); await close?.(); }, 180_000);

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM facts');
    await engine.executeRaw('DELETE FROM fact_relink_attempts');
    await engine.executeRaw('DELETE FROM pages');
    await engine.unsetConfig('facts.non_name_tokens');
    await engine.setConfig('sync.write_through', 'false');
  });

  test('#9087: relinks facts onto segmented entity pages <= 24 MiB and classifies > 24 MiB pages as page_too_large in dry-run and apply', async () => {
    const segAcme = await createSegmentedPage(engine, {
      slug: 'companies/acme-example',
      truth: '# Acme Example\n\nSegmented entity profile.\n',
      meta: { type: 'company', title: 'Acme Example' },
    });
    await setRowTier(engine, { table: 'pages', id: segAcme.id, sourceId: 'default', tier: 'user_confirmed', ceiling: 'user_confirmed' });
    const oversized = await createSegmentedPage(engine, {
      slug: 'companies/giant-example',
      truth: '# Giant Example\n\nOversized entity profile.\n',
      meta: { type: 'company', title: 'Giant Example' },
    });
    await engine.executeRaw('UPDATE pages SET body_bytes = $1 WHERE id = $2', [PAGE_MAX_BYTES + 1024, oversized.id]);

    const untrustedFact = await engine.insertFact({ fact: 'Acme Example opened a new branch last month', kind: 'fact', source: 'test', visibility: 'world', attributed_to: 'user' }, { source_id: 'default' });
    await setRowTier(engine, { table: 'facts', id: Number(untrustedFact.id), sourceId: 'default', tier: 'external_untrusted' });
    await engine.insertFact({ fact: 'Giant Example opened a new branch last month', kind: 'fact', source: 'test', visibility: 'world', attributed_to: 'user' }, { source_id: 'default' });

    const dry = await runFactsRelink(engine, { sourceId: 'default', dryRun: true, llm: false, config: CONFIG });
    expect(dry.linked).toBe(1);
    expect(dry.skipped.page_too_large).toBe(1);

    const applied = await runFactsRelink(engine, { sourceId: 'default', dryRun: false, llm: false, config: CONFIG });
    expect(applied.linked).toBe(1);
    expect(applied.skipped.page_too_large).toBe(1);

    const rows = await engine.executeRaw<{ fact: string; entity_slug: string | null; row_num: number | null }>(
      'SELECT fact, entity_slug, row_num FROM facts ORDER BY id',
    );
    expect(rows[0]).toMatchObject({ entity_slug: 'companies/acme-example' });
    expect(rows[0]!.row_num).toBeGreaterThan(0);
    expect(rows[1]).toMatchObject({ entity_slug: null, row_num: null });
    const acmeChunks = await engine.getChunks('companies/acme-example', { sourceId: 'default' });
    const relinkChunk = acmeChunks.find(c => c.chunk_text.includes('Acme Example opened a new branch last month'));
    expect(relinkChunk).toBeDefined();
    expect(relinkChunk!.chunk_text.startsWith(fenceTrustMarker('external_untrusted'))).toBe(true);
  }, 60_000);

  test('#10684: reports vetoed_by tokens on inferFactSubject & RelinkReport, exempts RFP, and honors --non-name-tokens / GBRAIN_FACTS_NON_NAME_TOKENS', async () => {
    await engine.putPage('companies/acme-example', { type: 'company', title: 'Acme Example', compiled_truth: '# Acme Example', timeline: '', frontmatter: {} });

    // Built-in tightened non-name abbreviation (RFP) does not veto mention relinking.
    const rfp = await inferFactSubject(engine, 'default', { fact: 'Acme Example sent the RFP on Friday.', mode: 'relink' });
    expect(rfp).toEqual({ slug: 'companies/acme-example', via: 'mention' });

    // Unresolved domain abbreviation (ZXQ) vetoes and is surfaced in vetoed_by.
    const zxq = await inferFactSubject(engine, 'default', { fact: 'Acme Example passed the ZXQ audit.', mode: 'relink' });
    expect(zxq).toMatchObject({ slug: null, reason: 'ambiguous', vetoed_by: ['ZXQ'] });

    // RelinkReport surfaces vetoed_by on skipped examples AND aggregated vetoed_tokens.
    await engine.insertFact({ fact: 'Acme Example passed the ZXQ audit.', kind: 'fact', source: 'test', visibility: 'world', attributed_to: 'user' }, { source_id: 'default' });
    await engine.insertFact({ fact: 'Met about the ZXQ review last week.', kind: 'fact', source: 'test', visibility: 'world', attributed_to: 'user' }, { source_id: 'default' });
    const dry = await runFactsRelink(engine, { sourceId: 'default', dryRun: true, llm: false, config: CONFIG });
    expect(dry.skipped.ambiguous).toBe(1);
    expect(dry.skipped.no_page).toBe(1);
    expect(dry.examples.ambiguous?.[0]?.vetoed_by).toEqual(['ZXQ']);
    expect(dry.examples.no_page?.[0]?.vetoed_by).toEqual(['ZXQ']);
    expect(dry.vetoed_tokens).toEqual([{ token: 'ZXQ', count: 2 }]);

    // Human formatter displays top vetoed tokens and per-example veto tags.
    const formatted = formatRelinkReport(dry, ['--dry-run', '--no-llm']);
    expect(formatted).toContain('Top vetoed tokens: ZXQ (2)');
    expect(formatted).toContain('[vetoed by: ZXQ]');

    // Opt-in extraNonNameTokens / RelinkOptions.nonNameTokens exempt operator tokens without creating pages.
    const parsedExtra = parseNonNameTokens('ZXQ, CS101');
    const afterExtra = await inferFactSubject(engine, 'default', { fact: 'Acme Example passed the ZXQ audit.', mode: 'relink', extraNonNameTokens: parsedExtra });
    expect(afterExtra).toEqual({ slug: 'companies/acme-example', via: 'mention' });
    const dryWithTokens = await runFactsRelink(engine, { sourceId: 'default', dryRun: true, llm: false, config: CONFIG, nonNameTokens: ['ZXQ'] });
    expect(dryWithTokens.linked).toBe(1);
    expect(dryWithTokens.linked_by_tier.mention).toBe(1);

    // Common personal/kinship names like Ram and Mom still veto mention relinking when no page exists.
    const ramVeto = await inferFactSubject(engine, 'default', { fact: 'Ram met Acme Example yesterday.', mode: 'relink' });
    expect(ramVeto).toMatchObject({ slug: null, reason: 'ambiguous', vetoed_by: ['Ram'] });
    const momVeto = await inferFactSubject(engine, 'default', { fact: 'Mom called Acme Example yesterday.', mode: 'relink' });
    expect(momVeto).toMatchObject({ slug: null, reason: 'ambiguous', vetoed_by: ['Mom'] });

    // If a real entity page actually exists for ZXQ, resolution runs first and it STILL competes!
    await engine.putPage('companies/zxq', { type: 'company', title: 'ZXQ', compiled_truth: '# ZXQ', timeline: '', frontmatter: {} });
    const realPage = await inferFactSubject(engine, 'default', { fact: 'Acme Example passed the ZXQ audit.', mode: 'relink' });
    expect(realPage).toMatchObject({ slug: null, reason: 'ambiguous' });
  }, 60_000);
});
