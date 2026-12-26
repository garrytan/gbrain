/**
 * What the timeline judge reads of a page.
 *
 * Protects: the judge reads the page's own text without its facts and takes tables, as fact extraction does, on the
 * cycle and on a direct run; a change to those tables alone doesn't pay for another call; whether earlier events are
 * replaced depends on that text alone, not on the tables' length.
 * Fails when: a row of either table reaches the judge, the text around the tables doesn't, an old event outlives a judge
 * that read all of the page's own text, or an event goes whose text the judge couldn't read.
 * Seams: injected judge that writes one event from every line it is given. PGLite in the unit lane; the e2e wrapper
 * reruns every case on Postgres.
 */
import { describe, expect, test } from 'bun:test';
import { runPhaseChronicle } from '../src/core/cycle/chronicle.ts';
import { chronicleJudgeContext, JUDGE_BODY_CHARS, runChronicleExtract, type ChronicleJudgeInput } from '../src/core/chronicle/extract-events.ts';
import { renderFactsTable, FACTS_FENCE_BEGIN } from '../src/core/facts-fence.ts';
import { renderTakesFence, TAKES_FENCE_BEGIN } from '../src/core/takes-fence.ts';
import { operationsByName } from '../src/core/operations.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase } from './helpers/test-backends.ts';

const databaseUrl = process.env.GBRAIN_TEST_BACKEND === 'postgres' ? requirePostgresTestDatabase() : undefined;
const brain = (run: (b: ManagedBrain) => Promise<void>) => managedBrain(run, { databaseUrl });

const DAY = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
const MEETING = 'meetings/pilot';
const BEFORE = 'Alice and Bob walked the launch plan and agreed on the next steps for the beta.';
const AFTER = 'Carol closed the meeting with the open questions.';
const ROWS = ['amber-otter', 'violet-lynx', 'copper-finch'];

const facts = (claims: string[]) => renderFactsTable(claims.map((claim, i) => ({ rowNum: i + 1, claim, kind: 'fact', confidence: 1, visibility: i % 2 ? 'private' : 'world', notability: 'medium',
  source: 'test', active: true })));
const takes = (claim: string) => renderTakesFence([{ rowNum: 1, claim, kind: 'take', holder: 'people/alice-example', weight: 0.8, source: 'test', active: true }]);
const body = (rows = ROWS) => `${BEFORE}\n\n## Facts\n\n${facts(rows.slice(0, 2))}\n\n## Takes\n\n${takes(rows[2]!)}\n\n## Closing\n\n${AFTER}`;

const revision = async (b: ManagedBrain) => (await b.engine.readPageSnapshot(MEETING, { sourceId: 'default' }))?.revision;
async function writeBody(b: ManagedBrain, text: string): Promise<void> {
  await b.engine.setConfig('chronicle.auto_settle_seconds', '0');
  const expected_revision = await revision(b);
  await operationsByName.put_page!.handler(b.ctx, { slug: MEETING, content: `---\ntype: meeting\ntitle: Pilot review\ndate: ${DAY}\n---\n\n${text}\n`, ...(expected_revision ? { expected_revision } : {}) });
  await b.engine.executeRaw("UPDATE chronicle_page_state SET next_attempt_at=now()-interval '1 second', decided_at=now()-interval '1 hour' WHERE next_attempt_at IS NOT NULL");
}
async function write(b: ManagedBrain, rows = ROWS): Promise<void> {
  await writeBody(b, body(rows));
  const stored = (await b.engine.getPage(MEETING, { sourceId: 'default' }))!.compiled_truth;
  for (const row of rows) expect(stored).toContain(row);
}
/** Keeps what it is given and writes one event from every line of it. */
function echo() {
  const read: ChronicleJudgeInput[] = [];
  return { read, judge: async (input: ChronicleJudgeInput) => {
    read.push(input);
    return { events: input.body.split('\n').filter(line => /[a-z]/i.test(line)).map(what => ({ when: DAY, who: ['people/alice-example'], what, kind: 'meeting' })) };
  } };
}
const events = async (b: ManagedBrain) => (await b.engine.executeRaw<{ text: string }>("SELECT compiled_truth || frontmatter::text AS text FROM pages WHERE type='event' AND deleted_at IS NULL")).map(r => r.text);

function expectOwnText(input: ChronicleJudgeInput): void {
  expect(input.body).toContain(BEFORE);
  expect(input.body).toContain(AFTER);
  expect(input.body).not.toContain(FACTS_FENCE_BEGIN);
  expect(input.body).not.toContain(TAKES_FENCE_BEGIN);
  for (const row of ROWS) expect(JSON.stringify(input)).not.toContain(row);
}

