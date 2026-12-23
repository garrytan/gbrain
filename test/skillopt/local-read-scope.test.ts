import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __setChatTransportForTests, type ChatResult } from '../../src/core/ai/gateway.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { runSkillOpt } from '../../src/core/skillopt/orchestrator.ts';
import { buildWriteCaptureRegistry } from '../../src/core/skillopt/write-capture.ts';
import type { BenchmarkTask } from '../../src/core/skillopt/types.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import { withEnv } from '../helpers/with-env.ts';

const skillName = 'review-brief';
const slug = 'notes/review';
const fact = 'Thursday';
let engine: PGLiteEngine;
let skillsDir: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => {
  await resetPgliteState(engine);
  skillsDir = mkdtempSync(join(tmpdir(), 'skillopt-sources-'));
  mkdirSync(join(skillsDir, skillName));
  writeFileSync(join(skillsDir, skillName, 'SKILL.md'),
    `---\nname: ${skillName}\ndescription: Brief the reader on the review.\n---\n\n# Review brief\n\nLook up the review date.\n`);
});
afterEach(() => {
  __setChatTransportForTests(null);
  rmSync(skillsDir, { recursive: true, force: true });
});

async function source(id: string, federated = false) {
  const dir = join(skillsDir, id);
  mkdirSync(dir);
  await engine.executeRaw('INSERT INTO sources (id, name, local_path, config) VALUES ($1,$1,$2,$3::text::jsonb)',
    [id, dir, JSON.stringify({ federated })]);
}

function page(sourceId: string, text = fact) {
  return importFromContent(engine, slug, `---\ntype: note\ntitle: Review\n---\n\nThe review is on ${text}.\n`, { sourceId, noEmbed: true });
}

function tasks(label: string, count: number): BenchmarkTask[] {
  return Array.from({ length: count }, (_, i) => ({
    task_id: `${label}-${i}`, task: 'When is the review?', judge: { kind: 'rule', checks: [{ op: 'contains', arg: fact }] },
  }));
}

async function score(pinned?: string, search = false) {
  __setChatTransportForTests(async opts => {
    const last = opts.messages.at(-1)?.content;
    const result = Array.isArray(last) && last.find(block => block.type === 'tool-result');
    const text = result ? JSON.stringify(result.output) : '{"edits":[]}';
    const call = opts.tools?.length && !result;
    const blocks: ChatResult['blocks'] = call
      ? [{ type: 'tool-call', toolCallId: 'lookup', toolName: search ? 'brain_search' : 'brain_get_page',
          input: search ? { query: 'review' } : { slug } }]
      : [{ type: 'text', text }];
    return { blocks, text: call ? '' : text, stopReason: call ? 'tool_calls' : 'end', model: 'stub', providerId: 'stub',
      usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 } };
  });
  return withEnv({ GBRAIN_AUDIT_DIR: skillsDir, GBRAIN_SOURCE: pinned, GBRAIN_NO_SOLE_NON_DEFAULT_NUDGE: '1' }, async () => {
    const result = await runSkillOpt({
      engine, skillName, skillsDir, tasks: { train: tasks('train', 4), sel: tasks('sel', 5) },
      epochs: 1, batchSize: 2, lr: 4, lrSchedule: 'constant', split: [4, 1, 5],
      optimizerModel: 'anthropic:claude-opus-4-7', targetModel: 'anthropic:claude-sonnet-4-6', judgeModel: 'anthropic:claude-sonnet-4-6',
      mode: 'patch', optimizerMode: 'reflect', dryRun: false, noMutate: true, allowMutateBundled: false,
      bootstrapReviewed: false, json: true, maxCostUsd: 100, maxRuntimeMin: 1, force: true,
    });
    return result.receipt.baseline_sel_score;
  });
}

test('reads the seeded default', async () => {
  await page('default');
  expect(await score()).toBe(1);
});

test('reads the sole registered checkout when default is empty', async () => {
  await source('notes');
  await page('notes');
  expect(await score()).toBe(1);
});

test('reads the configured default among multiple checkouts', async () => {
  await source('notes');
  await source('archive');
  await page('notes');
  await engine.setConfig('sources.default', 'notes');
  expect(await score()).toBe(1);
});

test('a source pin selects the right copy of a page', async () => {
  await source('notes');
  await page('notes');
  await page('default', 'Friday');
  expect(await score('notes')).toBe(1);
});

test('search sees federated peers only on an unpinned run', async () => {
  await source('archive', true);
  await page('default', 'Friday');
  await page('archive');
  expect(await score('default', true)).toBe(0);
  expect(await score(undefined, true)).toBe(1);
});

test('write-capture reads the selected source', async () => {
  await source('notes');
  await page('notes');
  const result = await withEnv({ GBRAIN_SOURCE: 'notes' }, () => {
    const read = buildWriteCaptureRegistry(engine).handlers.get('brain_get_page')!;
    return read.execute({ slug }, new AbortController().signal).catch(error => String(error));
  });
  expect(JSON.stringify(result)).toContain(fact);
});

test.each(['missing-source', '__all__'])('refuses an unusable source pin %s before scoring', async pin => {
  const outcome = await score(pin).catch(error => error.name);
  expect(outcome).toBe('SourceTargetError');
  const read = buildWriteCaptureRegistry(engine).handlers.get('brain_get_page')!;
  await withEnv({ GBRAIN_SOURCE: pin }, () => expect(read.execute({ slug }, new AbortController().signal)).rejects.toThrow(/"contract_version"/));
});
