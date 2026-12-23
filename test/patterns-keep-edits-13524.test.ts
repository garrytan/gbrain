/**
 * #13524: on a managed brain the `patterns` child stages its put_page and the phase publishes the text afterwards, on a later
 * run when this one stops first (src/core/minions/tools/staged-put-page.ts, src/core/cycle/patterns.ts).
 *
 * Protects: a staged text replaces only the revision the model read. Staging refuses an existing page sent without its
 * revision or with an old one, as put_page does. A page the user changed or deleted after the model read it, or after an
 * earlier run published it, stays as it is and `kept_edited` names it. A new page, a page at the revision that was read, and
 * a repeated run over the child's own text still publish without another model call.
 * Seams: the chat transport stub and the subagent tool-execution ledger, on a managed brain per engine. Synthetic content only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { configureGateway, resetGateway, __setChatTransportForTests, type ChatResult } from '../src/core/ai/gateway.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { runPhasePatterns } from '../src/core/cycle/patterns.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { buildBrainTools } from '../src/core/minions/tools/brain-allowlist.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const MODEL = 'anthropic:claude-sonnet-4-6';
const PREFIX = 'wiki/personal/patterns';
const PATTERN = `${PREFIX}/walk-first`;
const REFLECTIONS = [1, 2, 3].map(i => `wiki/personal/reflections/week-${i}`);
const MINE = 'Alice Example told me this in March.';
const FOUND = `Three weeks in a row you wrote "walk first" (${REFLECTIONS.map(slug => `[[${slug}]]`).join(', ')}).`;
const EDIT = 'Added by hand: "it also helped at Acme Example".';
const page = (body: string) => `---\ntitle: Walk first\ntype: note\n---\n${body}\n`;
const setup = ({ root }: { root: string }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); };

const stored = ({ engine }: ManagedBrain) => engine.readPageSnapshot(PATTERN, { sourceId: 'default', includeDeleted: true });
const text = async (b: ManagedBrain) => (await stored(b))!.page.compiled_truth;
const revision = async (b: ManagedBrain) => (await stored(b))!.revision;
const mutate = (b: ManagedBrain, operation: 'put_page' | 'delete_page', params: Record<string, unknown>) =>
  submitPageMutation(b.ctx, { operation, params: { request_id: randomUUID(), ...params } });
const put = (b: ManagedBrain, slug: string, content: string, expected?: string) => mutate(b, 'put_page', { slug, content, ...(expected ? { expected_revision: expected } : {}) });
/** The user adds a line to the page as it is stored. */
async function edit(b: ManagedBrain): Promise<string> {
  const { page: now, tags, revision: read } = (await stored(b))!;
  await put(b, PATTERN, serializePageToMarkdown({ ...now, compiled_truth: `${now.compiled_truth}\n\n${EDIT}` }, tags), read);
  return revision(b);
}

const usage = { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 };
const say = (blocks: ChatResult['blocks'], stopReason: ChatResult['stopReason']): ChatResult => ({ text: '', blocks, stopReason, model: MODEL, providerId: 'anthropic', usage });
const write = (input: Record<string, unknown>) => say([{ type: 'tool-call', toolCallId: `write-${randomUUID()}`, toolName: 'brain_put_page', input: { slug: PATTERN, ...input } }], 'tool_calls');
const finish = () => say([{ type: 'text', text: 'Done.' }], 'end');
/** The model makes `turns` in order, then finishes; returns how often it was called. */
function model(...turns: Array<(messages: string) => ChatResult | Promise<ChatResult>>): () => number {
  let calls = 0;
  __setChatTransportForTests(async request => (await turns[calls++]?.(JSON.stringify((request as { messages: unknown }).messages))) ?? finish());
  return () => calls;
}

async function reflect(b: ManagedBrain, own?: string): Promise<void> {
  for (const [i, slug] of REFLECTIONS.entries()) await put(b, slug, page(`Week ${i}: I keep telling myself "walk first".`));
  if (own) await put(b, PATTERN, page(own));
  await settleManagedGitEffects(b.engine);
  for (const [key, value] of Object.entries({ 'dream.patterns.enabled': 'true', 'models.dream.patterns': MODEL, 'agent.use_gateway_loop': 'true' })) await b.engine.setConfig(key, value);
}
/** One run of the phase. `stopped` ends it once the child has completed, before anything is published. */
function run(b: ManagedBrain, stopped = false, cycleDate = '2026-02-03') {
  const stop = new AbortController();
  return withEnv({ ANTHROPIC_API_KEY: 'sk-test-patterns-13524' }, () => runPhasePatterns(b.engine, { brainDir: b.root, sourceId: 'default', dryRun: false, once: true, cycleDate,
    ...(stopped ? { signal: stop.signal, yieldDuringPhase: async () => {
      const [job] = await b.engine.executeRaw<{ status: string }>("SELECT status FROM minion_jobs WHERE name = 'subagent' ORDER BY id DESC LIMIT 1");
      if (job?.status === 'completed') stop.abort();
    } } : {}) }));
}

beforeAll(() => { configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} }); });
afterAll(() => { __setChatTransportForTests(null); resetGateway(); });

