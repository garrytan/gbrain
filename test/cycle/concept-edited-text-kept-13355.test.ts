/**
 * #13355: a concept page `gbrain dream` wrote and somebody then edited keeps that text when the concept gains an atom.
 * The run names the page once per change, with the command that takes gbrain's version, and spends no model call on it.
 * A page nobody edited is still refreshed, on every run; frontmatter, spacing and what synthesis carries over anyway
 * (fact rows, curated sections) are not an edit. Text of unknown origin is saved as a version before it is replaced.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { ChatResult } from '../../src/core/ai/gateway.ts';
import { runPhaseSynthesizeConcepts } from '../../src/core/cycle/synthesize-concepts.ts';
import { CONCEPT_EDITED_NAMED_KEY } from '../../src/core/cycle/concept-edited.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { renderFactsTable } from '../../src/core/facts-fence.ts';
import { renderLinksFence } from '../../src/core/links-fence.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { serializePageToMarkdown } from '../../src/core/markdown.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import { atom, CONCEPT, MODEL, put, synthesize } from '../helpers/concept-rebuild-9653.ts';
import { managedBrain } from '../helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from '../helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from '../helpers/test-backends.ts';

const SLUG = 'concepts/usage-pricing';
const MINE = 'We tried usage pricing in 2025 and lost the renewal: keep a floor.';
const FACETS = '## Facets\n\n- Merged from [[concepts/metered-pricing]].';
const FACTS = renderFactsTable([{ rowNum: 1, claim: 'A floor helps', kind: 'fact', confidence: 0.9, visibility: 'world', notability: 'high', validFrom: '2026-01-01', source: 'chat', active: true }]);

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: a concept page somebody edited`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let calls = 0;
    beforeAll(async () => { ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl)); }, 240_000);
    afterAll(() => close?.());
    afterEach(async () => { calls = 0; await engine.executeRaw('DELETE FROM pages'); await engine.unsetConfig(CONCEPT_EDITED_NAMED_KEY); });

    const chat = async (): Promise<ChatResult> => {
      const text = `Narrative ${++calls} about usage pricing.`;
      return { text, blocks: [{ type: 'text', text }], stopReason: 'end', model: MODEL, providerId: 'anthropic',
        usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 } };
    };
    /** One dream run over `n` atoms: 2 to 4 give the template text, 5 or more ask the model. */
    async function run(n: number, replaceEdited?: string) {
      const atoms = Array.from({ length: n }, (_, i) => ({ slug: `atoms/a${i}`, title: `Atom ${i}`, body: `Usage pricing note ${i}.`, concept_refs: ['usage-pricing'] }));
      for (const a of atoms) await engine.putPage(a.slug, { type: 'atom', title: a.title, compiled_truth: a.body, timeline: '' }, { sourceId: 'default' });
      const result = await runPhaseSynthesizeConcepts(engine, { _atoms: atoms, sourceId: 'default', _chat: chat, replaceEdited });
      return { details: result.details as Record<string, any>, summary: result.summary };
    }
    const body = async () => (await engine.getPage(SLUG, { sourceId: 'default' }))!.compiled_truth;
    const versions = async () => (await engine.executeRaw<{ body: string }>('SELECT v.compiled_truth AS body FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.slug = $1', [SLUG])).map((v) => v.body);
    /** What sync does with a file the person saved: the same frontmatter, a new body. */
    async function save(change: (text: string) => string): Promise<void> {
      const { page, tags } = (await engine.readPageSnapshot(SLUG, { sourceId: 'default' }))!;
      await importFromContent(engine, SLUG, serializePageToMarkdown({ ...page, compiled_truth: change(page.compiled_truth) }, tags), { noEmbed: true, sourceId: 'default' });
    }
    /** The page as a release before the fix left it: no record of the text gbrain wrote. */
    const forgetRecord = () => engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter - 'narrative_hash', content_author = NULL WHERE slug = $1`, [SLUG]);

    for (const [kind, atoms] of [['template', 2], ['model', 5]] as const) {
      test(`keeps the edit in ${kind} text, names the page and makes no model call`, async () => {
        await run(atoms);
        await save(text => `${text}\n\n${MINE}`);
        const edited = await body();
        const paid = calls;
        const named = new Set<number>();

        for (const more of [1, 1, 2, 2]) {
          const { details, summary } = await run(atoms + more);
          expect(await body()).toBe(edited);
          expect(details).toMatchObject({ concepts_written: 0, skipped_edited: [SLUG] });
          const command = `gbrain dream --phase synthesize_concepts --source default --replace-edited ${SLUG}`;
          expect(summary.includes(command)).toBe(!named.has(more));
          named.add(more);
        }
        expect(calls).toBe(paid);

        expect((await run(atoms + 2, SLUG)).details).toMatchObject({ concepts_written: 1, skipped_edited: [] });
        expect(await body()).not.toContain(MINE);
        expect(await versions()).toContain(edited);
        expect((await run(atoms + 3)).details).toMatchObject({ concepts_written: 1, skipped_edited: [] });
      }, 120_000);

      test(`replaces the edit in ${kind} text when asked, also when no note was added since; asked again, it does nothing`, async () => {
        await run(atoms);
        const written = await body();
        await save(text => `${text}\n\n${MINE}`);
        const edited = await body();
        expect((await run(atoms)).details).toMatchObject({ concepts_written: 0, skipped_edited: [] });
        expect(await body()).toBe(edited);
        expect((await run(atoms, SLUG)).details).toMatchObject({ concepts_written: 1 });
        expect(await body()).not.toContain(MINE);
        if (kind === 'template') expect(await body()).toBe(written);
        expect(await versions()).toContain(edited);
        const paid = calls;
        expect((await run(atoms, SLUG)).details).toMatchObject({ concepts_written: 0 });
        expect(calls).toBe(paid);
      }, 120_000);
    }

    test('keeps an edit made before gbrain recorded what it wrote; an untouched page of that age is refreshed', async () => {
      await run(2);
      await forgetRecord();
      const written = await body();
      const first = await run(3);
      expect(first.details).toMatchObject({ concepts_written: 1, skipped_edited: [], updated_unproven: [SLUG] });
      expect(first.summary).toContain(`${SLUG}; if one had your edits, gbrain history <slug>`);
      expect(await versions()).toContain(written);
      expect((await run(3)).details.updated_unproven).toBeUndefined();
      await forgetRecord();
      await save(text => text.replace(/^\S+/, 'Corrected'));
      const edited = await body();
      expect((await run(4)).details).toMatchObject({ concepts_written: 0, skipped_edited: [SLUG] });
      expect(await body()).toBe(edited);
    }, 120_000);

    test('keeps an edit that reached this brain only as a file, with no history of the page', async () => {
      await run(2);
      const { page, tags } = (await engine.readPageSnapshot(SLUG, { sourceId: 'default' }))!;
      await engine.executeRaw('DELETE FROM pages WHERE slug = $1', [SLUG]);
      await importFromContent(engine, SLUG, serializePageToMarkdown({ ...page, compiled_truth: `${page.compiled_truth}\n\n${MINE}` }, tags), { noEmbed: true, sourceId: 'default' });
      expect((await run(3)).details).toMatchObject({ concepts_written: 0, skipped_edited: [SLUG] });
      expect(await body()).toContain(MINE);
    }, 120_000);

    test('refreshes a page nobody edited on every run, also with new fact rows, a curated section, other spacing or other frontmatter', async () => {
      const carried = [
        (text: string) => text.replace(/ /, '  '),
        (text: string) => `${text}\n\n## Facts\n\n${FACTS}`,
        (text: string) => text.replace('\n\n## Facts', `\n\n${FACETS}\n\n## Facts`),
        (text: string) => `${text}\n`,
      ];
      await run(4);
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"reviewed": true}' WHERE slug = $1`, [SLUG]);
      for (const [i, change] of carried.entries()) {
        await save(change);
        expect((await run(5 + i)).details).toMatchObject({ concepts_written: 1, skipped_edited: [] });
        expect(await body()).toContain(`Narrative ${i + 1} about usage pricing.`);
      }
      expect(await body()).toContain('A floor helps');
      expect(await body()).toContain('Merged from [[concepts/metered-pricing]].');
    }, 120_000);

    for (const recorded of [true, false]) {
      test(`keeps a paragraph added below the tables of a page with a curated section${recorded ? '' : ', also without a record of what gbrain wrote'}`, async () => {
        await run(2);
        await save(text => `${text}\n\n${FACETS}\n\n## Facts\n\n${FACTS}`);
        expect((await run(3)).details).toMatchObject({ concepts_written: 1, skipped_edited: [] });
        if (!recorded) await forgetRecord();
        await save(text => `${text}\n\n${MINE}`);
        const edited = await body();
        expect((await run(4)).details).toMatchObject({ concepts_written: 0, skipped_edited: [SLUG] });
        expect(await body()).toBe(edited);
      }, 120_000);
    }

    test('refreshes a page with a table of links somebody saved, and keeps the table', async () => {
      const row = { to: 'notes/vendor-example', type: '', source: 'manual', context: 'Their price list from May' };
      const links = `## Links\n\n${renderLinksFence([row])}`;
      await run(2);
      await save(text => `${text}\n\n${FACETS}\n\n## Facts\n\n${FACTS}\n\n${links}`);
      for (const n of [3, 4, 5, 6]) {
        expect((await run(n)).details).toMatchObject({ concepts_written: 1, skipped_edited: [] });
        expect((await body()).split(links)).toHaveLength(2);
        expect((await body()).split(FACETS)).toHaveLength(2);
      }
      expect(await body()).toContain('Narrative 2 about usage pricing.');
      await save(text => `${text}\n\n${MINE}`);
      expect((await run(7)).details).toMatchObject({ concepts_written: 0, skipped_edited: [SLUG] });
      expect(await body()).toContain(MINE);
    }, 120_000);

    test('refreshes the page again once the edit is taken back', async () => {
      await run(2);
      const written = await body();
      await save(text => `${text}\n\n${MINE}`);
      expect((await run(3)).details.skipped_edited).toEqual([SLUG]);
      await save(() => written);
      expect((await run(3)).details).toMatchObject({ concepts_written: 1, skipped_edited: [] });
    }, 120_000);
  });

  test(`managed brain (${backend}): refreshed run after run, then kept in page and file once somebody edits it`, () => managedBrain(async ({ engine, ctx, root }) => {
    await engine.setConfig('models.dream.synthesize', MODEL);
    for (let i = 0; i < 9; i++) await put(ctx, atom(i), `Atom ${i} about storage.`);
    const ids = (n: number) => Array.from({ length: n }, (_, i) => i);
    const page = async () => (await engine.readPageSnapshot(CONCEPT, { sourceId: 'default' }))!;
    for (const n of [5, 6, 7]) {
      expect(await synthesize(engine, root, ids(n), { text: `Narrative over ${n} atoms.` })).toMatchObject({ concepts_written: 1, skipped_edited: [] });
      expect((await page()).page.compiled_truth).toContain(`Narrative over ${n} atoms.`);
    }
    await put(ctx, 'notes/vendor-example', 'The vendor page.', 'note');
    await operationsByName.add_link!.handler(ctx, { from: CONCEPT, to: 'notes/vendor-example', context: 'Their price list from May', request_id: randomUUID() });
    expect(await synthesize(engine, root, ids(8), { text: 'Narrative over 8 atoms.' })).toMatchObject({ concepts_written: 1, skipped_edited: [] });
    expect((await page()).page.compiled_truth).toContain('Narrative over 8 atoms.');
    expect((await page()).page.compiled_truth).toContain('Their price list from May');
    expect((await engine.getLinks(CONCEPT, { sourceId: 'default' })).some(link => link.to_slug === 'notes/vendor-example')).toBe(true);
    const before = await page();
    await submitPageMutation(ctx, { operation: 'put_page', params: { slug: CONCEPT, request_id: randomUUID(), expected_revision: before.revision,
      content: serializePageToMarkdown({ ...before.page, compiled_truth: `${before.page.compiled_truth}\n\n${MINE}` }, before.tags) } });
    const requests: never[] = [];
    expect(await synthesize(engine, root, ids(9), { text: 'Narrative over 9 atoms.', requests })).toMatchObject({ concepts_written: 0, skipped_edited: [CONCEPT] });
    expect(requests).toEqual([]);
    const edited = (await page()).page.compiled_truth;
    expect(edited).toContain(MINE);
    expect(await synthesize(engine, root, ids(9), { text: 'Narrative over 9 atoms.', replaceEdited: CONCEPT })).toMatchObject({ concepts_written: 1, skipped_edited: [] });
    expect((await page()).page.compiled_truth).not.toContain(MINE);
    expect((await engine.getVersions(CONCEPT, { sourceId: 'default' })).map((v) => v.compiled_truth)).toContain(edited);
  }, { databaseUrl }), 300_000);
}
