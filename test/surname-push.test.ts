/**
 * GST-7076: a page whose only match is a last name is never pushed by default,
 * on any push channel, and never takes a slot from a stronger match. A direct
 * lookup by last name is untouched. Invented names, hermetic PGLite.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWatch } from '../src/commands/watch.ts';
import { createGBrainContextEngine } from '../src/core/context-engine.ts';
import { extractCandidates, extractCandidatesFromWindow, type WindowTurn } from '../src/core/context/entity-salience.ts';
import { resolveEntitiesToPointers, surnamePushEnabled } from '../src/core/context/retrieval-reflex.ts';
import { assembleTurnContext } from '../src/core/context/turn-context.ts';
import { gateVolunteeredPointers, parseWindow, volunteerContext } from '../src/core/context/volunteer.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { normalizeAlias } from '../src/core/search/alias-normalize.ts';
import { buildEntityCard } from '../src/core/verbs/entity-card.ts';
import { withEnv } from './helpers/with-env.ts';

const RONAN = 'people/ronan-galewright';
const ASK = 'Did Galewright ever follow up on that intro?';
const KEY = 'GBRAIN_RETRIEVAL_REFLEX_SURNAME_PUSH';

let engine: PGLiteEngine;
let emptyHome: string;

async function seed(slug: string, title: string, type = 'person') {
  await engine.executeRaw(
    `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline) VALUES ($1, 'default', $2, $3, 'Body.', '')`,
    [slug, type, title],
  );
}

const byDefault = <T>(fn: () => Promise<T>) => withEnv({ [KEY]: undefined, GBRAIN_HOME: emptyHome, GBRAIN_RETRIEVAL_REFLEX: 'true' }, fn);
const switchedOn = <T>(fn: () => Promise<T>) => withEnv({ [KEY]: 'true', GBRAIN_HOME: emptyHome, GBRAIN_RETRIEVAL_REFLEX: 'true' }, fn);

const turns = (...texts: string[]): WindowTurn[] => texts.map((text) => ({ role: 'user', text }));

/** Every automatic push channel, reduced to the text it puts in front of the agent. */
const CHANNELS: Record<string, (window: WindowTurn[]) => Promise<string>> = {
  'turn context (Claude Code, Codex, OpenCode)': async (window) =>
    (await assembleTurnContext(engine, { sourceId: 'default', window })).text,
  'OpenClaw reflex, both arms': async (window) => {
    const ce = createGBrainContextEngine({
      workspaceDir: '/tmp/surname-push-ws',
      resolveEntities: (candidates, opts) => resolveEntitiesToPointers(engine, 'default', candidates, opts),
    });
    return (await ce.assemble({ sessionId: '', messages: window.map((t) => ({ role: t.role, content: t.text })) })).systemPromptAddition ?? '';
  },
  'gbrain watch': async (window) => {
    const out: string[] = [];
    await runWatch(engine, ['--source', 'default'], {
      lines: (async function* () { for (const t of window) yield `${t.role}: ${t.text}`; })(), write: (s) => out.push(s), isTTY: false,
    });
    return out.join('');
  },
  volunteer_context: async (window) => JSON.stringify(await operationsByName.volunteer_context!.handler(
    { engine, config: { engine: 'pglite' }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: true, sourceId: 'default' } as never,
    { window: window.map((t) => `${t.role}: ${t.text}`).join('\n') },
  )),
};

