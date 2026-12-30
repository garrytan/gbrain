/**
 * `gbrain hook user-prompt --harness codex` reads what it already showed out of the Codex rollout, as the Claude Code
 * hook does with its transcript. Codex records a hook's additionalContext as a `developer` message, and a compaction
 * as a `compacted` line. Hermetic in-memory PGLite.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __setChatTransportForTests, __setEmbedTransportForTests, resetGateway } from '../src/core/ai/gateway.ts';
import { SEEN_REVISIONS } from '../src/core/context/pack-headings.ts';
import { assembleTurnContext } from '../src/core/context/turn-context.ts';
import { __resetHotMemoryCacheForTests } from '../src/core/facts/meta-hook.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { parseCodexHookTranscript } from '../src/core/transcripts/codex-hook-lane.ts';

const FACT = 'the renewal price is fixed until june';

let engine: PGLiteEngine;
let dir: string;

beforeAll(async () => {
  resetGateway();
  __setChatTransportForTests(null);
  __setEmbedTransportForTests(null);
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gb-codex-shown-'));
  await engine.executeRaw('DELETE FROM facts');
  await engine.executeRaw('DELETE FROM pages');
  await engine.executeRaw(
    `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline) VALUES ('people/bob-example', 'default', 'person', 'Bob Example', 'Body.', '')`,
  );
  await engine.insertFact(
    { fact: FACT, kind: 'fact', entity_slug: 'companies/acme-example', source: 'test', visibility: 'world' },
    { source_id: 'default' },
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// The rollout lines Codex writes.
const row = (type: string, payload: unknown) => JSON.stringify({ timestamp: '2026-10-05T09:00:00.000Z', type, payload });
const meta = row('session_meta', { id: 'thread-1', session_id: 'thread-1', cwd: '/repo', cli_version: '0.159.3', source: 'cli' });
const said = (text: string) => row('event_msg', { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text }] } });
const developer = (text: string) => row('response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text }] });
const compacted = row('compacted', { message: 'Summary of the work so far.' });

function read(session: string[]) {
  const path = join(dir, 'rollout.jsonl');
  writeFileSync(path, [meta, ...session].join('\n') + '\n');
  return parseCodexHookTranscript(path);
}

/** One prompt, the way the hook handles it: the last turns plus the prompt, and the blocks it finds in the rollout. */
async function ask(session: string[], prompt: string) {
  const parsed = read(session);
  __resetHotMemoryCacheForTests();
  return assembleTurnContext(engine, {
    sourceId: 'default',
    window: [...parsed.turns.slice(-4), { role: 'user', text: prompt }],
    priorContextText: [...parsed.injectedContextBlocks, `${SEEN_REVISIONS} ${parsed.seenRevisions.join(' ')}`].join('\n\n'),
  });
}

describe('the prompt hook in Codex', () => {
  test('shows a fact once', async () => {
    const first = await ask([], 'where were we?');
    expect(first.text).toContain(FACT);
    const next = await ask([said('where were we?'), developer(first.text)], 'and then?');
    expect(next.text).not.toContain(FACT);
  });

  test('points at a page once', async () => {
    const prompt = 'help me prepare the call with Bob Example';
    const first = await ask([], prompt);
    expect(first.pointers.map((p) => p.slug)).toEqual(['people/bob-example']);
    const next = await ask([said(prompt), developer(first.text)], 'make the agenda shorter');
    expect(next.pointers.map((p) => p.slug)).toEqual([]);
  });

  test('points at it again when somebody else changed it, and not after its own save', async () => {
    const prompt = 'help me prepare the call with Bob Example';
    const change = async (text: string) => (await engine.executeRaw<{ revision: string }>(
      `UPDATE pages SET compiled_truth = $1 WHERE slug = 'people/bob-example' RETURNING knowledge_revision::text AS revision`, [text]))[0]!.revision;
    const session = [said(prompt), developer((await ask([], prompt)).text)];

    const receipt = JSON.stringify({ slug: 'people/bob-example', revision: await change('Bob runs the sample project.') });
    session.push(row('response_item', { type: 'function_call_output', call_id: 'c-1', output: receipt }));
    expect((await ask(session, 'and what does Bob Example do now?')).pointers).toEqual([]);

    await change('Bob left the sample project.');
    const [again] = (await ask(session, 'and what does Bob Example do now?')).pointers;
    expect(again).toMatchObject({ slug: 'people/bob-example', changed: true });
    expect(again!.synopsis).toContain('left the sample project');
  });

  test('does not repeat the facts of the session-start block, and core memory before it hides no page', async () => {
    const block = (await ask([], 'where were we?')).text;
    const core = '## Core memory\n- Bob Example owns the roadmap (people/bob-example)';
    const next = await ask([developer(`${core}\n\n${block}`)], 'what is Bob Example working on?');
    expect(next.text).not.toContain(FACT);
    expect(next.pointers.map((p) => p.slug)).toEqual(['people/bob-example']);
  });

  test('shows them again after a compaction', async () => {
    const first = await ask([], 'where were we?');
    const next = await ask([said('where were we?'), developer(first.text), compacted], 'and then?');
    expect(next.text).toContain(FACT);
  });

  test('takes no other developer text for its own, and no block for a turn', async () => {
    const block = (await ask([], 'where were we?')).text;
    expect(read([developer('Repository rules: see people/bob-example.'), said('hello')]).injectedContextBlocks).toEqual([]);
    expect(read([developer(block), said('hello')]).turns).toEqual([{ role: 'user', text: 'hello' }]);
  });
});
