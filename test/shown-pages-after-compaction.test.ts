/**
 * What the per-prompt hook counts as already shown in this session. `gbrain hook user-prompt` reads its own earlier
 * blocks back out of the Claude Code transcript (parseTranscript) and passes them to assembleTurnContext, which leaves
 * out the pages and facts they name. A compaction replaces the messages that carried those blocks, and a longer slug
 * that contains a page's slug is another page. Hermetic in-memory PGLite.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __setChatTransportForTests, __setEmbedTransportForTests, resetGateway } from '../src/core/ai/gateway.ts';
import { extractCandidates } from '../src/core/context/entity-salience.ts';
import { resolveEntitiesToPointers } from '../src/core/context/retrieval-reflex.ts';
import { assembleTurnContext } from '../src/core/context/turn-context.ts';
import { __resetHotMemoryCacheForTests } from '../src/core/facts/meta-hook.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { parseTranscript } from '../src/core/transcripts/claude-code-jsonl.ts';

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
  dir = mkdtempSync(join(tmpdir(), 'gb-shown-'));
  await engine.executeRaw('DELETE FROM facts');
  await engine.executeRaw('DELETE FROM pages');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function seed(slug: string, title: string, type: string) {
  await engine.executeRaw(
    `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline) VALUES ($1, 'default', $2, $3, 'Body.', '')`,
    [slug, type, title],
  );
}

// The transcript lines Claude Code writes.
const said = (text: string) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
const injected = (block: string) =>
  JSON.stringify({ type: 'attachment', attachment: { type: 'hook_additional_context', content: [block] } });
const compaction = [
  JSON.stringify({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted' }),
  JSON.stringify({ type: 'user', isCompactSummary: true, message: { role: 'user', content: 'Summary of the work so far.' } }),
];

/** One prompt, the way the hook handles it: the last turns plus the prompt, and the blocks it finds in the transcript. */
async function ask(session: string[], prompt: string) {
  const path = join(dir, 'session.jsonl');
  writeFileSync(path, session.join('\n') + '\n');
  const parsed = parseTranscript(path);
  __resetHotMemoryCacheForTests();
  return assembleTurnContext(engine, {
    sourceId: 'default',
    window: [...parsed.turns.slice(-4), { role: 'user', text: prompt }],
    priorContextText: parsed.injectedContextBlocks.join('\n\n'),
  });
}

const slugs = (r: Awaited<ReturnType<typeof ask>>) => r.pointers.map((p) => p.slug);

const FIRST = 'help me prepare the call with Alice Example';
const LATER = 'what did Alice Example agree about the renewal?';

describe('after a compaction', () => {
  test('a page shown before it is pointed at again', async () => {
    await seed('people/alice-example', 'Alice Example', 'person');
    const first = await ask([], FIRST);
    expect(slugs(first)).toEqual(['people/alice-example']);

    const later = await ask([said(FIRST), injected(first.text), ...compaction], LATER);
    expect(slugs(later)).toEqual(['people/alice-example']);
  });

  test('a fact shown before it is shown again', async () => {
    const fact = 'the renewal price is fixed until june';
    await engine.insertFact(
      { fact, kind: 'fact', entity_slug: 'companies/acme-example', source: 'test', visibility: 'world' },
      { source_id: 'default' },
    );
    const first = await ask([], 'where were we?');
    expect(first.text).toContain(fact);

    const later = await ask([said('where were we?'), injected(first.text), ...compaction], 'and then?');
    expect(later.text).toContain(fact);
  });

  test('a page shown once since it is not pointed at a second time', async () => {
    await seed('people/alice-example', 'Alice Example', 'person');
    const block = (await ask([], FIRST)).text;
    const later = await ask([said(FIRST), injected(block), ...compaction, said(LATER), injected(block)], LATER);
    expect(slugs(later)).toEqual([]);
  });
});

test('a fact about a page does not count as the page: the session start shows facts, and none of their pages', async () => {
  await seed('people/alice-example', 'Alice Example', 'person');
  await engine.insertFact(
    { fact: 'the discount limit is 12 percent', kind: 'fact', entity_slug: 'people/alice-example', source: 'test', visibility: 'world' },
    { source_id: 'default' },
  );
  const start = await ask([], 'where were we?');
  expect(start.text).toContain('[people/alice-example] (');
  const later = await ask([said('where were we?'), injected(start.text)], LATER);
  expect(slugs(later)).toEqual(['people/alice-example']);
  expect(later.text).not.toContain('12 percent');
});

test('without a compaction a page is pointed at once', async () => {
  await seed('people/alice-example', 'Alice Example', 'person');
  const first = await ask([], FIRST);
  expect(slugs(await ask([said(FIRST), injected(first.text)], LATER))).toEqual([]);
});

describe('a page whose slug is part of a longer one', () => {
  const ACME = 'please send the Acme contract today';

  test('is pointed at after the longer one was shown', async () => {
    await seed('companies/acme', 'Acme', 'company');
    await seed('companies/acme-labs', 'Acme Labs', 'company');
    const prompt = 'where do we stand with Acme Labs on pricing?';
    const first = await ask([], prompt);
    expect(slugs(first)).toEqual(['companies/acme-labs']);

    // The earlier prompt is still in the window, so this also checks that the page already shown stays out.
    expect(slugs(await ask([said(prompt), injected(first.text)], ACME))).toEqual(['companies/acme']);
  });

  test('is pointed at after a page below it was shown', async () => {
    await seed('projects/atlas', 'Atlas', 'project');
    await seed('projects/atlas/kickoff', 'Atlas Kickoff', 'project');
    const prompt = 'open the notes from Atlas Kickoff please';
    const first = await ask([], prompt);
    expect(slugs(first)).toEqual(['projects/atlas/kickoff']);

    expect(slugs(await ask([said(prompt), injected(first.text)], 'who works on Atlas now?'))).toEqual(['projects/atlas']);
  });

  test('is still left out when it was shown itself, however the text wrote it', async () => {
    await seed('companies/acme', 'Acme', 'company');
    const written = [
      '- **Acme** → `companies/acme`', 'We opened companies/acme.', 'companies/acme.md', '/srv/notes/companies/acme.md',
      '{"slug":"companies/acme"}', String.raw`{"text":"Pages:\ncompanies/acme\nDone"}`,
      'companies/acme-labs, companies/acme',
    ];
    const pointed: string[] = [];
    for (const priorContextText of written) {
      const block = await resolveEntitiesToPointers(engine, 'default', extractCandidates(ACME), { priorContextText, suppression: 'slug-only' });
      if (block) pointed.push(priorContextText);
    }
    expect(pointed).toEqual([]);
    expect(await resolveEntitiesToPointers(engine, 'default', extractCandidates(ACME), { suppression: 'slug-only' })).not.toBeNull();
  });
});
