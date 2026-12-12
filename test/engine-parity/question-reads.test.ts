/**
 * Contract: the reads of pinned questions (src/core/questions/) are typed engine members that answer the same on every
 * engine that serves them.
 *  - The evidence facts of a refresh keep only the live, unexpired, unsuperseded facts about the named entities whose
 *    provenance page is not quarantined, deleted, a question, a synthesis or a pinned-question page; they come newest first,
 *    at most 30, and `hasNewQuestionFacts` is true only for an unexpired fact above the watermark (about the entity when named).
 *    Both are served on the Rust engine.
 *  - The page reads (candidate pages, the question page, the refresh clock, new pages above a generation, the locked evidence
 *    rows), the timeline and take reads, the evidence join and the published answers return or compare `pages.generation` or
 *    read pin and evidence records. The Rust store keeps neither, so each of those cases ends on the member's typed refusal
 *    there (rust-engine/members/*.ts names the class); they run to the end on PGLite and Postgres.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Regression: a member that drops the quarantine or question-page filter, the 30-row cut or the newest-first order would
 *    cite or hide different evidence on one engine and not another.
 *  - Why existing coverage misses it: test/recall-question.test.ts and test/pinned-questions-safety.test.ts run the whole
 *    command on the SQL engines; none compares a member's rows across engines.
 *  - Seam: none for the facts; pages, facts, timeline entries, takes and pins are written through typed members. The
 *    `question_evidence` rows the join and the locks read have no typed writer, so the SQL arms write them after the Rust arm
 *    has already stopped on the first refusing read.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const SRC = 'qsrc';
const page = (title: string, type: string, extra: Record<string, unknown> = {}, compiled_truth = `About ${title}.`) =>
  ({ type: type as never, title, compiled_truth, timeline: '', frontmatter: extra });
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

/** One source, an entity page, a person page, and the pages a fact can name as its provenance. */
async function seedPages(engine: BrainEngine, backend: Parameters<typeof createSource>[1]): Promise<void> {
  await createSource(engine, backend, SRC);
  const put = (slug: string, p: ReturnType<typeof page>) => engine.putPage(slug, p, { sourceId: SRC });
  await put('companies/acme-example', page('Acme', 'company'));
  await put('people/alice-example', page('Alice', 'person'));
  await put('notes/plain', page('Plain', 'note'));
  await put('notes/quarantined', page('Quarantined', 'note', { quarantine: { reason: 'parity' } }));
  await put('questions/q1', page('Q1', 'question'));
  await put('notes/synth', page('Synth', 'synthesis'));
  await put('notes/pin-page', page('Pin page', 'note', { pinned_question: true }));
  await put('notes/gone', page('Gone', 'note'));
}

