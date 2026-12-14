// Scratch probe (not committed): does hybridSearch drop the marks silently when the keyword read serves a caller
// but the marker reads refuse it? Caller: a member covered by a folder rule (served by searchKeyword since carry).
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SearchResult } from '../../src/core/types.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { hybridSearch, stampContentFlags, stampUnverifiedExtractions } from '../../src/core/search/hybrid.ts';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';
const { parityTest } = parityArms(testBackends());
const ALICE = ['member:alice-example'];
const RULED = 'ruled84';
const MARKERS = { content_flag: { reason: 'unsafe_instructions', detail: 'test' }, provenance: 'auto-extracted', status: 'unverified' };
async function fixture(engine: BrainEngine, backend: ParityBackend) {
  await createSource(engine, backend, RULED, {});
  for (const [source, slug] of [['default', 'notes/open'], [RULED, 'notes/ruled']] as const) {
    const opts = source === 'default' ? undefined : { sourceId: source };
    const text = `zephyr quartz notes about ${slug}.`;
    await engine.putPage(slug, { type: 'note', title: `Zephyr ${slug}`, compiled_truth: text, timeline: '', frontmatter: MARKERS }, opts);
    await installChunks(engine, slug, [chunk(0, text)], opts);
  }
  await engine.ensureAccessPolicyState(RULED);
  await engine.applyAccessRuleChanges(RULED, { remove: [], insert: [{ rule_id: 'r-ruled', prefix: 'notes/', readable_by: ALICE, covers_derived: true }], pending: ['notes/ruled'], revision: 1, actor: 'owner' });
  await engine.finishAccessRestamp(RULED);
}
const covered = { satisfiedRuleIds: [`${RULED}:r-ruled`], folderCoverage: [{ source_id: RULED, prefix: 'notes/' }] };
const CALLERS = { member: { identity: ALICE, hidePrivate: true }, memberCovered: { identity: ALICE, hidePrivate: true, ...covered } } as const;
const show = (rows: SearchResult[]) => rows.map(r => ({ k: `${r.source_id}:${r.slug}`, flag: r.content_flag?.reason ?? null, unverified: (r as { unverified?: boolean }).unverified ?? false })).sort((a, b) => a.k.localeCompare(b.k));
for (const [who, access] of Object.entries(CALLERS)) for (const recency of ['off', 'on'] as const) parityTest(`probe ${who} recency=${recency}`, { methods: [] }, async (engine, backend) => {
  await fixture(engine, backend);
  let out: unknown;
  try { out = show(await withCallerAccess(access as never, () => hybridSearch(engine, 'zephyr', { limit: 10, excludePrivate: true, recency, useCache: false, sourceIds: ['default', RULED] } as never))); }
  catch (e) { out = { threw: (e as { code?: string }).code ?? 'none', message: String((e as Error).message).slice(0, 220) }; }
  console.error('PROBE', backend, who, recency, JSON.stringify(out));
  if (recency === 'off') {
    const kw = await withCallerAccess(access as never, () => engine.searchKeyword('zephyr', { limit: 10, excludePrivate: true }));
    let flags: unknown, unv: unknown;
    try { await withCallerAccess(access as never, () => engine.getContentFlagsByPageIds(kw.map(r => r.page_id as number), { excludePrivate: true } as never)); flags = 'served'; } catch (e) { flags = (e as Error).message.slice(0, 160); }
    const rows = kw.map(r => ({ ...r }));
    await withCallerAccess(access as never, async () => { await stampContentFlags(engine, rows as never, { excludePrivate: true } as never); await stampUnverifiedExtractions(engine, rows as never, { excludePrivate: true } as never); });
    unv = show(rows as never);
    console.error('PROBEDIRECT', backend, who, JSON.stringify({ keyword: kw.map(r => `${r.source_id}:${r.slug}`).sort(), getContentFlags: flags, afterStamps: unv }));
  }
  return [];
});
