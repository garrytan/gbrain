/**
 * Regression suite for GST-4655: strictly opt-in (GBRAIN_F6=1) incremental
 * conversation fact extraction across all incremental page write doors
 * (put_page, edit_page, capture, append_page, put_pages, and incremental sync),
 * on both unmanaged/repo-less and managed/git-backed brains, across PGLite and
 * Postgres (via test/e2e/f6-incremental-extraction-postgres.test.ts).
 */
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { configureGateway, resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { performSync } from '../src/commands/sync/perform.ts';
import { ANCHOR_SLUG, CONVERSATION_FACTS_INTENT, CONVERSATION_FACTS_PROTOCOL, CONVERSATION_FACTS_SOURCE_PREFIX } from '../src/core/facts/conversation-publication.ts';
import { extractIncrementalF6ForMutation, extractIncrementalF6ForSync, resolveF6IncrementalMaxCostUsd } from '../src/core/facts/f6-incremental.ts';
import { BudgetTracker } from '../src/core/budget/budget-tracker.ts';
import type { WriteAuthority, WriteRequest } from '../src/core/persistence/model.ts';
import { prepareMaintenanceMutation } from '../src/core/persistence/prepared-maintenance.ts';
import { findFreshExtractionOutcomes, runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { TERMINAL_AUDIT_SOURCE } from '../src/core/facts/audit-sources.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

afterEach(() => {
  __setChatTransportForTests(null);
  resetGateway();
});

const CONVERSATION_BODY = (extra = '') => [
  '---',
  'title: Weekly product sync',
  'type: conversation',
  'date: 2026-10-12',
  '---',
  '**Alice Example:** We moved the Acme Example quarterly launch from October 15 to November 4.',
  '**Bob Example:** Got it, I will update the roadmap and confirm the November 4 launch date with engineering.',
  '**Alice Example:** Also remember that Acme Example uses blue-green deploys in us-west-2.',
  `**Bob Example:** Logged. I will share the updated launch checklist on Friday.${extra ? ' ' + extra : ''}`,
  '',
].join('\n');

function installStubChat(
  replyFact: (prompt: string) => string | Array<{ fact: string; kind?: string; entity_slug?: string | null; notability?: string }>,
  counter: { calls: number },
  opts: { throwError?: Error } = {},
) {
  configureGateway({
    chat_model: 'anthropic:claude-haiku-4-5',
    embedding_dimensions: 1536,
    env: { ANTHROPIC_API_KEY: 'test-key-placeholder' },
  });
  __setChatTransportForTests(async (req) => {
    counter.calls++;
    if (opts.throwError) throw opts.throwError;
    const prompt = Array.isArray(req.messages)
      ? req.messages.map((m: { content?: unknown }) => typeof m.content === 'string' ? m.content : '').join('\n')
      : '';
    const raw = replyFact(prompt);
    const facts = typeof raw === 'string'
      ? [{ fact: raw, kind: 'fact', confidence: 0.95, entity_slug: null, notability: 'high' }]
      : raw.map(f => ({ kind: 'fact', confidence: 0.95, entity_slug: null, notability: 'high', ...f }));
    return {
      text: JSON.stringify({ facts }),
      blocks: [],
      stopReason: 'end',
      usage: { input_tokens: 120, output_tokens: 60, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'anthropic:claude-haiku-4-5',
      providerId: 'anthropic',
    };
  });
}

async function extractedFacts(engine: BrainEngine, slug: string, sourceId = 'default') {
  return engine.executeRaw<{ fact: string; visibility: string; source: string }>(
    `SELECT fact, visibility, source FROM facts
      WHERE source_id = $1
        AND source_markdown_slug = $2
        AND source LIKE $3
        AND source <> $4
        AND expired_at IS NULL
      ORDER BY row_num`,
    [sourceId, slug, `${CONVERSATION_FACTS_SOURCE_PREFIX}%`, TERMINAL_AUDIT_SOURCE],
  );
}

async function withUnmanagedBrain(
  databaseUrl: string | undefined,
  run: (brain: { engine: BrainEngine; home: string; ctx: (overrides?: Partial<OperationContext>) => OperationContext }) => Promise<void>,
) {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-f6-unmanaged-'));
  try {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        await engine.setConfig('facts.default_visibility', 'world');
        const ctx = (overrides: Partial<OperationContext> = {}): OperationContext => ({
          engine,
          config: { engine: engine.kind, embedding_disabled: true },
          sourceId: 'default',
          remote: false,
          dryRun: false,
          logger: { info() {}, warn() {}, error() {} },
          ...overrides,
        });
        await run({ engine, home, ctx });
      } finally {
        await disposePersistenceConsumer(engine);
        await close();
      }
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function initGitRepo(dir: string) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'pipe' });
}

function commitFile(dir: string, relPath: string, content: string, message: string) {
  const full = join(dir, relPath);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content, 'utf8');
  execFileSync('git', ['add', relPath], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', message], { cwd: dir, stdio: 'pipe' });
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  test(`${backend}: GBRAIN_F6 unset or falsy makes zero LLM calls across incremental writes`, async () => {
    await withUnmanagedBrain(databaseUrl, async ({ engine, home, ctx }) => {
      const counter = { calls: 0 };
      installStubChat(() => 'Acme Example moved launch to November 4.', counter);

      for (const flag of [undefined, '', '0', 'false', 'off']) {
        const label = flag === '' ? 'empty' : (flag ?? 'unset');
        await withEnv({ GBRAIN_F6: flag }, async () => {
          const slug = `conversations/2026-10-12/off-${label}`;
          const putRes = await operationsByName.put_page.handler(ctx({ remote: true }), {
            slug,
            content: CONVERSATION_BODY(),
            request_id: randomUUID(),
            wait_ms: 10000,
          }) as { state?: string; revision?: string };
          expect(putRes.state ?? 'committed').toBe('committed');

          await operationsByName.edit_page.handler(ctx(), {
            slug,
            expected_revision: putRes.revision,
            edits: [{ old_text: 'checklist on Friday.', new_text: 'checklist on Friday morning.' }],
            request_id: randomUUID(),
          });

          await operationsByName.append_page.handler(ctx(), {
            slug,
            text: '\n**Alice Example:** Confirmed Friday morning works for Acme Example.\n',
            request_id: randomUUID(),
            wait_ms: 10000,
          });

          await operationsByName.capture.handler(ctx(), {
            content: CONVERSATION_BODY('Captured off-flag.'),
            slug: `conversations/2026-10-12/cap-${label}`,
            type: 'conversation',
            request_id: randomUUID(),
          });

          await operationsByName.put_pages.handler(ctx(), {
            request_id: randomUUID(),
            pages: [{ slug: `conversations/2026-10-12/batch-${label}`, content: CONVERSATION_BODY('Batch off.') }],
          });
        });
      }

      const repoDir = join(home, 'repo-off');
      mkdirSync(repoDir, { recursive: true });
      initGitRepo(repoDir);
      commitFile(repoDir, 'conversations/2026-10-12/sync-off.md', CONVERSATION_BODY('Sync off.'), 'add conv');
      await withEnv({ GBRAIN_F6: undefined }, async () => {
        await performSync(engine, { repoPath: repoDir, sourceId: 'default', noPull: true, noEmbed: true });
      });

      expect(counter.calls).toBe(0);
      const allConvFacts = await engine.executeRaw<{ id: number }>(
        'SELECT id FROM facts WHERE source LIKE $1',
        [`${CONVERSATION_FACTS_SOURCE_PREFIX}%`],
      );
      expect(allConvFacts).toHaveLength(0);
    });
  }, 60_000);

  test(`${backend}: GBRAIN_F6=1 extracts inline on put_page (local stdio MCP), query finds it immediately, unchanged body skips re-extraction, and no receipt page pollutes pages`, async () => {
    await withUnmanagedBrain(databaseUrl, async ({ engine, ctx }) => {
      const counter = { calls: 0 };
      installStubChat(() => 'Acme Example rescheduled its quarterly launch to November 4 with zero-downtime cutover windows.', counter);

      const slug = 'conversations/2026-10-12/sess-01';
      await withEnv({ GBRAIN_F6: '1' }, async () => {
        const stdioReg = await registerLocalWriter(engine, 'stdio');
        const firstRequestId = randomUUID();
        const putRes = await withVerifiedLocalRegistration(engine, stdioReg, () =>
          operationsByName.put_page.handler(ctx({ remote: true, transport: 'stdio' }), {
            slug,
            content: CONVERSATION_BODY(),
            request_id: firstRequestId,
            wait_ms: 30000,
          }),
        ) as { state?: string; revision?: string };
        expect(putRes.state ?? 'committed').toBe('committed');
        expect(counter.calls).toBeGreaterThanOrEqual(1);

        const facts = await extractedFacts(engine, slug);
        expect(facts.length).toBeGreaterThanOrEqual(1);
        expect(facts[0]!.fact).toContain('November 4');
        expect(facts[0]!.visibility).toBe('world');

        const receiptPages = await engine.listPages({ sourceId: 'default', slugPrefix: 'extracts/' });
        expect(receiptPages).toHaveLength(0);

        const meta: Record<string, unknown> = {};
        const queryRows = await operationsByName.query.handler(ctx({
          remote: true,
          transport: 'stdio',
          emitResponseMeta: (key, value) => { meta[key] = value; },
        }), {
          query: 'zero-downtime cutover windows',
          limit: 5,
        }) as Array<{ result_type?: string; chunk_text?: string }>;
        const retrieval = meta.retrieval as { saved_facts?: Array<{ fact: string }> } | undefined;
        const foundInFactsArm = queryRows.some(r => r.result_type === 'fact' && r.chunk_text?.includes('zero-downtime cutover windows'));
        const foundInSavedFacts = retrieval?.saved_facts?.some(f => f.fact.includes('zero-downtime cutover windows')) === true;
        expect(foundInFactsArm || foundInSavedFacts).toBe(true);

        const callsAfterFirst = counter.calls;
        // 1. Idempotent replay with same request_id makes 0 additional LLM calls
        await withVerifiedLocalRegistration(engine, stdioReg, () =>
          operationsByName.put_page.handler(ctx({ remote: true, transport: 'stdio' }), {
            slug,
            content: CONVERSATION_BODY(),
            request_id: firstRequestId,
            wait_ms: 30000,
          }),
        );
        expect(counter.calls).toBe(callsAfterFirst);

        // 2. Unchanged-body re-put with a new request_id and expected_revision makes 0 additional LLM calls
        await withVerifiedLocalRegistration(engine, stdioReg, () =>
          operationsByName.put_page.handler(ctx({ remote: true, transport: 'stdio' }), {
            slug,
            content: CONVERSATION_BODY(),
            expected_revision: putRes.revision,
            request_id: randomUUID(),
            wait_ms: 30000,
          }),
        );
        expect(counter.calls).toBe(callsAfterFirst);

        // 3. Subsequent bulk extract-conversation-facts (like /finish) skips already-extracted page with 0 LLM calls
        const bulkRes = await runExtractConversationFactsCore(engine, { sourceId: 'default', sleepMs: 0 });
        expect(bulkRes.pages_skipped_completed).toBe(1);
        expect(counter.calls).toBe(callsAfterFirst);

        // 4. Explicit non-blocking wait_ms: 0 skips inline F6 extraction without blocking the write
        await operationsByName.put_page.handler(ctx(), {
          slug: 'conversations/2026-10-12/non-blocking',
          content: CONVERSATION_BODY('non-blocking wait_ms=0'),
          request_id: randomUUID(),
          wait_ms: 0,
        }).catch((err: { code?: string }) => {
          if (err?.code !== 'write_pending') throw err;
        });
        expect(counter.calls).toBe(callsAfterFirst);
      });
    });
  }, 60_000);

  test(`${backend}: GBRAIN_F6=1 extracts on edit_page, append_page, capture, and put_pages`, async () => {
    await withUnmanagedBrain(databaseUrl, async ({ engine, ctx }) => {
      const counter = { calls: 0 };
      installStubChat((prompt) => {
        if (prompt.includes('Tokyo office')) return 'Alice Example opens the Tokyo office in Q1.';
        if (prompt.includes('December 9')) return 'Acme Example delayed the beta freeze to December 9.';
        if (prompt.includes('captured-turn')) return 'Bob Example adopted GraphQL federation for analytics.';
        if (prompt.includes('batch-two')) return 'Acme Example signed a two-year cloud commitment.';
        if (prompt.includes('batch-one')) return 'Alice Example schedules sprint planning on Tuesdays.';
        return 'Acme Example moved launch to November 4.';
      }, counter);

      await withEnv({ GBRAIN_F6: '1' }, async () => {
        const slug = 'conversations/2026-10-12/editable';
        const putRes = await operationsByName.put_page.handler(ctx(), {
          slug,
          content: CONVERSATION_BODY(),
          request_id: randomUUID(),
        }) as { revision?: string };
        const callsAfterPut = counter.calls;
        expect(callsAfterPut).toBeGreaterThanOrEqual(1);

        await operationsByName.edit_page.handler(ctx(), {
          slug,
          expected_revision: putRes.revision,
          edits: [{ old_text: 'checklist on Friday.', new_text: 'checklist on Friday. Also the beta freeze moved to December 9.' }],
          request_id: randomUUID(),
        });
        expect(counter.calls).toBeGreaterThan(callsAfterPut);
        expect((await extractedFacts(engine, slug)).some(f => f.fact.includes('December 9'))).toBe(true);

        const callsAfterEdit = counter.calls;
        await operationsByName.append_page.handler(ctx(), {
          slug,
          text: '\n**Alice Example:** Confirming I will open the Tokyo office in Q1.\n',
          request_id: randomUUID(),
          wait_ms: 10000,
        });
        expect(counter.calls).toBeGreaterThan(callsAfterEdit);
        expect((await extractedFacts(engine, slug)).some(f => f.fact.includes('Tokyo office'))).toBe(true);

        const capSlug = 'conversations/2026-10-12/captured';
        await operationsByName.capture.handler(ctx(), {
          content: CONVERSATION_BODY('captured-turn GraphQL federation'),
          slug: capSlug,
          type: 'conversation',
          request_id: randomUUID(),
        });
        expect((await extractedFacts(engine, capSlug)).some(f => f.fact.includes('GraphQL federation'))).toBe(true);

        const batchSlug1 = 'conversations/2026-10-12/batch-1';
        const batchSlug2 = 'conversations/2026-10-12/batch-2';
        await operationsByName.put_pages.handler(ctx(), {
          request_id: randomUUID(),
          pages: [
            { slug: batchSlug1, content: CONVERSATION_BODY('batch-one') },
            { slug: batchSlug2, content: CONVERSATION_BODY('batch-two') },
          ],
        });
        expect((await extractedFacts(engine, batchSlug1)).length).toBeGreaterThanOrEqual(1);
        expect((await extractedFacts(engine, batchSlug2)).some(f => f.fact.includes('two-year cloud commitment'))).toBe(true);
      });
    });
  }, 60_000);

  test(`${backend}: GBRAIN_F6=1 extracts on unmanaged incremental git sync and respects noExtract / dryRun / no-op sync`, async () => {
    await withUnmanagedBrain(databaseUrl, async ({ engine, home }) => {
      const counter = { calls: 0 };
      installStubChat((prompt) => {
        if (prompt.includes('incremental sync conv')) return 'Bob Example enabled dark mode in the admin console.';
        return 'Acme Example chose Rust for the telemetry collector.';
      }, counter);

      const repoDir = join(home, 'repo-sync');
      mkdirSync(repoDir, { recursive: true });
      initGitRepo(repoDir);
      commitFile(repoDir, 'conversations/2026-10-12/sync-1.md', CONVERSATION_BODY('telemetry collector'), 'initial conv');

      await withEnv({ GBRAIN_F6: '1' }, async () => {
        await performSync(engine, { repoPath: repoDir, sourceId: 'default', noPull: true, noEmbed: true, dryRun: true });
        expect(counter.calls).toBe(0);

        const res1 = await performSync(engine, { repoPath: repoDir, sourceId: 'default', noPull: true, noEmbed: true });
        expect(res1.status).toBe('first_sync');
        expect(counter.calls).toBeGreaterThanOrEqual(1);
        expect((await extractedFacts(engine, 'conversations/2026-10-12/sync-1')).some(f => f.fact.includes('telemetry collector'))).toBe(true);

        const callsAfterFirst = counter.calls;
        const res2 = await performSync(engine, { repoPath: repoDir, sourceId: 'default', noPull: true, noEmbed: true });
        expect(res2.status).toBe('up_to_date');
        expect(counter.calls).toBe(callsAfterFirst);

        commitFile(repoDir, 'conversations/2026-10-12/sync-2.md', CONVERSATION_BODY('skipped by noExtract'), 'second conv');
        await performSync(engine, { repoPath: repoDir, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
        expect(counter.calls).toBe(callsAfterFirst);

        commitFile(repoDir, 'conversations/2026-10-12/sync-3.md', CONVERSATION_BODY('incremental sync conv'), 'third conv');
        const res3 = await performSync(engine, { repoPath: repoDir, sourceId: 'default', noPull: true, noEmbed: true });
        expect(res3.status).toBe('synced');
        expect(counter.calls).toBeGreaterThan(callsAfterFirst);
        expect((await extractedFacts(engine, 'conversations/2026-10-12/sync-3')).length).toBeGreaterThanOrEqual(1);
      });
    });
  }, 60_000);

  test(`${backend}: GBRAIN_F6=1 extracts on managed git-backed brain for CLI put_page and managed incremental sync, while managed local_stdio skips without LLM calls`, async () => {
    await managedBrain(async ({ engine, ctx, root }) => {
      initGitRepo(root);
      commitFile(root, 'README.md', '# Managed brain\n', 'init repo');
      await engine.setConfig('facts.default_visibility', 'world');

      const counter = { calls: 0 };
      installStubChat((prompt) => {
        if (prompt.includes('managed-sync')) return 'Alice Example enabled managed incremental sync extraction.';
        return 'Acme Example runs managed persistence cleanly.';
      }, counter);

      await withEnv({ GBRAIN_F6: '1' }, async () => {
        const cliSlug = 'conversations/2026-10-12/managed-cli';
        await operationsByName.put_page.handler(ctx, {
          slug: cliSlug,
          content: CONVERSATION_BODY('managed-cli'),
          request_id: randomUUID(),
        });
        expect((await extractedFacts(engine, cliSlug)).some(f => f.fact.includes('managed persistence'))).toBe(true);

        const callsBeforeStdio = counter.calls;
        const stdioSlug = 'conversations/2026-10-12/managed-stdio';
        const stdioReg = await registerLocalWriter(engine, 'stdio');
        await withVerifiedLocalRegistration(engine, stdioReg, () =>
          operationsByName.put_page.handler({ ...ctx, remote: true, transport: 'stdio' }, {
            slug: stdioSlug,
            content: CONVERSATION_BODY('managed-stdio'),
            request_id: randomUUID(),
            wait_ms: 30000,
          }),
        );
        // Managed local_stdio skips inline F6 before any LLM call (no trust-posture widening).
        expect(counter.calls).toBe(callsBeforeStdio);
        expect((await extractedFacts(engine, stdioSlug)).length).toBe(0);

        await settleManagedGitEffects(engine);
        const syncSlug = 'conversations/2026-10-12/managed-sync';
        commitFile(root, `${syncSlug}.md`, CONVERSATION_BODY('managed-sync'), 'add managed sync conv');
        const syncRes = await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true });
        expect(['synced', 'first_sync']).toContain(syncRes.status);
        expect((await extractedFacts(engine, syncSlug)).some(f => f.fact.includes('managed incremental sync extraction'))).toBe(true);
      });
    }, { databaseUrl });
  }, 60_000);

  test(`${backend}: fail-open on LLM error, keyless chat unavailable, spend cap exhaustion, and kill-switch without losing page writes`, async () => {
    await withUnmanagedBrain(databaseUrl, async ({ engine, ctx }) => {
      const errCounter = { calls: 0 };
      installStubChat(() => '', errCounter, { throwError: new Error('upstream 503') });
      await withEnv({ GBRAIN_F6: '1' }, async () => {
        const slug = 'conversations/2026-10-12/llm-error';
        const res = await operationsByName.put_page.handler(ctx(), {
          slug,
          content: CONVERSATION_BODY('llm-error'),
          request_id: randomUUID(),
        }) as { state?: string };
        expect(res.state ?? 'committed').toBe('committed');
        expect(await engine.getPage(slug, { sourceId: 'default' })).not.toBeNull();
        expect(errCounter.calls).toBeGreaterThanOrEqual(1);
      });

      __setChatTransportForTests(null);
      resetGateway();
      await withEnv({ GBRAIN_F6: '1', ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: undefined, GEMINI_API_KEY: undefined }, async () => {
        const slug = 'conversations/2026-10-12/keyless';
        const res = await operationsByName.put_page.handler(ctx(), {
          slug,
          content: CONVERSATION_BODY('keyless'),
          request_id: randomUUID(),
        }) as { state?: string };
        expect(res.state ?? 'committed').toBe('committed');
        expect(await engine.getPage(slug, { sourceId: 'default' })).not.toBeNull();
      });

      const capCounter = { calls: 0 };
      installStubChat(() => 'Should never be extracted.', capCounter);
      await withEnv({ GBRAIN_F6: '1', GBRAIN_F6_EXTRACT_CAP_USD: '0' }, async () => {
        const slug = 'conversations/2026-10-12/cap-zero';
        const res = await operationsByName.put_page.handler(ctx(), {
          slug,
          content: CONVERSATION_BODY('cap-zero'),
          request_id: randomUUID(),
        }) as { state?: string };
        expect(res.state ?? 'committed').toBe('committed');
        expect(await engine.getPage(slug, { sourceId: 'default' })).not.toBeNull();
      });
      await withEnv({ GBRAIN_F6: '1', GBRAIN_F6_EXTRACT_CAP_USD: '0.0000001' }, async () => {
        const slug = 'conversations/2026-10-12/cap-tiny';
        const res = await operationsByName.put_page.handler(ctx(), {
          slug,
          content: CONVERSATION_BODY('cap-tiny'),
          request_id: randomUUID(),
        }) as { state?: string };
        expect(res.state ?? 'committed').toBe('committed');
        expect(await engine.getPage(slug, { sourceId: 'default' })).not.toBeNull();
      });
      expect(capCounter.calls).toBe(0);

      await engine.setConfig('facts.extraction_enabled', 'false');
      await withEnv({ GBRAIN_F6: '1' }, async () => {
        const slug = 'conversations/2026-10-12/kill-switch';
        const res = await operationsByName.put_page.handler(ctx(), {
          slug,
          content: CONVERSATION_BODY('kill-switch'),
          request_id: randomUUID(),
        }) as { state?: string };
        expect(res.state ?? 'committed').toBe('committed');
        expect(await engine.getPage(slug, { sourceId: 'default' })).not.toBeNull();
      });
      expect(capCounter.calls).toBe(0);
    });
  }, 60_000);

  test(`${backend}: trust boundaries and page exclusions block untrusted remote HTTP, confined writers, subagents, excluded pages, and tighten private page visibility`, async () => {
    await withUnmanagedBrain(databaseUrl, async ({ engine, ctx }) => {
      const counter = { calls: 0 };
      installStubChat(() => 'Acme Example private milestone.', counter);

      await withEnv({ GBRAIN_F6: '1' }, async () => {
        await engine.executeRaw(
          `INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, grant_types, scope, token_endpoint_auth_method, client_id_issued_at, source_id)
           VALUES ('client-http-f6', 'x', 'HTTP Client', '{}', '{client_credentials}', 'read write', 'client_secret_post', 0, 'default')`,
        );
        await operationsByName.put_page.handler(ctx({
          remote: true,
          transport: 'http',
          auth: {
            token: 'test-oauth-token',
            clientId: 'client-http-f6',
            scopes: ['read', 'write'],
            principal: { kind: 'oauth_client', id: 'client-http-f6' },
          },
        }), {
          slug: 'conversations/2026-10-12/http-remote',
          content: CONVERSATION_BODY('http-remote'),
          request_id: randomUUID(),
        });
        expect(counter.calls).toBe(0);

        const confinedReg = await registerLocalWriter(engine, 'stdio', {
          sourceIds: ['*'],
          operations: null,
          scopes: ['read', 'write'],
          slugPrefixes: ['conversations/'],
        }, true);
        await withVerifiedLocalRegistration(engine, confinedReg, () =>
          operationsByName.put_page.handler(ctx({ remote: true, transport: 'stdio' }), {
            slug: 'conversations/2026-10-12/confined-stdio',
            content: CONVERSATION_BODY('confined-stdio'),
            request_id: randomUUID(),
          }),
        );
        expect(counter.calls).toBe(0);

        const opBoundReg = await registerLocalWriter(engine, 'stdio', {
          sourceIds: ['*'],
          operations: ['put_page'],
          scopes: ['read', 'write'],
          slugPrefixes: null,
        }, true);
        await withVerifiedLocalRegistration(engine, opBoundReg, () =>
          operationsByName.put_page.handler(ctx({ remote: true, transport: 'stdio' }), {
            slug: 'conversations/2026-10-12/op-bound-stdio',
            content: CONVERSATION_BODY('op-bound-stdio'),
            request_id: randomUUID(),
          }),
        );
        expect(counter.calls).toBe(0);

        await operationsByName.put_page.handler(ctx({
          remote: true,
          viaSubagent: true,
          subagentId: 7,
          allowedSlugPrefixes: ['wiki/agents/7/*'],
        }), {
          slug: 'wiki/agents/7/conv',
          content: CONVERSATION_BODY('subagent-conv'),
          request_id: randomUUID(),
        });
        expect(counter.calls).toBe(0);

        const excludedCases: Array<{ slug: string; content: string }> = [
          { slug: 'wiki/agents/scratch-conv', content: CONVERSATION_BODY('agent-scratch') },
          {
            slug: 'conversations/2026-10-12/dream-gen',
            content: CONVERSATION_BODY('dream').replace('date: 2026-10-12', 'date: 2026-10-12\ndream_generated: true'),
          },
          {
            slug: 'conversations/2026-10-12/opt-out-backstop',
            content: CONVERSATION_BODY('optout').replace('date: 2026-10-12', 'date: 2026-10-12\nfacts_backstop: false'),
          },
          {
            slug: 'conversations/2026-10-12/opt-out-parseable',
            content: CONVERSATION_BODY('noparse').replace('date: 2026-10-12', 'date: 2026-10-12\nconversation_parseable: false'),
          },
          {
            slug: 'people/alice-example',
            content: '---\ntitle: Alice Example\ntype: person\n---\n**Alice Example:** Works at Acme Example.\n**Bob Example:** Engineering lead.\n',
          },
        ];
        for (const c of excludedCases) {
          await operationsByName.put_page.handler(ctx(), {
            slug: c.slug,
            content: c.content,
            request_id: randomUUID(),
          });
        }
        expect(counter.calls).toBe(0);

        const privateSlug = 'conversations/2026-10-12/private-sync';
        await operationsByName.put_page.handler(ctx(), {
          slug: privateSlug,
          content: CONVERSATION_BODY('private-only').replace('date: 2026-10-12', 'date: 2026-10-12\nvisibility: private'),
          request_id: randomUUID(),
        });
        expect(counter.calls).toBeGreaterThanOrEqual(1);
        const privFacts = await extractedFacts(engine, privateSlug);
        expect(privFacts.length).toBeGreaterThanOrEqual(1);
        expect(privFacts.every(f => f.visibility === 'private')).toBe(true);
      });
    });
  }, 60_000);

  test(`${backend}: unmanaged unconfined local_stdio extracts inline, while prepareMaintenanceMutation keeps refusing remote local_stdio on managed brains`, async () => {
    await withUnmanagedBrain(databaseUrl, async ({ engine, ctx }) => {
      const counter = { calls: 0 };
      installStubChat(() => 'Bob Example verified unmanaged stdio extraction.', counter);
      const stdioReg = await registerLocalWriter(engine, 'stdio', {
        sourceIds: ['*'],
        operations: null,
        scopes: ['read', 'write'],
        slugPrefixes: null,
      }, true);
      await withEnv({ GBRAIN_F6: '1' }, async () => {
        const slug = 'conversations/2026-10-12/unmanaged-stdio';
        await withVerifiedLocalRegistration(engine, stdioReg, () =>
          operationsByName.put_page.handler(ctx({ remote: true, transport: 'stdio' }), {
            slug,
            content: CONVERSATION_BODY('unmanaged-stdio'),
            request_id: randomUUID(),
          }),
        );
        expect(counter.calls).toBeGreaterThanOrEqual(1);
        expect((await extractedFacts(engine, slug)).some(f => f.fact.includes('unmanaged stdio extraction'))).toBe(true);
      });
    });

    await managedBrain(async ({ engine, ctx, root }) => {
      initGitRepo(root);
      commitFile(root, 'README.md', '# Managed guard test\n', 'init repo');
      const reg = await registerLocalWriter(engine, 'stdio', {
        sourceIds: ['*'],
        operations: null,
        scopes: ['read', 'write'],
        slugPrefixes: null,
      }, true);
      const src = await engine.readSourceIncarnation('default');
      const row: WriteRequest = {
        id: randomUUID(),
        principal_kind: 'local_stdio',
        principal_id: reg.id,
        request_id: randomUUID(),
        operation: 'submit_job',
        source_id: 'default',
        source_incarnation: src!.incarnation,
        page_id: null,
        slug: ANCHOR_SLUG,
        worktree_id: null,
        topology_generation: null,
        digest: 'test-digest',
        intent: { kind: CONVERSATION_FACTS_INTENT, protocol: CONVERSATION_FACTS_PROTOCOL, entries: [] },
        authority: {
          version: 1,
          principal: { kind: 'local_stdio', id: reg.id },
          remote: true,
          sourceId: 'default',
          sourceIncarnation: src!.incarnation,
          scopes: ['read', 'write'],
          operations: null,
          slugPrefixes: null,
        },
        sequence: 1,
        state: 'running',
        execution_token: null,
        claim_expires_at: null,
        recovery: null,
        recovery_bytes: 0,
        intent_bytes: 64,
        terminal_reservation: 0,
        outcome: null,
        error_code: null,
        error_message: null,
        blocked_reason: null,
        compacted: false,
        publication_started: false,
        created_at: new Date(),
        updated_at: new Date(),
        completed_at: null,
      };
      await expect(prepareMaintenanceMutation(engine, row, ctx.config)).rejects.toThrow(/Remote maintenance publication/);
      await disposePersistenceConsumer(engine).catch(() => {});
    }, { databaseUrl });
  }, 60_000);

  test(`${backend}: respects exhausted wait budget and GBRAIN_F6_INCREMENTAL_MAX_SYNC_SLUGS cap`, async () => {
    await withUnmanagedBrain(databaseUrl, async ({ engine, ctx }) => {
      const counter = { calls: 0 };
      installStubChat(
        (prompt) => prompt.includes('slug-1')
          ? 'Acme Example shipped sync cap one.'
          : 'Acme Example shipped sync cap two.',
        counter,
      );

      // 1. Exhausted remainingWaitMs skips before any LLM call.
      await withEnv({ GBRAIN_F6: '1', GBRAIN_F6_EXTRACT_CAP_USD: '0.50' }, async () => {
        const dummyRow = {
          operation: 'put_page',
          state: 'committed',
          outcome: { status: 'created' },
          source_id: 'default',
          slug: 'conversations/2026-10-12/wait-budget',
          principal_kind: 'local_cli',
          authority: {
            version: 1,
            principal: { kind: 'local_cli', id: 'cli' },
            remote: false,
            sourceId: 'default',
            sourceIncarnation: 'inc-1',
            scopes: ['read', 'write'],
            operations: null,
            slugPrefixes: null,
          },
          intent: {},
        } as unknown as WriteRequest;
        const res = await extractIncrementalF6ForMutation(ctx(), dummyRow, { wireWaitMs: 500, remainingWaitMs: 0 });
        expect(res).toEqual({ ran: false, skipped: 'wait_budget_exhausted' });
        expect(counter.calls).toBe(0);
      });

      // 2. Sync slug cap bounds how many changed pages are inspected and extracted per sync.
      await withEnv({ GBRAIN_F6: '0' }, async () => {
        for (const n of [1, 2, 3]) {
          await operationsByName.put_page.handler(ctx(), {
            slug: `conversations/2026-10-12/cap-slug-${n}`,
            content: CONVERSATION_BODY(`slug-${n}`),
            request_id: randomUUID(),
          });
        }
      });
      expect(counter.calls).toBe(0);

      await withEnv({ GBRAIN_F6: '1', GBRAIN_F6_EXTRACT_CAP_USD: '0.50', GBRAIN_F6_INCREMENTAL_MAX_SYNC_SLUGS: '1' }, async () => {
        const syncRes = await extractIncrementalF6ForSync(engine, {
          sourceId: 'default',
          pagesAffected: [
            'conversations/2026-10-12/cap-slug-1',
            'conversations/2026-10-12/cap-slug-2',
            'conversations/2026-10-12/cap-slug-3',
          ],
          since: new Date(Date.now() - 60_000).toISOString(),
          changedCount: 3,
          firstSync: false,
        });
        expect(syncRes?.ran).toBe(true);
        expect(syncRes?.pagesProcessed).toBe(1);
        expect(counter.calls).toBe(1);
      });
    });
  }, 60_000);

  test(`${backend}: Astra security/correctness invariants (sidecar block, stale revision, guest source, malformed cap, CLI sync grant, noEmbed, budget cost, managed dry-run preflight)`, async () => {
    // 1. Malformed GBRAIN_F6_EXTRACT_CAP_USD fails closed.
    for (const bad of ['abc', '-1', '0.1usd', 'NaN', 'Infinity']) {
      expect(resolveF6IncrementalMaxCostUsd({ GBRAIN_F6_EXTRACT_CAP_USD: bad })).toEqual({
        cap: 0,
        explicit: true,
        invalid: true,
      });
    }

    await withUnmanagedBrain(databaseUrl, async ({ engine, home, ctx }) => {
      const counter = { calls: 0 };
      installStubChat(() => 'Acme Example confirmed the security hardening checklist.', counter);

      // 2. local_stdio put_page referencing a real raw_transcript sidecar in sync.repo_path never reads/extracts it.
      const repoDir = join(home, 'sidecar-repo');
      mkdirSync(repoDir, { recursive: true });
      writeFileSync(
        join(repoDir, 'restricted.md'),
        '**Alice Example:** Secret sidecar token alpha-9999.\n**Bob Example:** Do not disclose alpha-9999.\n',
      );
      await engine.setConfig('sync.repo_path', repoDir);
      await engine.setConfig('persistence.unbound_write', 'database_only');

      const stdioReg = await registerLocalWriter(engine, 'stdio', {
        sourceIds: ['*'],
        operations: null,
        scopes: ['read', 'write'],
        slugPrefixes: null,
      }, true);

      await withEnv({ GBRAIN_F6: '1', GBRAIN_F6_EXTRACT_CAP_USD: '0.50' }, async () => {
        await withVerifiedLocalRegistration(engine, stdioReg, () =>
          operationsByName.put_page.handler(ctx({ remote: true, transport: 'stdio' }), {
            slug: 'conversations/2026-10-12/sidecar-attempt',
            content: [
              '---',
              'title: Sidecar probe',
              'type: conversation',
              'date: 2026-10-12',
              'raw_transcript: restricted.md',
              '---',
              '**Alice Example:** Public summary line.',
              '**Bob Example:** Public reply line.',
              '',
            ].join('\n'),
            request_id: randomUUID(),
          }),
        );
        expect(counter.calls).toBe(0);
        const sidecarAudit = await engine.executeRaw<{ n: number }>(
          `SELECT count(*)::int AS n FROM facts WHERE source_id='default' AND source_markdown_slug=$1`,
          ['conversations/2026-10-12/sidecar-attempt'],
        );
        expect(Number(sidecarAudit[0]?.n ?? 0)).toBe(0);
      });

      // 3. Stale revision bound to WriteRequest with REAL source incarnation passes authorizeFactsBackstop
      //    and skips on revision mismatch; lockPageGuard also rejects stale revision under lock;
      //    findFreshExtractionOutcomes({ allowSidecar: false }) never follows sidecars;
      //    internal put_page intents (managed_file_repair / fence_repair) and expired sync deadlines skip with 0 LLM calls.
      await withEnv({ GBRAIN_F6: '0' }, async () => {
        await operationsByName.put_page.handler(ctx(), {
          slug: 'conversations/2026-10-12/rev-check',
          content: CONVERSATION_BODY('rev-check'),
          request_id: randomUUID(),
        });
      });
      await withEnv({ GBRAIN_F6: '1' }, async () => {
        const snap = await engine.readPageSnapshot('conversations/2026-10-12/rev-check', { sourceId: 'default' });
        const [committedRow] = await engine.executeRaw<WriteRequest>(
          `SELECT * FROM persistence_requests WHERE source_id='default' AND slug=$1 AND state='committed' ORDER BY sequence DESC LIMIT 1`,
          ['conversations/2026-10-12/rev-check'],
        );
        expect(committedRow).toBeDefined();
        const staleRow: WriteRequest = {
          ...committedRow!,
          outcome: { ...(committedRow!.outcome ?? {}), status: 'created_or_updated', revision: 'stale-revision-does-not-match' },
        };
        const revRes = await extractIncrementalF6ForMutation(ctx(), staleRow);
        expect(revRes).toEqual({ ran: false, skipped: 'ineligible' });
        expect(counter.calls).toBe(0);

        // Direct lockPageGuard check under advisory lock: mismatched revision skips with 0 LLM calls.
        let lockGuardSawRevision = '';
        const lockRes = await runExtractConversationFactsCore(engine, {
          sourceId: 'default',
          slugs: ['conversations/2026-10-12/rev-check'],
          sleepMs: 0,
          skipReceiptPage: true,
          lockPageGuard: (_page, rev) => {
            lockGuardSawRevision = rev;
            return rev === 'stale-revision-does-not-match';
          },
        });
        expect(lockGuardSawRevision).toBe(snap!.revision);
        expect(lockRes.pages_processed).toBe(0);
        expect(lockRes.pages_skipped).toBeGreaterThanOrEqual(1);
        expect(counter.calls).toBe(0);

        // findFreshExtractionOutcomes with allowSidecar: false ignores raw_transcript sidecar bytes.
        const sidecarPage = await engine.getPage('conversations/2026-10-12/sidecar-attempt', { sourceId: 'default' });
        const freshNoSidecar = await findFreshExtractionOutcomes(engine, 'default', [sidecarPage!], { allowSidecar: false });
        expect(freshNoSidecar.size).toBe(0);

        // Internal put_page intents (managed_file_repair / fence_repair) never trigger F6.
        for (const intent of [{ kind: 'managed_file_repair' }, { fence_repair: { reason: 'unparseable' } }]) {
          const internalRow = {
            ...staleRow,
            outcome: { status: 'updated', revision: snap!.revision },
            intent,
          } as unknown as WriteRequest;
          expect(await extractIncrementalF6ForMutation(ctx(), internalRow)).toBeNull();
        }
        expect(counter.calls).toBe(0);

        // Expired deadlineAtMs on extractIncrementalF6ForSync skips before any LLM call.
        const expiredRes = await extractIncrementalF6ForSync(engine, {
          sourceId: 'default',
          pagesAffected: ['conversations/2026-10-12/rev-check'],
          since: null,
          changedCount: 1,
          firstSync: false,
          deadlineAtMs: Date.now() - 1000,
        });
        expect(expiredRes).toEqual({ ran: false, skipped: 'wait_budget_exhausted' });
        expect(counter.calls).toBe(0);
      });

      // 4. Malformed GBRAIN_F6_EXTRACT_CAP_USD skips with invalid_cap and 0 LLM calls.
      await withEnv({ GBRAIN_F6: '1', GBRAIN_F6_EXTRACT_CAP_USD: '0.1usd' }, async () => {
        const res = await extractIncrementalF6ForSync(engine, {
          sourceId: 'default',
          pagesAffected: ['conversations/2026-10-12/rev-check'],
          since: null,
          changedCount: 1,
          firstSync: false,
        });
        expect(res).toEqual({ ran: false, skipped: 'invalid_cap' });
        expect(counter.calls).toBe(0);
      });

      // 5. Canonical guest source (config.guest=true, not config.role='guest') is skipped on sync.
      await engine.updateSourceConfig('default', { guest: true });
      try {
        await withEnv({ GBRAIN_F6: '1' }, async () => {
          const res = await extractIncrementalF6ForSync(engine, {
            sourceId: 'default',
            pagesAffected: ['conversations/2026-10-12/rev-check'],
            since: null,
            changedCount: 1,
            firstSync: false,
          });
          expect(res).toEqual({ ran: false, skipped: 'guest_source' });
          expect(counter.calls).toBe(0);
        });
      } finally {
        await engine.updateSourceConfig('default', { guest: false });
      }

      // 6. Operation-bound local_cli registration (missing extract_facts) is skipped on sync.
      const opBoundCli = await registerLocalWriter(engine, 'cli', {
        sourceIds: ['*'],
        operations: ['submit_job'],
        scopes: ['read', 'write'],
        slugPrefixes: null,
      }, true);
      await withEnv({ GBRAIN_F6: '1' }, async () => {
        const res = await withVerifiedLocalRegistration(engine, opBoundCli, () =>
          extractIncrementalF6ForSync(engine, {
            sourceId: 'default',
            pagesAffected: ['conversations/2026-10-12/rev-check'],
            since: null,
            changedCount: 1,
            firstSync: false,
          }),
        );
        expect(res).toEqual({ ran: false, skipped: 'operation_bound_client' });
        expect(counter.calls).toBe(0);
      });

      // 7. External BudgetTracker records spend delta into result.spent_usd AND noEmbed leaves embeddings null.
      const tracker = new BudgetTracker({ maxCostUsd: 1.0, label: 'test-external' });
      const extRes = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slugs: ['conversations/2026-10-12/rev-check'],
        sleepMs: 0,
        budgetTracker: tracker,
        skipReceiptPage: true,
        noEmbed: true,
      });
      expect(extRes.facts_inserted).toBeGreaterThanOrEqual(1);
      expect(extRes.spent_usd).toBeDefined();
      expect(extRes.spent_usd!).toBeGreaterThanOrEqual(0);
      const extFacts = await engine.executeRaw<{ has_emb: boolean }>(
        `SELECT (embedding IS NOT NULL) AS has_emb FROM facts WHERE source_id='default' AND source_markdown_slug=$1 AND source LIKE $2`,
        ['conversations/2026-10-12/rev-check', `${CONVERSATION_FACTS_SOURCE_PREFIX}%`],
      );
      expect(extFacts.length).toBeGreaterThanOrEqual(1);
      expect(extFacts.every(r => r.has_emb === false)).toBe(true);
    });

    // 8. Managed dry-run preflight enforces active source even when GBRAIN_F6 is off,
    //    AND managed sync fallback ignores non-sync HTTP writes (only extracts managed_sync_import rows).
    await managedBrain(async ({ engine, ctx, root }) => {
      initGitRepo(root);
      commitFile(root, 'README.md', '# Managed dry-run preflight\n', 'init');
      await withEnv({ GBRAIN_F6: '0' }, async () => {
        await expect(
          runExtractConversationFactsCore(engine, { sourceId: 'nonexistent-source', dryRun: true }),
        ).rejects.toThrow(/not active|missing or archived/i);
      });

      const counter = { calls: 0 };
      installStubChat(() => 'Acme Example isolated managed sync receipts.', counter);
      const since = new Date(Date.now() - 5000).toISOString();
      await withEnv({ GBRAIN_F6: '1' }, async () => {
        // Put a conversation page as a remote HTTP caller (must NOT be extracted by HTTP hook or by managed sync fallback).
        await operationsByName.put_page.handler({ ...ctx, remote: true, transport: 'http' }, {
          slug: 'conversations/2026-10-12/http-concurrent',
          content: CONVERSATION_BODY('http-concurrent'),
          request_id: randomUUID(),
        });
        expect(counter.calls).toBe(0);
        const syncRes = await extractIncrementalF6ForSync(engine, {
          sourceId: 'default',
          pagesAffected: [],
          since,
          changedCount: 1,
          firstSync: false,
        });
        expect(syncRes).toEqual({ ran: false, skipped: 'no_changed_pages' });
        expect(counter.calls).toBe(0);
      });
      await disposePersistenceConsumer(engine).catch(() => {});
    }, { databaseUrl });
  }, 60_000);
}