describe('engine parity: pinned-question evidence facts', () => {
  parityTest('the evidence facts are the live eligible facts about the entities, newest first, at most 30; new facts count only above the watermark', {
    methods: ['putPage', 'insertFacts', 'expireFact', 'softDeletePage', 'listQuestionEvidenceFacts', 'hasNewQuestionFacts'],
  }, async (engine, backend) => {
    await seedPages(engine, backend);
    let row = 0;
    const fact = (text: string, entity: string, slug: string, over: Record<string, unknown> = {}) => ({
      fact: text, entity_slug: entity, visibility: 'world' as const, source: 'test', embedding: null, row_num: ++row, source_markdown_slug: slug,
      valid_from: day('2024-01-01'), ...over,
    });
    const ACME = 'companies/acme-example';
    const out = await engine.insertFacts([
      fact('older fact', ACME, 'notes/plain', { valid_from: day('2023-06-01') }),
      fact('newer fact', ACME, 'notes/plain', { valid_from: day('2025-03-01') }),
      fact('alice fact', 'people/alice-example', 'notes/plain'),
      fact('expired fact', ACME, 'notes/plain'),
      fact('superseded fact', ACME, 'notes/plain'),
      fact('lapsed fact', ACME, 'notes/plain', { valid_until: day('2020-01-01') }),
      fact('quarantined source fact', ACME, 'notes/quarantined'),
      fact('question source fact', ACME, 'questions/q1'),
      fact('synthesis source fact', ACME, 'notes/synth'),
      fact('pinned source fact', ACME, 'notes/pin-page'),
      fact('deleted source fact', ACME, 'notes/gone'),
      fact('undated fact', ACME, 'notes/plain', { valid_from: null }),
    ], { source_id: SRC });
    const [, , , expiredId, supersededId] = out.ids;
    await engine.expireFact(expiredId!);
    await engine.expireFact(supersededId!, { supersededBy: out.ids[1]! });
    await engine.softDeletePage('notes/gone', { sourceId: SRC });
    const texts = (rows: Awaited<ReturnType<BrainEngine['listQuestionEvidenceFacts']>>) => rows.map(r => r.fact);
    const acme = await engine.listQuestionEvidenceFacts(SRC, [ACME]);
    const both = await engine.listQuestionEvidenceFacts(SRC, [ACME, 'people/alice-example']);
    expect(await engine.listQuestionEvidenceFacts(SRC, [])).toEqual([]);
    expect(await engine.listQuestionEvidenceFacts('other-source', [ACME])).toEqual([]);
    const shape = acme.map(r => ({ entity: r.entity_slug, hash: r.hash, from: r.valid_from instanceof Date ? r.valid_from.toISOString() : r.valid_from, id: typeof r.id }));
    // The watermark: the id of the first fact; everything after it that is unexpired counts.
    const first = out.ids[0]!, last = out.ids[out.ids.length - 1]!;
    const fresh = [
      await engine.hasNewQuestionFacts(SRC, first, null), await engine.hasNewQuestionFacts(SRC, last, null),
      await engine.hasNewQuestionFacts(SRC, first, ACME), await engine.hasNewQuestionFacts(SRC, first, 'people/none'),
      await engine.hasNewQuestionFacts(SRC, expiredId! - 1, 'people/alice-example'), await engine.hasNewQuestionFacts('other-source', 0, null),
    ];
    expect(texts(acme)).not.toContain('quarantined source fact');
    expect(texts(acme)).not.toContain('question source fact');
    expect(texts(acme)).not.toContain('expired fact');
    expect(fresh.slice(0, 2)).toEqual([true, false]);
    return { acme: texts(acme), both: texts(both), shape, fresh };
  });

  parityTest('a fact list is cut at 30 rows, newest first', { methods: ['putPage', 'insertFacts', 'listQuestionEvidenceFacts'] }, async (engine, backend) => {
    await seedPages(engine, backend);
    const rows = Array.from({ length: 33 }, (_, i) => ({
      fact: `fact ${String(i).padStart(2, '0')}`, entity_slug: 'companies/acme-example', visibility: 'world' as const, source: 'test', embedding: null,
      row_num: i + 1, source_markdown_slug: 'notes/plain', valid_from: day('2024-01-01'),
    }));
    await engine.insertFacts(rows.map((r, i) => ({ ...r, valid_from: new Date(Date.UTC(2024, 0, 1 + i)) })), { source_id: SRC });
    const listed = (await engine.listQuestionEvidenceFacts(SRC, ['companies/acme-example'])).map(r => r.fact);
    expect(listed).toHaveLength(30);
    expect(listed[0]).toBe('fact 32');
    expect(listed[29]).toBe('fact 03');
    return listed;
  });
});

