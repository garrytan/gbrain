/**
 * Unmanaged brains: a command that reads a stored page, changes something about it and saves it again leaves a save made
 * in between alone. Each case makes that save right after the command has read the page. Before, the command put the text
 * it had read back over the newer one and reported success.
 */
// Value: protects=a page saved while a maintenance command rewrites it; fails_when=a rewrite lands on a revision it did not read; why_new=no case saved a page between the read and the write of these commands; retires=n/a.
import { afterEach, expect, spyOn, test } from 'bun:test';
import { runQuarantine } from '../src/commands/quarantine.ts';
import { runReindex } from '../src/commands/reindex.ts';
import { dedupePatternClaimSources } from '../src/core/cycle/pattern-claim-sources.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { enrichEntity } from '../src/core/enrichment-service.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { CONTENT_FLAG_KEY } from '../src/core/quarantine.ts';
import { groundPatternPages } from '../src/core/cycle/patterns.ts';
import { verifyAndRepairDreamPages } from '../src/core/cycle/synthesize-verify.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const page = (body: string, frontmatter = '') => `---\ntype: note\ntitle: A\n${frontmatter}---\n\n${body}\n`;
const NEWER = 'What someone saved in the meantime.';
const save = (engine: BrainEngine, slug: string, text: string) => importFromContent(engine, slug, text, { noEmbed: true, sourceId: 'default', preserveGateMarkers: true });

interface Rewrite { slug: string; before: string | null; prepare?: (engine: BrainEngine) => Promise<unknown>; readBy: 'getTags' | 'readPageSnapshot' | 'getPage'; run: (engine: BrainEngine) => Promise<unknown>; says?: string }

const REFLECTION = 'wiki/personal/reflections/r1';
const rewrites: Record<string, Rewrite> = {
  'gbrain reindex --markdown': { slug: 'notes/a', before: page('What the command read.'), readBy: 'getTags', says: 'the newer version stays',
    prepare: engine => engine.executeRaw("UPDATE pages SET chunker_version=1 WHERE slug='notes/a'"),
    run: async engine => expect(await runReindex(engine, ['--markdown', '--no-embed', '--yes'])).toMatchObject({ reindexed: 0, skipped: 1, failed: 0 }) },
  'gbrain quarantine clear': { slug: 'notes/a', before: page('What the command read.', `${CONTENT_FLAG_KEY}:\n  reason: example\n`), readBy: 'readPageSnapshot',
    run: async engine => await expect(runQuarantine(engine, ['clear', 'notes/a', '--no-embed'])).rejects.toMatchObject({ code: 'revision_conflict' }) },
  'gbrain quarantine scan --apply': { slug: 'notes/a', before: page('What the command read.'), readBy: 'getTags', says: 'saved again during the scan',
    run: engine => runQuarantine(engine, ['scan', '--apply', '--no-embed']) },
  'the check of dream quotes': { slug: 'wiki/personal/reflections/x-aaaaaa', before: page('You said "a sentence nobody ever said in this transcript".'), readBy: 'getTags',
    run: async engine => expect(await verifyAndRepairDreamPages(engine, [{ slug: 'wiki/personal/reflections/x-aaaaaa', source_id: 'default', raw_source: '/t/x.md' }],
      new Map([['/t/x.md', { content: 'user: something else that is long enough to be a span here.' }]]), { since: new Date(0) })).toMatchObject({ pages_repaired: 0, errors: 1 }) },
  'the check of pattern quotes': { slug: 'wiki/personal/patterns/p', before: page('You wrote "never ship on Fridays".', 'dream_generated: true\n'), readBy: 'readPageSnapshot',
    prepare: async engine => { await engine.setConfig('dream.quote_verify', 'true'); await save(engine, REFLECTION, page('I keep saying "ship smaller pieces" when projects stall.')); },
    run: engine => groundPatternPages(engine, null, [], [{ slug: REFLECTION, title: 'r1', excerpt: '', updatedAt: new Date(), seat: null }], 'wiki/personal/patterns', 'default', '2026-10-04').catch(() => undefined) },
  'the shared source lists of pattern claims': { slug: 'wiki/personal/patterns/p', readBy: 'readPageSnapshot',
    before: page('A pattern.', 'unverified_claims:\n  - text: a\n    sources: [r/one, r/two]\n'),
    run: async engine => expect((await dedupePatternClaimSources(engine, null, 'wiki/personal/patterns', 'default')).rewritten).toEqual([]) },
  'a new entity page': { slug: 'people/alice-example', before: null, readBy: 'getPage',
    run: async engine => expect(await enrichEntity(engine, { entityName: 'Alice Example', entityType: 'person', context: 'Met at a meeting.', sourceSlug: 'notes/m' }, { trusted: true })).toMatchObject({ slug: 'people/alice-example', action: 'updated' }) },
};

const printed: string[] = [];
afterEach(() => { printed.length = 0; });

for (const backend of testBackends()) for (const [name, rewrite] of Object.entries(rewrites)) test(`[${backend}] a page saved while ${name} runs keeps the newer text`, async () => {
  const { engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined);
  const spies = [spyOn(console, 'log').mockImplementation((...args) => { printed.push(args.join(' ')); }),
    spyOn(process.stderr, 'write').mockImplementation(((text: string) => { printed.push(String(text)); return true; }) as never)];
  try {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    if (rewrite.before) await save(engine, rewrite.slug, rewrite.before);
    await rewrite.prepare?.(engine);
    const read = engine[rewrite.readBy] as (...args: unknown[]) => Promise<unknown>;
    let saved = false;
    (engine as unknown as Record<string, unknown>)[rewrite.readBy] = async function (this: BrainEngine, ...args: unknown[]) {
      const out = await read.apply(this, args);
      if (this === engine && !saved && args[0] === rewrite.slug) { saved = true; await save(engine, rewrite.slug, page(NEWER)); }
      return out;
    };
    await rewrite.run(engine);
    expect(saved).toBe(true);
    expect((await engine.getPage(rewrite.slug, { sourceId: 'default' }))!.compiled_truth).toContain(NEWER);
    if (rewrite.says) expect(printed.join('\n')).toContain(rewrite.says);
  } finally { for (const spy of spies) spy.mockRestore(); await close(); }
}, 120_000);