beforeAll(async () => {
  emptyHome = mkdtempSync(join(tmpdir(), 'surname-push-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(emptyHome, { recursive: true, force: true });
});

beforeEach(async () => {
  await engine.executeRaw('DELETE FROM page_aliases');
  await engine.executeRaw('DELETE FROM pages');
  await seed(RONAN, 'Ronan Galewright');
});

for (const [channel, push] of Object.entries(CHANNELS)) {
  describe(channel, () => {
    test('a last name alone pushes nothing, also when repeated and in the newest turn', () => byDefault(async () => {
      expect(await push(turns(ASK))).not.toContain(RONAN);
      expect(await push(turns('I met Galewright', 'Galewright was late', ASK))).not.toContain(RONAN);
    }));

    test('the same page is still pushed by its title or an alias', () => byDefault(async () => {
      expect(await push(turns('Did Ronan Galewright ever follow up?'))).toContain(RONAN);
      await engine.setPageAliases(RONAN, 'default', [normalizeAlias('Galewright')]);
      expect(await push(turns(ASK))).toContain(RONAN);
    }));

    test('the way back: the switch restores the push', () => switchedOn(async () => {
      expect(await push(turns(ASK))).toContain(RONAN);
    }));
  });
}

describe('a last name never uses up a slot', () => {
  test('a stronger match gets the only slot', () => byDefault(async () => {
    await seed('people/zora-example', 'Zora Example');
    const text = `${ASK} Then call zora example`;
    const block = await resolveEntitiesToPointers(engine, 'default', extractCandidates(text), { maxPointers: 1 });
    expect(block!.pointers.map((p) => [p.slug, p.arm])).toEqual([['people/zora-example', 'weak-title']]);
  }));

  test('a page matched by its last name and by its lowercase full name keeps the title match', () => byDefault(async () => {
    const text = `${ASK} Then call ronan galewright`;
    const block = await resolveEntitiesToPointers(engine, 'default', extractCandidates(text), {});
    expect(block!.pointers.map((p) => [p.slug, p.arm])).toEqual([[RONAN, 'weak-title']]);
  }));
});

describe('an explicit lower min_confidence still returns it', () => {
  const at = (minConfidence?: number) => volunteerContext(engine, parseWindow(`user: ${ASK}`), { sourceIds: ['default'], minConfidence });

  test('default and 0.7 are silent, 0.65 and 0.5 return the page', () => byDefault(async () => {
    expect(await at()).toEqual([]);
    expect(await at(0.7)).toEqual([]);
    for (const min of [0.65, 0.5]) {
      const pages = await at(min);
      expect(pages.map((p) => [p.slug, p.arm])).toEqual([[RONAN, 'title-surname']]);
      expect(pages[0]!.confidence).toBeCloseTo(0.65);
      expect(pages[0]!.rationale).toContain('surname match');
    }
  }));

  test('the default gate drops a surname pointer that a resolver hands it anyway', () => {
    const block = { text: '', pointers: [{ display: 'Galewright', slug: RONAN, source_id: 'default', synopsis: '', arm: 'title-surname' as const, confidence: 0.6 }] };
    expect(gateVolunteeredPointers(block, new Map(), { windowSize: 1 })).toEqual([]);
  });
});

describe('retrieval_reflex_surname_push', () => {
  test('off on a fresh and an upgraded install; the config file and the env turn it on; env wins', async () => {
    const home = mkdtempSync(join(tmpdir(), 'surname-push-cfg-'));
    try {
      const write = (cfg: object) => { mkdirSync(join(home, '.gbrain'), { recursive: true }); writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(cfg)); };
      const read = (env?: string) => withEnv({ [KEY]: env, GBRAIN_HOME: home }, async () => surnamePushEnabled());
      expect(await read()).toBe(false);
      write({ engine: 'pglite', retrieval_reflex_lexical_arms: true });
      expect(await read()).toBe(false);
      expect(await read('1')).toBe(true);
      write({ engine: 'pglite', retrieval_reflex_surname_push: true });
      expect(await read()).toBe(true);
      expect(await read('off')).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('on: the old score, and the page passes the default gate', () => switchedOn(async () => {
    const block = await resolveEntitiesToPointers(engine, 'default', extractCandidatesFromWindow(turns(ASK)), {});
    expect(block!.pointers[0]).toMatchObject({ slug: RONAN, arm: 'title-surname', confidence: 0.72 });
    const pages = await volunteerContext(engine, turns(ASK), { sourceIds: ['default'] });
    expect(pages[0]!.confidence).toBeCloseTo(0.77);
  }));

  test('lexicalArms off still disables the arm', () => switchedOn(async () => {
    expect(await resolveEntitiesToPointers(engine, 'default', extractCandidates(ASK), { lexicalArms: false, surnameMatches: true })).toBeNull();
  }));
});

test('a direct lookup by last name still finds the page', () => byDefault(async () => {
  const card = await buildEntityCard(engine, 'default', 'Galewright', { remote: true, variants: true });
  expect(JSON.stringify(card)).toContain(RONAN);
}));