describe('engine parity: pinned-question page reads', () => {
  parityTest('candidate pages are the live inline pages named, quarantine excluded; the question page row, the clock and new pages follow the page generation', {
    methods: ['putPage', 'softDeletePage', 'listQuestionCandidatePages', 'readQuestionPageRow', 'readQuestionEvidenceClock', 'hasNewQuestionPages'],
  }, async (engine, backend) => {
    await seedPages(engine, backend);
    const slugs = ['companies/acme-example', 'notes/quarantined', 'notes/pin-page', 'notes/gone', 'notes/missing', 'questions/q1'];
    await engine.softDeletePage('notes/gone', { sourceId: SRC });
    const candidates = (await engine.listQuestionCandidatePages(SRC, slugs)).sort((a, b) => (a.slug < b.slug ? -1 : 1));
    expect(candidates.map(c => c.slug)).toEqual(['companies/acme-example', 'notes/pin-page', 'questions/q1']);
    const view = candidates.map(c => ({ slug: c.slug, source: c.source_id, type: c.type, marker: c.marker, shell: c.shell, body: c.compiled_truth, gen: typeof c.generation, rev: typeof c.revision }));
    const question = await engine.readQuestionPageRow(SRC, 'questions/q1');
    expect(await engine.readQuestionPageRow(SRC, 'notes/gone')).toBeNull();
    expect(await engine.readQuestionPageRow(SRC, 'questions/none')).toBeNull();
    const clock = await engine.readQuestionEvidenceClock(SRC);
    const top = Math.max(...candidates.map(c => c.generation));
    expect(clock.generation).toBeGreaterThanOrEqual(top);
    // Nothing is newer than the clock; everything is newer than generation 0, but a question or pinned-question page never counts.
    const news = [await engine.hasNewQuestionPages(SRC, clock.generation, null), await engine.hasNewQuestionPages(SRC, 0, null),
      await engine.hasNewQuestionPages(SRC, 0, 'people/'), await engine.hasNewQuestionPages(SRC, 0, 'questions/'), await engine.hasNewQuestionPages(SRC, 0, 'nothing/')];
    expect(news).toEqual([false, true, true, false, false]);
    return { view, question: question && { archived: question.archived, body: question.compiled_truth, storage: question.body_storage, gen: typeof question.generation }, clock: { fact_id: clock.fact_id, at: clock.at instanceof Date }, news };
  });

  parityTest('timeline entries and takes are listed newest first for eligible pages, and an evidence row is locked and reread as it stands', {
    methods: ['putPage', 'addTimelineEntry', 'addTakesBatch', 'readPageIdInSource', 'insertFacts', 'listQuestionEvidenceTimeline', 'listQuestionEvidenceTakes', 'lockQuestionEvidenceRows'],
  }, async (engine, backend) => {
    await seedPages(engine, backend);
    const id = async (slug: string) => Number(await engine.readPageIdInSource(slug, SRC));
    const acme = await id('companies/acme-example'), quarantined = await id('notes/quarantined');
    for (const [slug, date, summary] of [['companies/acme-example', '2024-01-05', 'opened'], ['companies/acme-example', '2024-03-09', 'grew'], ['notes/quarantined', '2024-04-01', 'hidden']] as const) {
      await engine.addTimelineEntry(slug, { date, summary, detail: `${summary} detail` }, { sourceId: SRC });
    }
    await engine.addTakesBatch([
      { page_id: acme, row_num: 1, claim: 'Acme will grow', kind: 'bet', holder: 'alice', weight: 0.7 },
      { page_id: acme, row_num: 2, claim: 'Acme will shrink', kind: 'bet', holder: 'bob', weight: 0.2, active: false },
      { page_id: quarantined, row_num: 1, claim: 'hidden take', kind: 'take', holder: 'carol' },
    ]);
    const timeline = await engine.listQuestionEvidenceTimeline([acme, quarantined]);
    const takes = await engine.listQuestionEvidenceTakes([acme, quarantined]);
    expect(timeline.map(t => t.summary)).toEqual(['grew', 'opened']);
    expect(takes.map(t => t.claim)).toEqual(['Acme will grow']);
    const locked = {
      page: await engine.lockQuestionEvidenceRows('page', [acme]),
      timeline: await engine.lockQuestionEvidenceRows('timeline', timeline.map(t => t.id)),
      take: await engine.lockQuestionEvidenceRows('take', takes.map(t => t.id)),
    };
    await engine.insertFacts([{ fact: 'locked fact', entity_slug: 'companies/acme-example', visibility: 'world', source: 'test', embedding: null, row_num: 1, source_markdown_slug: 'notes/plain', valid_from: day('2024-01-01') }], { source_id: SRC });
    const factId = (await engine.listQuestionEvidenceFacts(SRC, ['companies/acme-example']))[0]!.id;
    const fact = await engine.lockQuestionEvidenceRows('fact', [factId]);
    expect(await engine.lockQuestionEvidenceRows('take', [])).toEqual([]);
    // A page's knowledge revision is a fresh uuid on every engine: it compares by form.
    const norm = (rows: Array<Record<string, unknown>>) => rows.map(r => ({ ...r, id: typeof r.id, ...('revision' in r ? { revision: /^[0-9a-f-]{36}$/.test(String(r.revision)) } : {}) }));
    return {
      timeline: timeline.map(t => ({ summary: t.summary, detail: t.detail, slug: t.slug, hash: t.hash, date: String(t.date).slice(0, 10), gen: typeof t.generation })),
      takes: takes.map(t => ({ claim: t.claim, holder: t.holder, weight: t.weight, slug: t.slug, hash: t.hash })),
      locked: { page: norm(locked.page), timeline: norm(locked.timeline), take: norm(locked.take), fact: norm(fact) },
    };
  });
});

