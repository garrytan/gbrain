import { expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHECKPOINT_OP, DEFAULT_TYPES, enrichFingerprint } from '../src/commands/enrich.ts';
import { __setGenerateTextTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { runPhaseEnrichThin } from '../src/core/cycle/enrich-thin.ts';
import { DEFAULT_THIN_THRESHOLD } from '../src/core/enrich/thin.ts';
import { loadOpCheckpoint } from '../src/core/op-checkpoint.ts';
import { operationsByName } from '../src/core/operations.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const slug = 'people/case-example';
const model = 'anthropic:claude-sonnet-4-6';
const original = 'Keep this note: use large print for handouts.';
const complete = '## Overview\nCase Example runs the design review.';
const checkpoint = {
  op: CHECKPOINT_OP,
  fingerprint: enrichFingerprint({ sourceId: 'default', types: DEFAULT_TYPES, order: 'inbound-links', thinThreshold: DEFAULT_THIN_THRESHOLD, model }),
};

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  test(`enrich retries incomplete replies without publishing or checkpointing them (${backend})`, () => managedBrain(async ({ engine, root, ctx }) => {
    await operationsByName.put_page!.handler(ctx, { slug, content: `---\ntype: person\ntitle: Case Example\n---\n\n${original}\n` });
    for (const month of ['march', 'april', 'may']) {
      await operationsByName.put_page!.handler(ctx, {
        slug: `notes/${month}`,
        content: `---\ntype: note\ntitle: Calendar review for ${month}\n---\n\n[Case Example](${slug}) runs the weekly design review for the new calendar. The agenda covers print schedules and draft layouts.`,
      });
    }
    await settleManagedGitEffects(engine);
    await engine.setConfig('cycle.enrich_thin.enabled', 'true');
    await engine.setConfig('cycle.enrich_thin.order', 'inbound-links');
    const file = join(root, `${slug}.md`);
    const before = readFileSync(file);
    const read = () => operationsByName.get_page!.handler({ ...ctx, remote: true }, { slug });
    const page = await engine.getPage(slug);
    expect(await read()).toMatchObject({ compiled_truth: expect.stringContaining(original) });
    let calls = 0;
    const run = async (finishReason: string, text: string, rawFinishReason?: string) => {
      __setGenerateTextTransportForTests(async () => {
        calls++;
        return { finishReason, rawFinishReason, content: [{ type: 'text', text }], usage: { inputTokens: 50, outputTokens: 10 } } as never;
      });
      return runPhaseEnrichThin(engine, {});
    };
    configureGateway({ chat_model: model, env: { ANTHROPIC_API_KEY: 'fake' } });
    try {
      for (const [finish, text, reason, raw] of [
        ['length', '## Overview\nThe next review will', 'length'],
        ['content-filter', 'I cannot answer.', 'refusal', 'refusal'],
        ['content-filter', '', 'content_filter'],
        ['max-tokens', 'SKIP', 'length'],
        ['tool-calls', 'Checking the calendar.', 'tool_calls'],
        ['error', 'Partial response.', 'other'],
      ] as const) {
        const prior = calls;
        const result = await run(finish, text, raw);
        expect(calls, JSON.stringify(result)).toBe(prior + 1);
        await settleManagedGitEffects(engine);
        expect(readFileSync(file)).toEqual(before);
        expect(await engine.getPage(slug)).toEqual(page);
        expect(await read()).toMatchObject({ compiled_truth: expect.stringContaining(original) });
        expect(await loadOpCheckpoint(engine, checkpoint)).toEqual([]);
        expect(result.status).toBe('warn');
        expect(result.summary).toContain('1 failed');
        expect(result.details).toMatchObject({
          pages_enriched: 0, pages_failed: 1, daily: { pages: 0 },
          per_source: { default: { pages_failed: 1, pages_skipped_insufficient: 0, first_failure: expect.stringContaining(reason) } },
        });
      }
      const success = await run('stop', complete);
      expect(success.status).toBe('ok');
      expect(success.details).toMatchObject({ pages_enriched: 1, daily: { pages: 1 }, per_source: { default: { pages_failed: 0 } } });
      await settleManagedGitEffects(engine);
      expect(readFileSync(file, 'utf8')).toContain(complete);
      expect(await engine.getPage(slug)).toMatchObject({ compiled_truth: complete, frontmatter: { enriched_by: 'cli:enrich' } });
      expect(await read()).toMatchObject({ compiled_truth: expect.stringContaining(complete) });
      expect(await loadOpCheckpoint(engine, checkpoint)).toEqual([`default|${slug}`]);
      const count = calls;
      await run('stop', complete);
      expect(calls).toBe(count);
    } finally {
      __setGenerateTextTransportForTests(null);
      resetGateway();
    }
  }, { databaseUrl, setup: ({ root }) => {
    writeFileSync(join(root, '.gitignore'), '\n');
    durableGitRepo(root, ['.gitignore']);
  } }), 180_000);

  test(`enrich preserves incomplete-reply failure diagnostics when a later page hits the budget cap (${backend})`, () => managedBrain(async ({ engine, root, ctx }) => {
    const secondSlug = 'people/second-example';
    const secondOriginal = 'Keep this second note intact.';
    await operationsByName.put_page!.handler(ctx, { slug, content: `---\ntype: person\ntitle: Case Example\n---\n\n${original}\n` });
    await operationsByName.put_page!.handler(ctx, { slug: secondSlug, content: `---\ntype: person\ntitle: Second Example\n---\n\n${secondOriginal}\n` });
    for (const month of ['march', 'april', 'may']) {
      await operationsByName.put_page!.handler(ctx, {
        slug: `notes/${month}`,
        content: `---\ntype: note\ntitle: Calendar review for ${month}\n---\n\n[Case Example](${slug}) and [Second Example](${secondSlug}) run the weekly design review for the new calendar. The agenda covers print schedules and draft layouts.`,
      });
    }
    await settleManagedGitEffects(engine);
    await engine.setConfig('cycle.enrich_thin.enabled', 'true');
    await engine.setConfig('cycle.enrich_thin.order', 'inbound-links');
    await engine.setConfig('cycle.enrich_thin.max_cost_usd', '0.10');
    await engine.setConfig('cycle.enrich_thin.max_total_cost_usd', '0.10');
    const firstFile = join(root, `${slug}.md`);
    const secondFile = join(root, `${secondSlug}.md`);
    const beforeFirst = readFileSync(firstFile);
    const beforeSecond = readFileSync(secondFile);
    let calls = 0;
    configureGateway({ chat_model: model, env: { ANTHROPIC_API_KEY: 'fake' } });
    __setGenerateTextTransportForTests(async () => {
      calls++;
      return {
        finishReason: 'length',
        content: [{ type: 'text', text: '## Overview\nCut off mid-sentence' }],
        usage: { inputTokens: 1000, outputTokens: 10000 },
      } as never;
    });
    try {
      const result = await runPhaseEnrichThin(engine, {});
      expect(calls).toBe(1);
      await settleManagedGitEffects(engine);
      expect(readFileSync(firstFile)).toEqual(beforeFirst);
      expect(readFileSync(secondFile)).toEqual(beforeSecond);
      expect(await loadOpCheckpoint(engine, checkpoint)).toEqual([]);
      expect(result.status).toBe('warn');
      expect(result.summary).toContain('1 failed');
      expect(result.details).toMatchObject({
        pages_enriched: 0,
        pages_failed: 1,
        daily: { pages: 0 },
        per_source: {
          default: {
            pages_failed: 1,
            budget_exhausted: true,
            first_failure: expect.stringContaining('length'),
          },
        },
      });
    } finally {
      __setGenerateTextTransportForTests(null);
      resetGateway();
    }
  }, { databaseUrl, setup: ({ root }) => {
    writeFileSync(join(root, '.gitignore'), '\n');
    durableGitRepo(root, ['.gitignore']);
  } }), 180_000);
}
