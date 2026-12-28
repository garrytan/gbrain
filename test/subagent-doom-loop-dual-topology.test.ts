/**
 * Dual-topology verification for PR 1 DoomLoopTracker (GST-5462 / sb2-07):
 *  - Repo-less keyless PGLite (unit lane): full loop + crash-replay (Crash a + b)
 *    + JSONB type integrity + finalizeWriteAccounting without any git checkout.
 *  - Git-backed Postgres (E2E lane via test/e2e/subagent-doom-loop-postgres.test.ts):
 *    full loop + crash-replay + real `$N::text::jsonb` discipline + one real
 *    git-backed `brain_put_page` publication through the writer coordinator
 *    before a doom-loop stop, preserving committed page & git commit while
 *    skipping suffix writes.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import type { BrainEngine } from '../src/core/engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { makeSubagentHandler, type MessagesClient } from '../src/core/minions/handlers/subagent.ts';
import { buildBrainTools } from '../src/core/minions/tools/brain-allowlist.ts';
import type { MinionJobContext, ToolDef } from '../src/core/minions/types.ts';
import { isDoomLoopStopBlock } from '../src/core/minions/doom-loop.ts';
import { durableGitRepo, gitAsync } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { freshBrainFactory } from './helpers/persistence-request-fixture.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

type FakeResponse = Partial<Anthropic.Message> & { content: Anthropic.Message['content'] };

class ScriptedClient implements MessagesClient {
  public calls = 0;
  constructor(private readonly script: FakeResponse[]) {}
  async create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> {
    const next = this.script[this.calls++];
    if (!next) throw new Error(`ScriptedClient exhausted at call ${this.calls}`);
    return {
      id: `msg_dual_${this.calls}`,
      type: 'message',
      role: 'assistant',
      model: params.model,
      stop_reason: next.stop_reason ?? 'tool_use',
      stop_sequence: null,
      usage: next.usage ?? ({ input_tokens: 40, output_tokens: 12 } as Anthropic.Usage),
      content: next.content,
    } as Anthropic.Message;
  }
}

async function makeJobCtx(engine: BrainEngine, data: Record<string, unknown>): Promise<MinionJobContext> {
  const job = await new MinionQueue(engine).add('subagent', data, {}, { allowProtectedSubmit: true });
  return {
    id: job.id,
    name: 'subagent',
    data,
    attempts_made: 0,
    idempotency_key: null,
    signal: new AbortController().signal,
    shutdownSignal: new AbortController().signal,
    deadlineAtMs: Date.now() + 120_000,
    updateProgress: async () => {},
    updateTokens: async () => {},
    log: async () => {},
    isActive: async () => true,
    readInbox: async () => [],
  };
}

for (const backend of testBackends()) {
  describe(`[${backend}] GST-5462 DoomLoopTracker dual-topology parity`, () => {
    const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

    test('repo-less loop + crash-replay (a)+(b) preserves real JSONB arrays and returns identical stop_reason + tokens', async () => {
      const factory = await freshBrainFactory(backend, databaseUrl);
      try {
        const engine = await factory.fresh();
        let suffixWrites = 0;
        const readTool: ToolDef = {
          name: 'brain_get_page',
          description: 'Read',
          input_schema: { type: 'object' },
          idempotent: true,
          async execute() { return { slug: 'notes/missing-example', error: 'not_found' }; },
        };
        const writeTool: ToolDef = {
          name: 'brain_put_page',
          description: 'Write',
          input_schema: { type: 'object' },
          idempotent: true,
          async execute() { suffixWrites++; return { status: 'ok' }; },
        };

        const ctx = await makeJobCtx(engine, { prompt: 'dual topology crash replay' });
        await engine.executeRaw(
          `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks)
           VALUES ($1, 0, 'user', $2::text::jsonb)`,
          [ctx.id, JSON.stringify([{ type: 'text', text: 'dual topology crash replay' }])],
        );
        const burstBlocks = [
          ...Array.from({ length: 5 }, (_, i) => ({
            type: 'tool_use',
            id: `d_${i}`,
            name: 'brain_get_page',
            input: { slug: 'notes/missing-example' },
          })),
          { type: 'tool_use', id: 'd_5', name: 'brain_put_page', input: { slug: 'notes/skipped-example', content: 'no' } },
        ];
        await engine.executeRaw(
          `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks, tokens_in, tokens_out, model)
           VALUES ($1, 1, 'assistant', $2::text::jsonb, 90, 20, 'claude-sonnet-5-5')`,
          [ctx.id, JSON.stringify(burstBlocks)],
        );
        for (let i = 0; i < 5; i++) {
          await engine.executeRaw(
            `INSERT INTO subagent_tool_executions (job_id, message_idx, ordinal, tool_use_id, tool_name, input, status, output)
             VALUES ($1, 1, $2, $3, 'brain_get_page', $4::text::jsonb, 'complete', $5::text::jsonb)`,
            [ctx.id, i, `d_${i}`, JSON.stringify({ slug: 'notes/missing-example' }), JSON.stringify({ slug: 'notes/missing-example', error: 'not_found' })],
          );
        }

        const client = new ScriptedClient([]);
        const handler = makeSubagentHandler({ engine, client, toolRegistry: [readTool, writeTool] });

        // Resume after Crash (a): 0 suffix writes, balanced closing turn + stop marker persisted
        const r1 = await handler(ctx);
        expect(r1.stop_reason).toBe('doom_loop');
        expect(r1.turns_count).toBe(1);
        expect(r1.tokens).toEqual({ in: 90, out: 20, cache_read: 0, cache_create: 0 });
        expect(r1.doom_loop).toMatchObject({ tool_name: 'brain_get_page', kind: 'error', count: 5, burst: true, ordinal: 4 });
        expect(suffixWrites).toBe(0);
        expect(client.calls).toBe(0);

        // Verify $N::text::jsonb stored a genuine JSONB array (not a double-encoded JSON string!)
        const [metaRow] = await engine.executeRaw<{ kind: string; content_blocks: unknown }>(
          `SELECT jsonb_typeof(content_blocks) AS kind, content_blocks
             FROM subagent_messages WHERE job_id = $1 AND message_idx = 2`,
          [ctx.id],
        );
        expect(metaRow?.kind).toBe('array');
        const blocks = (typeof metaRow!.content_blocks === 'string'
          ? JSON.parse(metaRow!.content_blocks as string)
          : metaRow!.content_blocks) as unknown[];
        expect(blocks.some(b => isDoomLoopStopBlock(b))).toBe(true);

        // Resume after Crash (b): 0 provider calls, identical result
        const r2 = await handler(ctx);
        expect(r2).toEqual(r1);
        expect(client.calls).toBe(0);
      } finally {
        await factory.dispose();
      }
    }, 120_000);

    test('git-backed brain commits one real brain_put_page via writer coordinator before doom-loop stops and skips suffix write', () =>
      managedBrain(async ({ engine, root }) => {
        const prefix = 'notes/agents-example/';
        const writtenSlug = `${prefix}published-example`;
        const skippedSlug = `${prefix}skipped-example`;

        const ctx = await makeJobCtx(engine, {
          prompt: 'write one page then loop on missing page',
          source_id: 'default',
          allowed_slug_prefixes: [`${prefix}*`],
          allowed_tools: ['get_page', 'put_page'],
          require_writes: true,
        });
        const realTools = buildBrainTools({
          subagentId: ctx.id,
          engine,
          config: { engine: engine.kind, embedding_disabled: true },
          sourceId: 'default',
          allowedSlugPrefixes: [`${prefix}*`],
          deferEmbeds: true,
        });

        const client = new ScriptedClient([
          // Turn 1: real committed brain_put_page write through writer coordinator
          {
            content: [{
              type: 'tool_use',
              id: 'w_real',
              name: 'brain_put_page',
              input: {
                slug: writtenSlug,
                type: 'note',
                title: 'Published Before Loop',
                content: '---\ntype: note\ntitle: Published Before Loop\n---\n\nAlice Example recorded this durable note.\n',
              },
            }] as any,
          },
          // Turn 2: 5 identical failing get_page calls + 1 trailing brain_put_page that MUST be skipped!
          {
            content: [
              ...Array.from({ length: 5 }, (_, i) => ({
                type: 'tool_use',
                id: `miss_${i}`,
                name: 'brain_get_page',
                input: { slug: 'notes/does-not-exist-example' },
              })),
              {
                type: 'tool_use',
                id: 'w_skipped',
                name: 'brain_put_page',
                input: {
                  slug: skippedSlug,
                  type: 'note',
                  title: 'Must Never Land',
                  content: '---\ntype: note\ntitle: Must Never Land\n---\n\nShould have been skipped.\n',
                },
              },
            ] as any,
          },
        ]);

        const handler = makeSubagentHandler({ engine, client, toolRegistry: realTools });
        const res = await handler(ctx);
        expect(res.stop_reason).toBe('doom_loop');
        expect(res.turns_count).toBe(2);
        expect(res.pages_attempted).toBe(1);
        expect(res.pages_written).toBe(1);
        expect(res.pages_failed).toBe(0);
        expect(res.doom_loop).toMatchObject({ tool_name: 'brain_get_page', kind: 'error', count: 5, burst: true });

        // Settle managed git publication effects and verify real git commit landed for writtenSlug only
        await settleManagedGitEffects(engine, 'default');
        expect(await engine.getPage(writtenSlug, { sourceId: 'default' })).not.toBeNull();
        expect(await engine.getPage(skippedSlug, { sourceId: 'default' })).toBeNull();
        expect(existsSync(join(root, `${writtenSlug}.md`))).toBe(true);
        expect(existsSync(join(root, `${skippedSlug}.md`))).toBe(false);
        const logOut = await gitAsync(root, 'log', '--oneline', '-n', '5');
        expect(logOut.trim().split('\n').length).toBeGreaterThanOrEqual(2);
      }, {
        databaseUrl,
        setup: ({ root }) => {
          writeFileSync(join(root, '.gitignore'), 'tmp/\n');
          durableGitRepo(root, ['.gitignore']);
        },
      }), 180_000);
  });
}