describe('the timeline judge reads a page without its facts and takes tables', () => {
  test('on the cycle', () => brain(async b => {
    await write(b);
    const { read, judge } = echo();
    await runPhaseChronicle(b.engine, { judge });
    expect(read).toHaveLength(1);
    expectOwnText(read[0]!);
    const written = (await events(b)).join('\n');
    expect(written).toContain(AFTER);
    for (const row of ROWS) expect(written).not.toContain(row);
  }), 120_000);

  test('on a direct run', () => brain(async b => {
    await write(b);
    const { read, judge } = echo();
    await runChronicleExtract(b.engine, { slug: MEETING, sourceId: 'default', judge });
    expect(read).toHaveLength(1);
    expectOwnText(read[0]!);
  }), 120_000);

  test('and is not asked again when only a table changed', () => brain(async b => {
    await write(b);
    const { read, judge } = echo();
    await runPhaseChronicle(b.engine, { judge });
    await write(b, ['amber-otter', 'violet-lynx', 'silver-crane']);
    await runPhaseChronicle(b.engine, { judge });
    expect(read).toHaveLength(1);
  }), 120_000);

  test('a long table does not keep an earlier event alive', () => brain(async b => {
    const long = `${BEFORE}\n\n## Facts\n\n${facts(Array.from({ length: 200 }, (_, i) => `amber-otter crate ${i} was counted in the storage hall and labelled`))}\n\n## Closing\n\n`;
    expect(long.length).toBeGreaterThan(JUDGE_BODY_CHARS);
    const { judge } = echo();
    await writeBody(b, `${long}${AFTER}`);
    await runPhaseChronicle(b.engine, { judge });
    expect((await events(b)).join('\n')).toContain(AFTER);
    await writeBody(b, `${long}Dave closed the meeting instead.`);
    await runPhaseChronicle(b.engine, { judge });
    const after = (await events(b)).join('\n');
    expect(after).toContain('Dave closed the meeting instead.');
    expect(after).not.toContain(AFTER);
  }), 120_000);

  for (const [name, run] of [
    ['the cycle', (b: ManagedBrain, judge: ReturnType<typeof echo>['judge']) => runPhaseChronicle(b.engine, { judge })],
    ['a direct run', (b: ManagedBrain, judge: ReturnType<typeof echo>['judge']) => runChronicleExtract(b.engine, { slug: MEETING, sourceId: 'default', judge })],
  ] as const) {
    test(`an event stays when a quoted table marker hides its text from the judge, on ${name}`, () => brain(async b => {
      const { judge } = echo();
      await writeBody(b, `${BEFORE}\n\n${AFTER}`);
      await run(b, judge);
      expect((await events(b)).join('\n')).toContain(AFTER);
      await writeBody(b, `${BEFORE}\n\nThe page format starts a table with \`${FACTS_FENCE_BEGIN}\` as its first line.\n\n${AFTER}`);
      await run(b, judge);
      expect((await events(b)).join('\n')).toContain(AFTER);
    }), 120_000);
  }

  test('an event somebody made private stays private when its page is read again', () => brain(async b => {
    const { judge } = echo();
    await writeBody(b, `${BEFORE}\n\n${AFTER}`);
    await runPhaseChronicle(b.engine, { judge });
    const find = async () => (await b.engine.executeRaw<{ slug: string; visibility: string }>(
      "SELECT slug, frontmatter->>'visibility' AS visibility FROM pages WHERE type='event' AND deleted_at IS NULL AND compiled_truth LIKE $1", [`${AFTER}%`]));
    const [event] = await find();
    expect(event!.visibility).toBe('world');
    const saved = (await b.engine.readPageSnapshot(event!.slug, { sourceId: 'default' }))!;
    await operationsByName.put_page!.handler(b.ctx, { slug: event!.slug, expected_revision: saved.revision,
      content: serializePageToMarkdown({ ...saved.page, frontmatter: { ...saved.page.frontmatter, visibility: 'private' } }, saved.tags) });
    for (const line of ['Dave joined for the last part.', 'Erin joined for the last part.', 'Frank joined for the last part.']) {
      await writeBody(b, `${BEFORE}\n\n${line}\n\n${AFTER}`);
      await runPhaseChronicle(b.engine, { judge });
      expect((await events(b)).join('\n')).toContain(line);
      expect(await find()).toEqual([{ slug: event!.slug, visibility: 'private' }]);
      await runChronicleExtract(b.engine, { slug: MEETING, sourceId: 'default', judge });
      expect(await find()).toEqual([{ slug: event!.slug, visibility: 'private' }]);
    }
  }), 120_000);

  test('also when the text was cut inside a table', () => {
    const cut = body().slice(0, body().indexOf(ROWS[1]!) + 4);
    const { input } = chronicleJudgeContext({ slug: MEETING, type: 'meeting', title: 'Pilot review', compiled_truth: cut });
    expect(input.body).toContain(BEFORE);
    for (const text of [ROWS[0]!, ROWS[1]!.slice(0, 4)]) expect(input.body).not.toContain(text);
  });
});
