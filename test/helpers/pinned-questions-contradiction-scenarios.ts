/**
 * Paragraph-level citations and contradiction flags on pinned answers (GST-4444), registered once per engine:
 * test/pinned-questions-contradictions.test.ts (PGLite) and test/e2e/pinned-questions-contradictions-postgres.test.ts
 * (live Postgres). Stub model only; no network.
 *
 * Protects: an edit to one paragraph of a cited page stales only the sentences citing that paragraph (older rows that
 * cite the whole page still stale on any edit); a newer page or fact that states another value for an attribute a
 * sentence states marks that sentence stale with reason `contradicted` and the conflicting citation; restating the
 * cited value or adding an unrelated note flags nothing; a contradicted answer refreshes in full.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { pinQuestion, questionStatus, refreshQuestion } from '../../src/core/questions/service.ts';
import { buildReceipt, type QuestionReceipt } from '../../src/core/questions/receipt.ts';
import { listPins } from '../../src/core/questions/store.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { withEnv } from './with-env.ts';
import { MODEL, localCtx, newSource, page, putPage, stubChat } from './pinned-questions-fixture.ts';

export const C_ENTITY = 'companies/acme-example';
const QUESTION = 'Where does Acme example build widgets, and what is its flagship product?';
const COMPANY = (staff: number) => page('company', 'Acme example',
  `Acme example builds widgets in Lisbon.\n\nThe flagship product of Acme example is the Vexo Mark 3.\n\nAcme example employs ${staff} people.`);
const VISIT = (extra = '') => page('note', 'Visit to Acme example', `Notes from a visit to [Acme example](../companies/acme-example.md): the office dog greets every guest.${extra}`);
const MOVED = ' On the way out we learned that Acme example moved all production of its widgets to Porto, and Acme example builds widgets in Porto from this month.';

async function revisionOf(engine: BrainEngine, sourceId: string, slug: string): Promise<string> {
  return (await engine.readPageSnapshot(slug, { sourceId }))!.revision;
}

async function seed(engine: BrainEngine): Promise<string> {
  const sourceId = await newSource(engine);
  await putPage(engine, sourceId, C_ENTITY, COMPANY(120));
  await putPage(engine, sourceId, 'notes/acme-example-visit', VISIT());
  return sourceId;
}

const pin = async (engine: BrainEngine, sourceId: string) =>
  (await pinQuestion(localCtx(engine, sourceId), { question: QUESTION, scope: { entity: C_ENTITY } }, { chat: stubChat().fn })).receipt as QuestionReceipt;
const status = (engine: BrainEngine, sourceId: string, id: string) => questionStatus(localCtx(engine, sourceId), { id });
const said = (r: QuestionReceipt, needle: string) => {
  const s = r.answer!.find(x => x.text.includes(needle));
  if (!s) throw new Error(`no answer sentence mentions ${needle}: ${JSON.stringify(r.answer)}`);
  return s;
};

async function insertFact(engine: BrainEngine, sourceId: string, fact: string, extra: { dimension?: string; value?: string; entity?: string } = {}): Promise<number> {
  const [row] = await engine.executeRaw<{ id: string }>(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value)
     VALUES ($1, $2, $3, 'fact', 'test', 'world', 1, now(), $4, $5) RETURNING id`, [sourceId, extra.entity ?? C_ENTITY, fact, extra.dimension ?? null, extra.value ?? null]);
  return Number(row!.id);
}

export function registerContradictionSuite(label: string, getEngine: () => BrainEngine): void {
  const run = (name: string, fn: (engine: BrainEngine) => Promise<void>) =>
    test(name, async () => {
      const engine = getEngine();
      await engine.setConfig('models.standing_questions', MODEL);
      await withEnv({ ANTHROPIC_API_KEY: '[redacted]' }, () => fn(engine));
    }, 60_000);

  describe(`${label}: paragraph-level citations`, () => {
    run('an edit to one paragraph of a cited page stales only the sentences citing it', async (engine) => {
      const sourceId = await seed(engine);
      const first = await pin(engine, sourceId);
      expect(first.answer!.every(s => !s.stale)).toBe(true);
      await putPage(engine, sourceId, C_ENTITY, COMPANY(135), await revisionOf(engine, sourceId, C_ENTITY));
      const after = await status(engine, sourceId, first.id);
      expect(said(after, 'builds widgets in Lisbon')).toMatchObject({ stale: false, reasons: [] });
      expect(said(after, 'flagship product')).toMatchObject({ stale: false, reasons: [] });
      expect(said(after, 'employs 120 people')).toMatchObject({ stale: true, reasons: ['page_changed'] });
      expect(after.sentences).toMatchObject({ stale: 1, contradicted: 0 });
    });

    run('remember rewriting the entity page\'s facts fence leaves its paragraph citations fresh', async (engine) => {
      const sourceId = await seed(engine);
      const first = await pin(engine, sourceId);
      const before = await revisionOf(engine, sourceId, C_ENTITY);
      await operationsByName.remember!.handler(localCtx(engine, sourceId), { fact: 'Acme example was founded in 1999.', entity: C_ENTITY, kind: 'fact', visibility: 'world', provenance: 'test' });
      expect(await revisionOf(engine, sourceId, C_ENTITY)).not.toBe(before);
      const after = await status(engine, sourceId, first.id);
      expect(after.freshness).toBe('fresh');
      expect(after.sentences).toMatchObject({ stale: 0 });
    });

    run('a citation stored before paragraph ids (whole page) stales on any edit to the page', async (engine) => {
      const sourceId = await seed(engine);
      const first = await pin(engine, sourceId);
      await engine.executeRaw(`UPDATE question_evidence SET content_hash = NULL WHERE kind = 'page' AND source_id = $1`, [sourceId]);
      await putPage(engine, sourceId, C_ENTITY, COMPANY(135), await revisionOf(engine, sourceId, C_ENTITY));
      const after = await status(engine, sourceId, first.id);
      expect(said(after, 'builds widgets in Lisbon')).toMatchObject({ stale: true, reasons: ['page_changed'] });
      expect(said(after, 'flagship product')).toMatchObject({ stale: true, reasons: ['page_changed'] });
    });

    run('a frontmatter-only change to a cited page stales its paragraph citations', async (engine) => {
      const sourceId = await seed(engine);
      const first = await pin(engine, sourceId);
      await putPage(engine, sourceId, C_ENTITY, page('company', 'Acme example',
        'Acme example builds widgets in Lisbon.\n\nThe flagship product of Acme example is the Vexo Mark 3.\n\nAcme example employs 120 people.', 'rating: 5\n'),
        await revisionOf(engine, sourceId, C_ENTITY));
      const after = await status(engine, sourceId, first.id);
      expect(said(after, 'builds widgets in Lisbon')).toMatchObject({ stale: true, reasons: ['page_changed'] });
      expect(said(after, 'employs 120 people')).toMatchObject({ stale: true, reasons: ['page_changed'] });
    });

    run('a page citation stores its paragraph id and the page shell hash', async (engine) => {
      const sourceId = await seed(engine);
      await pin(engine, sourceId);
      const rows = await engine.executeRaw<{ page_slug: string; content_hash: string | null }>(
        `SELECT page_slug, content_hash FROM question_evidence WHERE kind = 'page' AND source_id = $1`, [sourceId]);
      expect(rows.length).toBeGreaterThanOrEqual(4);
      for (const r of rows) expect(r.content_hash).toMatch(/^p-[0-9a-f]{12}:[0-9a-f]{32}$/);
    });
  });

  describe(`${label}: contradiction flags`, () => {
    run('a new page stating another value marks the sentence contradicted with the conflicting paragraph', async (engine) => {
      const sourceId = await seed(engine);
      const first = await pin(engine, sourceId);
      await putPage(engine, sourceId, 'notes/acme-example-press', page('note', 'Acme example press note',
        'A press note says [Acme example](../companies/acme-example.md) moved all production of its widgets to Porto, and Acme example builds widgets in Porto from this month.'));
      const after = await status(engine, sourceId, first.id);
      expect(after.freshness).toBe('stale');
      const lisbon = said(after, 'builds widgets in Lisbon');
      expect(lisbon).toMatchObject({ stale: true, reasons: ['contradicted'] });
      expect(lisbon.conflicts).toHaveLength(1);
      expect(lisbon.conflicts![0]).toMatchObject({ kind: 'paragraph', source_id: sourceId, page_slug: 'notes/acme-example-press', entity: C_ENTITY,
        attribute: 'builds widgets in', value: 'Porto', fact_id: null });
      expect(lisbon.conflicts![0]!.anchor).toMatch(/^notes\/acme-example-press#p-[0-9a-f]{12}$/);
      expect(lisbon.conflicts![0]!.quote).toContain('builds widgets in Porto');
      expect(Date.parse(lisbon.conflicts![0]!.event_ts!)).toBeGreaterThan(0);
      expect(said(after, 'flagship product')).toMatchObject({ stale: false });
      expect(after.sentences).toMatchObject({ stale: 1, contradicted: 1 });
    });

    run('a contradiction written into an existing note in scope is flagged', async (engine) => {
      const sourceId = await seed(engine);
      const first = await pin(engine, sourceId);
      await putPage(engine, sourceId, 'notes/acme-example-visit', VISIT(MOVED), await revisionOf(engine, sourceId, 'notes/acme-example-visit'));
      const after = await status(engine, sourceId, first.id);
      const lisbon = said(after, 'builds widgets in Lisbon');
      expect(lisbon).toMatchObject({ stale: true, reasons: ['contradicted'] });
      expect(lisbon.conflicts![0]).toMatchObject({ page_slug: 'notes/acme-example-visit', value: 'Porto' });
      expect(said(after, 'Notes from a visit')).toMatchObject({ stale: true, reasons: ['page_changed'] });
    });

    run('a newer fact stating another value is flagged with its fact id', async (engine) => {
      const sourceId = await seed(engine);
      const first = await pin(engine, sourceId);
      const id = await insertFact(engine, sourceId, 'Acme example builds widgets in Porto.');
      const lisbon = said(await status(engine, sourceId, first.id), 'builds widgets in Lisbon');
      expect(lisbon).toMatchObject({ stale: true, reasons: ['contradicted'] });
      expect(lisbon.conflicts![0]).toMatchObject({ kind: 'fact', fact_id: id, value: 'Porto', anchor: null });
    });

    run('a remote reader that reads world facts only is never shown a private fact as a conflict', async (engine) => {
      const sourceId = await seed(engine);
      await pin(engine, sourceId);
      const [id] = [await insertFact(engine, sourceId, 'Acme example builds widgets in Porto.')];
      await engine.executeRaw(`UPDATE facts SET visibility = 'private' WHERE id = $1`, [id]);
      const [row] = await listPins(engine, { sourceIds: [sourceId] });
      const remote = await buildReceipt(engine, row!, { readableSources: [sourceId], includeAnswer: true, remote: true });
      expect(remote.sentences).toMatchObject({ contradicted: 0 });
      expect(JSON.stringify(remote)).not.toContain('Porto');
      const local = await buildReceipt(engine, row!, { readableSources: null, includeAnswer: true, remote: false });
      expect(local.sentences).toMatchObject({ contradicted: 1 });
    });

    run('a newer fact with the same typed slot and another value contradicts a cited slot fact', async (engine) => {
      const sourceId = await seed(engine);
      await insertFact(engine, sourceId, 'Acme example is based in Lisbon.', { dimension: 'location', value: 'Lisbon' });
      const first = await pin(engine, sourceId);
      const id = await insertFact(engine, sourceId, 'Acme example opened its head office in Porto.', { dimension: 'location', value: 'Porto' });
      const based = said(await status(engine, sourceId, first.id), 'based in Lisbon');
      expect(based).toMatchObject({ stale: true, reasons: ['contradicted'] });
      expect(based.conflicts![0]).toMatchObject({ kind: 'fact', fact_id: id, attribute: 'dimension:location', value: 'porto' });
    });

    run('restating the cited value or adding an unrelated note flags nothing', async (engine) => {
      const sourceId = await seed(engine);
      const first = await pin(engine, sourceId);
      await putPage(engine, sourceId, 'notes/acme-example-tour', page('note', 'Acme example tour', 'A visitor confirmed that Acme example builds widgets in Lisbon, near the river.'));
      await putPage(engine, sourceId, 'notes/acme-example-lunch', page('note', 'Acme example lunch', 'Lunch at Acme example was soup. Acme example hosts a quiz on Fridays.'));
      await insertFact(engine, sourceId, 'Acme example builds widgets in Lisbon.');
      const after = await status(engine, sourceId, first.id);
      expect(after.freshness).toBe('fresh');
      expect(after.sentences).toMatchObject({ stale: 0, contradicted: 0 });
    });

    run('restating the cited value with more words flags nothing', async (engine) => {
      const sourceId = await seed(engine);
      const first = await pin(engine, sourceId);
      await putPage(engine, sourceId, 'notes/acme-example-recap', page('note', 'Acme example recap',
        'A recap says Acme example builds widgets in Lisbon, Portugal.'));
      const after = await status(engine, sourceId, first.id);
      expect(said(after, 'builds widgets in Lisbon')).toMatchObject({ stale: false });
      expect(after.sentences).toMatchObject({ contradicted: 0 });
    });

    run('a contradicting page written while the model call runs is flagged after publish', async (engine) => {
      const sourceId = await seed(engine);
      const receipt = (await pinQuestion(localCtx(engine, sourceId), { question: QUESTION, scope: { entity: C_ENTITY } }, {
        chat: stubChat().fn,
        hooks: { afterRetrieve: async () => { await putPage(engine, sourceId, 'notes/acme-example-press', page('note', 'Acme example press note', 'A press note says Acme example builds widgets in Porto from this month.')); } },
      })).receipt as QuestionReceipt;
      const lisbon = said(await status(engine, sourceId, receipt.id), 'builds widgets in Lisbon');
      expect(lisbon).toMatchObject({ stale: true, reasons: ['contradicted'] });
      expect(lisbon.conflicts![0]).toMatchObject({ page_slug: 'notes/acme-example-press', value: 'Porto' });
    });

    run('GST-4628: catches temporal-adverb, synonym-verb, sign-reversal and heading-carried contradictions while ignoring co-mentioned entities', async (engine) => {
      const sourceId = await seed(engine);
      const first = await pin(engine, sourceId);
      await putPage(engine, sourceId, 'notes/acme-example-partner', page('note', 'Partner note',
        'Acme example partnered with Beta Corp, which builds widgets in Faro.'));
      expect((await status(engine, sourceId, first.id)).freshness).toBe('fresh');
      await putPage(engine, sourceId, 'notes/acme-example-heading', page('note', 'Heading note',
        '## Acme example\n\nIt now manufactures widgets in Porto.'));
      const lisbon = said(await status(engine, sourceId, first.id), 'builds widgets in Lisbon');
      expect(lisbon).toMatchObject({ stale: true, reasons: ['contradicted'] });
      expect(lisbon.conflicts![0]).toMatchObject({ page_slug: 'notes/acme-example-heading', value: 'Porto' });
    });

    run('GST-4628: a cited fact belonging to another entity does not seed telegraphic claims for this entity', async (engine) => {
      const sourceId = await seed(engine);
      await putPage(engine, sourceId, 'companies/beta-example', page('company', 'Beta example', 'Beta example is a logistics partner of Acme example.'));
      await insertFact(engine, sourceId, 'Based in Austin.', { entity: 'companies/beta-example' });
      const receipt = (await pinQuestion(localCtx(engine, sourceId), { question: 'What is the Acme example and Beta example partnership in Austin?' }, {
        chat: async (req) => {
          const lines = req.user.split('\n').filter(l => /^E\d+: /.test(l));
          const acmeLine = lines.find(l => l.includes(C_ENTITY));
          const betaFact = lines.find(l => l.includes('Based in Austin.'));
          const refs = [acmeLine, betaFact].filter((l): l is string => Boolean(l)).map(l => l.slice(0, l.indexOf(':')));
          expect(refs).toHaveLength(2);
          return { text: JSON.stringify({ sentences: [{ text: 'Acme example partners with Beta example on logistics.', cite: refs }], gaps: [] }), usage: null, model: MODEL };
        },
      })).receipt as QuestionReceipt;
      await putPage(engine, sourceId, 'notes/acme-city', page('note', 'Acme city', 'Acme example is based in Denver.'));
      const after = await status(engine, sourceId, receipt.id);
      expect(after.freshness).toBe('fresh');
      expect(after.sentences).toMatchObject({ contradicted: 0 });
    });

    run('GST-4628: fact contradiction emits canonicalized headcount attribute matching paragraph conflicts', async (engine) => {
      const sourceId = await seed(engine);
      const first = await pin(engine, sourceId);
      const factId = await insertFact(engine, sourceId, 'Acme example has 150 employees.');
      const staff = said(await status(engine, sourceId, first.id), 'employs 120 people');
      expect(staff).toMatchObject({ stale: true, reasons: ['contradicted'] });
      expect(staff.conflicts![0]).toMatchObject({ kind: 'fact', fact_id: factId, attribute: '@ employs _ people', value: '150' });
    });

    run('a page that contradicts another entity leaves this answer alone', async (engine) => {
      const sourceId = await seed(engine);
      const first = await pin(engine, sourceId);
      await putPage(engine, sourceId, 'companies/globex-example', page('company', 'Globex example', 'Globex example builds widgets in Porto.'));
      expect((await status(engine, sourceId, first.id)).freshness).toBe('fresh');
    });

    run('a contradicted answer refreshes in full', async (engine) => {
      const sourceId = await seed(engine);
      const first = await pin(engine, sourceId);
      await putPage(engine, sourceId, 'notes/acme-example-visit', VISIT(MOVED), await revisionOf(engine, sourceId, 'notes/acme-example-visit'));
      const refreshed = await refreshQuestion(localCtx(engine, sourceId), { id: first.id }, { chat: stubChat().fn });
      expect(refreshed.refresh).toMatchObject({ status: 'published', mode: 'full' });
      expect(refreshed.freshness).toBe('fresh');
    });
  });
}
