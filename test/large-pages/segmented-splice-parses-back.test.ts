/**
 * append_page and edit_page on a page over 1 MiB (stored in segments) of a managed brain splice bytes into the stored
 * regions instead of re-parsing the page. The next write checks the page's canonical file against the stored segments
 * through put_page's parse (segmentedFileMatches), which trims each region at both ends and splits the page at its first
 * timeline sentinel line.
 *
 * 1. Protects: an append ending with a newline (or blank lines), an append holding a `---` before a `## History`
 *    heading, an edit that deletes the first or the last paragraph, an edit that ends the text with a newline and an
 *    edit that inserts a `---` + `## History` pair or a `<!-- timeline -->` line all leave the page as that parse gives
 *    it back, so the next writes (a tag, an append) land instead of refusing with source_changed ("The canonical file
 *    contains an uncoordinated local edit.").
 * 2. Fails when: a segmented splice stores bytes that put_page's parse of the page's own file would store differently.
 * 3. Runs on PGLite, and on Postgres when DATABASE_URL is set. Synthetic data only.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { operationsByName } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { managedBrain } from '../helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from '../helpers/test-backends.ts';

const SLUG = 'notes/meeting-log-example';
const N = 24_000;
const para = (i: number) => `Paragraph ${i} of the meeting log with acme-example.`;
const PARAS = Array.from({ length: N }, (_, i) => para(i));
/** About 1.3 MB, so the page is stored in segments. */
const BIG = `---\ntitle: Meeting log\ntype: note\n---\n\n${PARAS.join('\n\n')}\n`;
const TEXT = PARAS.join('\n\n');
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const HISTORY = '## History\n\nThe company started in a garage.';

const op = (ctx: OperationContext, name: string, params: Record<string, unknown>) =>
  operationsByName[name]!.handler(ctx, { request_id: randomUUID(), ...params }) as Promise<Record<string, unknown>>;
async function codeOf(p: Promise<unknown>): Promise<string> {
  try { await p; return 'ok'; } catch (error) { return String((error as { code?: unknown }).code ?? (error as Error).message); }
}
async function regions(engine: BrainEngine): Promise<{ truth: number; timeline: number }> {
  const [row] = await engine.executeRaw<{ body_bytes: unknown; truth_bytes: unknown; body_storage: string; knowledge_revision: string }>(
    'SELECT body_bytes, truth_bytes FROM pages WHERE slug=$1', [SLUG]);
  return { truth: Number(row!.truth_bytes), timeline: Number(row!.body_bytes) - Number(row!.truth_bytes) };
}

/** Each case: one write, then the stored text and timeline that put_page's parse of the same page gives. */
const CASES: Array<{ label: string; write: (ctx: OperationContext, revision: string) => Promise<unknown>; truth: string; timeline: string }> = [
  { label: 'append ending with a newline', write: ctx => op(ctx, 'append_page', { slug: SLUG, text: 'Meeting closed at noon.\n' }),
    truth: `${TEXT}\nMeeting closed at noon.`, timeline: '' },
  { label: 'append ending with blank lines and spaces', write: ctx => op(ctx, 'append_page', { slug: SLUG, text: 'Meeting closed at noon.\n\n  \n' }),
    truth: `${TEXT}\nMeeting closed at noon.`, timeline: '' },
  { label: 'append holding a `---` before a `## History` heading', write: ctx => op(ctx, 'append_page', { slug: SLUG, text: `\n---\n\n${HISTORY}` }),
    truth: TEXT, timeline: HISTORY },
  { label: 'edit deleting the last paragraph', write: (ctx, revision) => op(ctx, 'edit_page', { slug: SLUG, expected_revision: revision,
    edits: [{ old_text: para(N - 1), new_text: '' }] }), truth: PARAS.slice(0, -1).join('\n\n'), timeline: '' },
  { label: 'edit deleting the first paragraph', write: (ctx, revision) => op(ctx, 'edit_page', { slug: SLUG, expected_revision: revision,
    edits: [{ old_text: para(0), new_text: '' }] }), truth: PARAS.slice(1).join('\n\n'), timeline: '' },
  { label: 'edit ending the text with a newline', write: (ctx, revision) => op(ctx, 'edit_page', { slug: SLUG, expected_revision: revision,
    edits: [{ old_text: para(N - 1), new_text: `${para(N - 1)}\n` }] }), truth: TEXT, timeline: '' },
  { label: 'edit inserting a `---` before a `## History` heading', write: (ctx, revision) => op(ctx, 'edit_page', { slug: SLUG, expected_revision: revision,
    edits: [{ old_text: para(12_000), new_text: `${para(12_000)}\n\n---\n\n${HISTORY}` }] }),
    truth: PARAS.slice(0, 12_001).join('\n\n'), timeline: `${HISTORY}\n\n${PARAS.slice(12_001).join('\n\n')}` },
  { label: 'edit inserting a `<!-- timeline -->` line', write: (ctx, revision) => op(ctx, 'edit_page', { slug: SLUG, expected_revision: revision,
    edits: [{ old_text: para(12_000), new_text: `${para(12_000)}\n\n<!-- timeline -->\n\n- **2024-01-01** | board — founded` }] }),
    truth: PARAS.slice(0, 12_001).join('\n\n'), timeline: `- **2024-01-01** | board — founded\n\n${PARAS.slice(12_001).join('\n\n')}` },
  { label: 'append with no newline at the end (control)', write: ctx => op(ctx, 'append_page', { slug: SLUG, text: 'Meeting closed at noon.' }),
    truth: `${TEXT}\nMeeting closed at noon.`, timeline: '' },
  { label: 'edit in the middle of the text (control)', write: (ctx, revision) => op(ctx, 'edit_page', { slug: SLUG, expected_revision: revision,
    edits: [{ old_text: para(12_000), new_text: 'Paragraph twelve thousand, rewritten.' }] }),
    truth: [...PARAS.slice(0, 12_000), 'Paragraph twelve thousand, rewritten.', ...PARAS.slice(12_001)].join('\n\n'), timeline: '' },
];

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  describe(`a write spliced into a segmented page of a managed brain (${backend})`, () => {
    for (const c of CASES) {
      test(`${c.label}: the page is stored as its file parses back, and the next writes land`, async () => {
        await managedBrain(async ({ engine, ctx }) => {
          await op(ctx, 'put_page', { slug: SLUG, content: BIG });
          const [page] = await engine.executeRaw<{ body_storage: string; revision: string }>('SELECT body_storage, knowledge_revision::text AS revision FROM pages WHERE slug=$1', [SLUG]);
          expect(page?.body_storage).toBe('segmented');
          expect(await codeOf(c.write(ctx, page!.revision))).toBe('ok');
          expect(await regions(engine)).toEqual({ truth: bytes(c.truth), timeline: bytes(c.timeline) });
          expect(await codeOf(op(ctx, 'add_tag', { slug: SLUG, tag: 'reviewed' }))).toBe('ok');
          expect(await codeOf(op(ctx, 'append_page', { slug: SLUG, text: 'More notes.' }))).toBe('ok');
          expect(await codeOf(op(ctx, 'add_tag', { slug: SLUG, tag: 'second' }))).toBe('ok');
        }, { databaseUrl });
      }, 300_000);
    }
  });
}
