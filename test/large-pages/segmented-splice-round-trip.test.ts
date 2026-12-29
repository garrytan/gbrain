/**
 * #12500: append_page and edit_page splice into a page stored in segments (over 1 MiB) without parsing it. What they
 * store must be what the page's own canonical file parses to, or every later write refuses with `source_changed` over a
 * file nobody but gbrain touched.
 *
 * Fails when: a splice leaves whitespace at a region's edge, or adds a line that splits the page at its timeline.
 * PGLite; Postgres too when DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { operationsByName } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { materializeSegmentedBody } from '../../src/core/page-body/ingest.ts';
import { parseMarkdown } from '../../src/core/markdown.ts';
import { appendProbe } from '../../src/core/persistence/page-append.ts';
import { managedBrain } from '../helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from '../helpers/test-backends.ts';

const SLUG = 'notes/meeting-log';
const PARAGRAPHS = Array.from({ length: 24_000 }, (_, i) => `Paragraph ${i} of the meeting log with acme-example.`);
const TRUTH = PARAGRAPHS.join('\n\n');
const MIDDLE = PARAGRAPHS[12_000]!;
const LAST = PARAGRAPHS.at(-1)!;
const HISTORY = '## History\n\n- **2024-01-01** | board — Founded';
const page = (timeline = '') => `---\ntitle: Meeting log\ntype: note\n---\n\n${TRUTH}\n${timeline ? `\n<!-- timeline -->\n\n${timeline}\n` : ''}`;

const op = (ctx: OperationContext, name: string, params: Record<string, unknown>) =>
  operationsByName[name]!.handler(ctx, { request_id: randomUUID(), wait_ms: 30_000, ...params });
const codeOf = async (write: Promise<unknown>) => write.then(() => 'ok', error => (error as { code?: string }).code ?? String(error));
const row = async (engine: BrainEngine) => (await engine.executeRaw<{ id: number; storage: string; revision: string }>(
  'SELECT id, body_storage AS storage, knowledge_revision::text AS revision FROM pages WHERE slug=$1', [SLUG]))[0]!;

type Write = (ctx: OperationContext, revision: string) => Promise<unknown>;
const append = (text: string, extra: Record<string, unknown> = {}): Write => ctx => op(ctx, 'append_page', { slug: SLUG, text, ...extra });
const edit = (old_text: string, new_text: string): Write => (ctx, revision) =>
  op(ctx, 'edit_page', { slug: SLUG, expected_revision: revision, edits: [{ old_text, new_text }] });

const CASES: Array<{ name: string; write: Write; timeline?: string }> = [
  { name: 'append ending with a newline', write: append('Meeting closed at noon.\n') },
  { name: 'append ending with blank lines and spaces', write: append('Meeting closed at noon.\n\n  \n') },
  { name: 'append to the timeline ending with a newline', write: append('- **2024-02-01** | board — Met\n'), timeline: '- **2024-01-01** | board — Founded' },
  { name: 'append holding a rule before a History heading', write: append(`\n---\n\n${HISTORY}`) },
  { name: 'append of a History heading below a rule an earlier append ended with', write: async (ctx, revision) => {
    await append('Closed.\n\n---')(ctx, revision); await append(`\n${HISTORY}`)(ctx, revision);
  } },
  { name: 'edit deleting the last paragraph', write: edit(LAST, '') },
  { name: 'edit deleting the first paragraph', write: edit(PARAGRAPHS[0]!, '') },
  { name: 'edit ending the text with a newline', write: edit(LAST, `${LAST}\n`) },
  { name: 'edit inserting a rule before a History heading', write: edit(MIDDLE, `${MIDDLE}\n\n---\n\n${HISTORY}`) },
  { name: 'edit inserting a timeline sentinel', write: edit(MIDDLE, `${MIDDLE}\n\n<!-- timeline -->\n\n- **2024-01-01** | board — Founded`) },
  { name: 'append with no newline at the end (control)', write: append('Meeting closed at noon.') },
  { name: 'edit in the middle of the text (control)', write: edit(MIDDLE, 'Paragraph twelve thousand, rewritten.') },
];

const STUCK: Array<{ name: string; write: Write; keeps: string }> = [
  { name: 'text ending with a newline', write: append('Meeting closed at noon.\n'), keeps: 'Meeting closed at noon.' },
  { name: 'text starting with blank lines', write: edit(PARAGRAPHS[0]!, ''), keeps: LAST },
  { name: 'a rule before a History heading in the text', write: append(`\n---\n\n${HISTORY}`), keeps: HISTORY },
];

const body = async (engine: BrainEngine) => {
  const { id, storage } = await row(engine);
  expect(storage).toBe('segmented');
  return materializeSegmentedBody(engine, id, 'default');
};
/** The stored text is what importing the page's own file would store. Compared as booleans: a diff of two such pages is unreadable. */
async function expectStoredAsParsed(engine: BrainEngine, root: string): Promise<void> {
  const stored = await body(engine), parsed = parseMarkdown(readFileSync(join(root, `${SLUG}.md`), 'utf8'), SLUG);
  expect({ truth: stored.compiled_truth === parsed.compiled_truth, timeline: stored.timeline === parsed.timeline }).toEqual({ truth: true, timeline: true });
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  describe(`a write into a page stored in segments leaves it writable (${backend})`, () => {
    for (const c of CASES) {
      test(c.name, async () => {
        await managedBrain(async ({ engine, ctx, root }) => {
          await op(ctx, 'put_page', { slug: SLUG, content: page(c.timeline) });
          const before = await row(engine);
          expect(before.storage).toBe('segmented');
          expect(await codeOf(c.write(ctx, before.revision))).toBe('ok');
          await expectStoredAsParsed(engine, root);
          expect({
            tag: await codeOf(op(ctx, 'add_tag', { slug: SLUG, tag: 'reviewed' })),
            append: await codeOf(op(ctx, 'append_page', { slug: SLUG, text: 'More notes.' })),
            timeline: await codeOf(op(ctx, 'add_timeline_entry', { slug: SLUG, date: '2024-03-01', summary: 'Board met' })),
          }).toEqual({ tag: 'ok', append: 'ok', timeline: 'ok' });
          await expectStoredAsParsed(engine, root);
        }, { databaseUrl });
      }, 300_000);
    }

    for (const stuck of STUCK) {
      test(`a page an older release left stuck takes writes again: ${stuck.name}`, async () => {
        await managedBrain(async ({ engine, ctx, root }) => {
          await op(ctx, 'put_page', { slug: SLUG, content: page() });
          appendProbe.unchecked = true;
          try { expect(await codeOf(stuck.write(ctx, (await row(engine)).revision))).toBe('ok'); } finally { appendProbe.unchecked = false; }
          const stored = await body(engine), parsed = parseMarkdown(readFileSync(join(root, `${SLUG}.md`), 'utf8'), SLUG);
          expect(stored.compiled_truth === parsed.compiled_truth && stored.timeline === parsed.timeline).toBe(false);
          expect(await codeOf(op(ctx, 'add_tag', { slug: SLUG, tag: 'reviewed' }))).toBe('ok');
          expect(await codeOf(op(ctx, 'append_page', { slug: SLUG, text: 'More notes.' }))).toBe('ok');
          await expectStoredAsParsed(engine, root);
          const healed = await body(engine);
          for (const text of [PARAGRAPHS[1]!, MIDDLE, 'More notes.', stuck.keeps]) expect(`${healed.compiled_truth}\n${healed.timeline}`.includes(text)).toBe(true);
        }, { databaseUrl });
      }, 300_000);
    }

    test('a title line deleted by hand, so that the heading names the page, still refuses', async () => {
      await managedBrain(async ({ engine, ctx, root }) => {
        const named = parseMarkdown('Text.', SLUG).title;
        await op(ctx, 'put_page', { slug: SLUG, content: page().replace('title: Meeting log', `title: ${named}`).replace(PARAGRAPHS[0]!, `# Board meetings\n\n${PARAGRAPHS[0]}`) });
        const file = join(root, `${SLUG}.md`), own = readFileSync(file, 'utf8'), edited = own.replace(`title: ${named}\n`, '');
        expect(edited === own).toBe(false);
        expect(parseMarkdown(edited, SLUG).title).toBe('Board meetings');
        writeFileSync(file, edited);
        expect(await codeOf(op(ctx, 'add_tag', { slug: SLUG, tag: 'reviewed' }))).toBe('source_changed');
        expect(readFileSync(file, 'utf8') === edited).toBe(true);
        expect((await row(engine)).storage).toBe('segmented');
      }, { databaseUrl });
    }, 300_000);

    test('a real local edit of a stuck page still refuses, and the edit stays', async () => {
      await managedBrain(async ({ engine, ctx, root }) => {
        await op(ctx, 'put_page', { slug: SLUG, content: page() });
        appendProbe.unchecked = true;
        try { await append('Closed.\n')(ctx, ''); } finally { appendProbe.unchecked = false; }
        const file = join(root, `${SLUG}.md`), own = readFileSync(file, 'utf8');
        for (const edited of [own.replace(MIDDLE, `${MIDDLE} By hand.`), own.replace('\n---\n\n', '\n---\n\nA line by hand.\n\n'),
          own.replace('\n---\n\n', '\n---\n\n<!-- timeline -->\n\n'), `${own}By hand.\n`, own.replace('title: Meeting log', 'title: Renamed by hand')]) {
          expect(edited === own).toBe(false);
          writeFileSync(file, edited);
          expect(await codeOf(op(ctx, 'add_tag', { slug: SLUG, tag: 'reviewed' }))).toBe('source_changed');
          expect(readFileSync(file, 'utf8') === edited).toBe(true);
        }
        writeFileSync(file, own);
        expect(await codeOf(op(ctx, 'add_tag', { slug: SLUG, tag: 'reviewed' }))).toBe('ok');
      }, { databaseUrl });
    }, 300_000);
  });
}