describe('engine parity: pinned-question evidence records', () => {
  parityTest('the evidence join and the published answers read one pin\'s answer revision and each cited row', {
    methods: ['putPage', 'insertPinnedQuestion', 'readPageIdInSource', 'listPublishedQuestionAnswers', 'listQuestionEvidenceJoin', 'executeRaw'],
  }, async (engine, backend) => {
    await seedPages(engine, backend);
    const pin = (await engine.insertPinnedQuestion({ sourceId: SRC, slug: 'questions/q1', question: 'What does Acme build?', scopeSlugPrefix: null, scopeEntity: 'companies/acme-example',
      state: 'active', inactiveReason: null, publishMode: 'publish', createdBy: 'cli' }))!;
    const acme = Number(await engine.readPageIdInSource('companies/acme-example', SRC));
    // The first read on the Rust engine stops on the typed refusal (it keeps no answer records); the SQL engines write the answer and its evidence.
    expect(await engine.listPublishedQuestionAnswers(SRC)).toEqual([]);
    await engine.executeRaw(`UPDATE pinned_questions SET answer = $2, answer_revision = 1, last_refresh_at = now() WHERE id = $1`,
      [pin.id, JSON.stringify([{ id: 's1', text: 'Acme builds widgets.' }])]);
    await engine.executeRaw(`INSERT INTO question_evidence (question_id, answer_revision, sentence_id, kind, source_id, page_id, page_slug, page_generation, page_revision, content_hash)
      VALUES ($1, 1, 's1', 'page', $2, $3, 'companies/acme-example', 1, NULL, 'h')`, [pin.id, SRC, acme]);
    const published = await engine.listPublishedQuestionAnswers(SRC);
    const join = await engine.listQuestionEvidenceJoin(Number(pin.id), 1);
    expect(await engine.listQuestionEvidenceJoin(Number(pin.id), 2)).toEqual([]);
    expect(published).toHaveLength(1);
    expect(join).toHaveLength(1);
    return {
      published: published.map(p => ({ answer: p.answer, cited: p.cited.length, at: p.published_at instanceof Date })),
      join: join.map(j => ({ sentence: j.sentence_id, kind: j.kind, slug: j.page_slug, body: j.p_body_hash, shell: j.p_shell, deleted: j.p_deleted, archived: j.p_source_archived })),
    };
  });
});