for (const backend of testBackends()) describe(`[${backend}] patterns keep what the user wrote`, () => {
  const brain = (body: (b: ManagedBrain) => Promise<void>) => managedBrain(body, { databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined, setup });

  test('staging takes a new page and the revision that was read, and refuses a page sent without its revision or with an old one', () => brain(async b => {
    const tool = buildBrainTools({ engine: b.engine, config: { engine: b.engine.kind } as GBrainConfig, subagentId: 1, sourceId: 'default', allowedSlugPrefixes: [`${PREFIX}/*`], stageWrites: true })
      .find(t => t.name === 'brain_put_page')!;
    const stage = (input: Record<string, unknown>) => tool.execute({ slug: PATTERN, content: page(FOUND), ...input }, { engine: b.engine, jobId: 1, remote: true });
    expect(await stage({})).toEqual({ status: 'staged', slug: PATTERN, source_id: 'default' });
    await put(b, PATTERN, page(MINE));
    const read = await revision(b);
    await expect(stage({})).rejects.toMatchObject({ code: 'revision_required' });
    expect(await stage({ expected_revision: read })).toMatchObject({ status: 'staged', replaces: read });
    await edit(b);
    await expect(stage({ expected_revision: read })).rejects.toMatchObject({ code: 'revision_conflict' });
  }), 120_000);

  test('a model that rewrites a page without reading it is told so and can write both texts', () => brain(async b => {
    await reflect(b, MINE);
    let told = '';
    model(() => write({ content: page(FOUND) }), async messages => { told = messages; return write({ content: page(`${MINE}\n\n${FOUND}`), expected_revision: await revision(b) }); });
    expect((await run(b)).details).toMatchObject({ patterns_written: 1 });
    expect(told).toContain('an expected revision is required');
    expect(await text(b)).toContain(MINE);
    expect(await text(b)).toContain('Three weeks in a row');
  }), 180_000);

  test('a run that stopped before publishing is taken up again: an unchanged page is written, without another model call', () => brain(async b => {
    await reflect(b, MINE);
    const calls = model(async () => write({ content: page(`${MINE}\n\n${FOUND}`), expected_revision: await revision(b) }));
    await run(b, true);
    expect(await text(b)).not.toContain('Three weeks in a row');
    const next = await run(b);
    expect(next.details).toMatchObject({ patterns_written: 1 });
    expect(next.details.kept_edited).toBeUndefined();
    expect(calls()).toBe(2);
    expect(await text(b)).toContain('Three weeks in a row');
  }), 180_000);

  for (const generated of [false, true]) test(`a page edited after a stopped run stays as it is and is named (${generated ? 'an earlier run wrote it and left its quotes unchecked' : 'the user wrote it'})`, () => brain(async b => {
    await reflect(b, MINE);
    if (generated) await put(b, PATTERN, page(MINE).replace('type: note', 'type: note\ndream_generated: true'), await revision(b));
    model(async () => write({ content: page(`${MINE}\n\n${FOUND}`), expected_revision: await revision(b) }));
    await run(b, true);
    const mine = await edit(b);
    const next = await run(b);
    expect({ status: next.status, kept: next.details.kept_edited, written: next.details.patterns_written }).toEqual({ status: 'ok', kept: [PATTERN], written: 0 });
    expect(await revision(b)).toBe(mine);
  }), 180_000);

  test('text staged by a version that recorded no revision never replaces an existing page', () => brain(async b => {
    await reflect(b, MINE);
    model(async () => write({ content: page(FOUND), expected_revision: await revision(b) }));
    await run(b, true);
    await b.engine.executeRaw("UPDATE subagent_tool_executions SET output = output - 'replaces', input = input - 'expected_revision'");
    const mine = await revision(b);
    expect((await run(b)).details.kept_edited).toEqual([PATTERN]);
    expect(await revision(b)).toBe(mine);
  }), 180_000);

  for (const own of [undefined, MINE]) test(`a repeated run publishes its own text again, and an edit or a deletion made since stays (${own ? 'existing' : 'new'} page)`, () => brain(async b => {
    await reflect(b, own);
    const calls = model(async () => write({ content: page(FOUND), ...(own ? { expected_revision: await revision(b) } : {}) }));
    expect((await run(b)).details).toMatchObject({ patterns_written: 1 });
    for (const cycleDate of ['2026-02-04', '2026-02-05']) {
      const again = await run(b, false, cycleDate);
      expect(again.details).toMatchObject({ patterns_written: 1 });
      expect(again.details.kept_edited).toBeUndefined();
    }
    const mine = await edit(b);
    expect((await run(b)).details).toMatchObject({ patterns_written: 0, kept_edited: [PATTERN] });
    expect(await revision(b)).toBe(mine);
    expect(await text(b)).toContain(EDIT);
    await mutate(b, 'delete_page', { slug: PATTERN, expected_revision: mine });
    const last = await run(b);
    expect({ status: last.status, kept: last.details.kept_edited }).toEqual({ status: 'ok', kept: [PATTERN] });
    expect((await stored(b))!.page.deleted_at).toBeTruthy();
    expect(calls()).toBe(2);
  }), 240_000);
});
