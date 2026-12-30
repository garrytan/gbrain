/**
 * Names typed in lowercase, on the paths that read a window of recent turns: `volunteer_context` / `gbrain watch`
 * (volunteerContext) and the block a harness hook adds to a prompt (assembleTurnContext). #6195 made a lowercase full
 * name match the exact title of a person, company or organization page; its tests call extractCandidates directly,
 * and these paths go through extractCandidatesFromWindow. Hermetic in-memory PGLite.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __setChatTransportForTests, __setEmbedTransportForTests, resetGateway } from '../src/core/ai/gateway.ts';
import { assembleTurnContext } from '../src/core/context/turn-context.ts';
import type { WindowTurn } from '../src/core/context/entity-salience.ts';
import { volunteerContext } from '../src/core/context/volunteer.ts';
import { __resetHotMemoryCacheForTests } from '../src/core/facts/meta-hook.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { normalizeAlias } from '../src/core/search/alias-normalize.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let surnamesHome: string;

beforeAll(async () => {
  resetGateway();
  __setChatTransportForTests(null);
  __setEmbedTransportForTests(null);
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  surnamesHome = mkdtempSync(join(tmpdir(), 'lowercase-names-'));
  mkdirSync(join(surnamesHome, '.gbrain'));
  writeFileSync(join(surnamesHome, '.gbrain', 'config.json'), JSON.stringify({ retrieval_reflex_surname_push: true }));
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(surnamesHome, { recursive: true, force: true });
});

beforeEach(async () => {
  __resetHotMemoryCacheForTests();
  await engine.executeRaw('DELETE FROM page_aliases');
  await engine.executeRaw('DELETE FROM pages');
});

async function seed(slug: string, title: string, type = 'person') {
  await engine.executeRaw(
    `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline) VALUES ($1, 'default', $2, $3, 'Body.', '')`,
    [slug, type, title],
  );
}

/** A last name alone is pushed only with this switch on (GST-7076). */
const withSurnames = <T>(fn: () => Promise<T>) => withEnv({ GBRAIN_HOME: surnamesHome }, fn);

const user = (text: string): WindowTurn => ({ role: 'user', text });

async function volunteered(...turns: WindowTurn[]): Promise<Array<[string, string]>> {
  return (await volunteerContext(engine, turns, { sourceIds: ['default'] })).map((p) => [p.slug, p.arm]);
}

async function promptPointers(...turns: WindowTurn[]): Promise<string[]> {
  return (await assembleTurnContext(engine, { sourceId: 'default', window: turns })).pointers.map((p) => p.slug);
}

// More than 32 different lowercase words after the name, as in one ordinary paragraph.
const LONG_TAIL =
  'reply about the renewal, because the finance people want numbers before friday and legal still needs signed copies, ' +
  'otherwise shipping slips again while support keeps answering angry customers whose orders got stuck behind broken scanners inside both regional warehouses';

describe('a lowercase full name with a page of its own', () => {
  test('is volunteered', async () => {
    await seed('people/alice-example', 'Alice Example');
    expect(await volunteered(user('call alice example tomorrow'))).toEqual([['people/alice-example', 'weak-title']]);
  });

  test('is pointed at in the block added to the prompt', async () => {
    await seed('people/alice-example', 'Alice Example');
    expect(await promptPointers(user('call alice example tomorrow'))).toEqual(['people/alice-example']);
  });

  test('is found when it was typed a turn earlier', async () => {
    await seed('companies/acme-example', 'Acme Example', 'company');
    expect(await volunteered(user('the renewal with acme example is late'), { role: 'assistant', text: 'Noted.' }, user('what did they say?')))
      .toEqual([['companies/acme-example', 'weak-title']]);
  });

  test('the reason names the title match', async () => {
    await seed('people/alice-example', 'Alice Example');
    const [page] = await volunteerContext(engine, [user('call alice example tomorrow')], { sourceIds: ['default'] });
    expect(page?.rationale).toContain('exact title match');
  });

  test('is found at the start of a long message, by title and by alias', async () => {
    await seed('people/alice-example', 'Alice Example');
    await seed('people/bob-sample', 'Bob Sample');
    await engine.setPageAliases('people/bob-sample', 'default', [normalizeAlias('Bobby Demo')]);
    expect(await volunteered(user(`did alice example ${LONG_TAIL}`))).toEqual([['people/alice-example', 'weak-title']]);
    expect(await volunteered(user(`did bobby demo ${LONG_TAIL}`))).toEqual([['people/bob-sample', 'alias']]);
  });
});

describe('a surname typed in lowercase first and with its capital later', () => {
  test('still finds its one person page', async () => {
    await seed('people/ronan-galewright', 'Ronan Galewright');
    expect(await withSurnames(() => volunteered(user('what did galewright want'), user('Did Galewright ever follow up?'))))
      .toEqual([['people/ronan-galewright', 'title-surname']]);
  });
});

describe('controls', () => {
  test('capitals work: a full name, and a surname on its own', async () => {
    await seed('people/alice-example', 'Alice Example');
    await seed('people/ronan-galewright', 'Ronan Galewright');
    expect(await volunteered(user('call Alice Example tomorrow'))).toEqual([['people/alice-example', 'title']]);
    expect(await promptPointers(user('call Alice Example tomorrow'))).toEqual(['people/alice-example']);
    expect(await withSurnames(() => volunteered(user('Did Galewright ever follow up?')))).toEqual([['people/ronan-galewright', 'title-surname']]);
  });

  test('a single lowercase word, a common phrase and a title two pages share add nothing', async () => {
    await seed('people/alice-example', 'Alice Example');
    await seed('concepts/open-source', 'Open Source', 'concept');
    await seed('companies/acme-example', 'Acme Example', 'company');
    await seed('people/acme-example', 'Acme Example');
    expect(await volunteered(user('ask alice about it'))).toEqual([]);
    expect(await volunteered(user('we like open source tools'))).toEqual([]);
    expect(await volunteered(user('met acme example today'))).toEqual([]);
  });

  test('the switch for lowercase names still turns the match off', async () => {
    await seed('people/alice-example', 'Alice Example');
    expect(await volunteerContext(engine, [user('call alice example')], { sourceIds: ['default'], lexicalArms: false })).toEqual([]);
  });
});
