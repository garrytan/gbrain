import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runConfig } from '../src/commands/config.ts';
import { loadSynthConfig, runPhaseSynthesize } from '../src/core/cycle/synthesize.ts';
import { withConversationPages } from '../src/core/cycle/transcript-discovery.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { keylessDreamTest as test } from './helpers/keyless-dream-test.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

let engine: PGLiteEngine;
let corpus: string;
const enabled = 'dream.synthesize.enabled';
const pages = 'dream.synthesize.conversation_pages';
const corpusKey = 'dream.synthesize.session_corpus_dir';
const set = (key: string, word: string) => runConfig(engine, ['set', key, word]);

beforeAll(async () => {
  corpus = mkdtempSync(join(tmpdir(), 'synthesis-switch-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
afterAll(async () => {
  await engine.disconnect();
  rmSync(corpus, { recursive: true, force: true });
});

test('an explicit off word pauses the scheduled phase even with a corpus', async () => {
  await resetPgliteState(engine);
  expect((await loadSynthConfig(engine)).enabled).toBe(false);
  await engine.setConfig(corpusKey, corpus);
  expect((await loadSynthConfig(engine)).enabled).toBe(true);
  for (const word of ['off', ' NO ', '0', 'FALSE']) {
    await set(enabled, word);
    const result = await runPhaseSynthesize(engine, { brainDir: corpus, dryRun: true });
    expect(result.summary).toBe('dream.synthesize.enabled is explicitly false');
  }
}, 60_000);

test('conversation pages can opt in without a corpus and opt out with one', async () => {
  await resetPgliteState(engine);
  await engine.putPage('conversations/planning', { type: 'conversation', title: 'Planning', compiled_truth: 'Review the plan.' });
  const discover = (corpusDir: string | null) =>
    withConversationPages(engine, {}, { corpusDir, minChars: 0, excludePatterns: [] }, []);
  expect(await discover(null)).toHaveLength(0);
  expect(await discover(corpus)).toHaveLength(1);
  for (const word of ['on', ' YES ', '1', 'TRUE']) {
    await set(pages, word);
    expect((await loadSynthConfig(engine)).enabled).toBe(true);
    expect(await discover(null)).toHaveLength(1);
  }
  for (const word of ['off', ' NO ', '0', 'FALSE']) {
    await set(pages, word);
    expect(await discover(corpus)).toHaveLength(0);
  }
}, 60_000);

test('config set refuses an unknown word and preserves the stored value', async () => {
  await resetPgliteState(engine);
  const exit = spyOn(process, 'exit').mockImplementation((code) => { throw new Error(`exit ${code}`); });
  try {
    for (const key of [enabled, pages]) {
      await set(key, 'off');
      await expect(set(key, 'maybe')).rejects.toThrow('exit 2');
      expect(await engine.getConfig(key)).toBe('off');
    }
  } finally {
    exit.mockRestore();
  }
}, 60_000);
