/**
 * GST-6367 regression tests:
 *   1. Gemini-shape context_pack calls (entities: ['acme-router', 'http3']) on a
 *      code/PR/conversation brain with no exact-title entity page must return
 *      schema-valid non-empty cards + text via zero-LLM scoped keyword/source
 *      fallback, while keeping privacy, source-scope, quarantine, and true-miss
 *      invariants intact.
 *   2. context_pack must never emit false-positive onboard_stale_chunks or
 *      onboard_no_takes coaching notices, and non-interactive / env-muted runs
 *      (GBRAIN_NO_ONBOARD_NUDGE=1|true, GBRAIN_NON_INTERACTIVE=1) must suppress
 *      stdio onboarding coaching notices cleanly.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import { dispatchToolCall, __resetBackupNoticeForTests, type ToolResult } from '../src/mcp/dispatch.ts';
import { STARTER_OPS } from '../src/mcp/surface.ts';
import { RESPONSE_SCHEMAS } from '../src/core/verbs.ts';
import { validateAgainstSchema } from '../src/core/verbs/conformance.ts';
import { estimateTokens } from '../src/core/search/token-budget.ts';
import {
  __resetMcpOnboardingForTests,
  __warmOnboardingCacheForTests,
} from '../src/core/onboard/mcp-onboarding.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import type { GBrainConfig } from '../src/core/config.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  __resetMcpOnboardingForTests();
  __resetBackupNoticeForTests();
  __resetPrivateVisibilityCacheForTests();
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  // A real brain always has this row; without it every saved-fact read is refused.
  await engine.executeRaw('INSERT INTO trust_policy_state (id, generation) VALUES (1, 0) ON CONFLICT (id) DO NOTHING');
  __resetMcpOnboardingForTests();
  __resetBackupNoticeForTests();
  __resetPrivateVisibilityCacheForTests();
});

const STARTER = new Set(STARTER_OPS);

function parseBody(res: ToolResult): any {
  expect(res.isError ?? false).toBe(false);
  return JSON.parse((res.content[0] as { text: string }).text);
}

function noticeCodes(res: ToolResult): string[] {
  return ((res._meta?.gbrain_notices ?? []) as Array<{ code: string }>).map(n => n.code);
}

async function seedRepoBrain(): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO sources (id, name, config) VALUES
      ('gstack-code-acme-router-12345678', 'gstack-code-acme-router-12345678', '{"federated":true,"strategy":"code"}'),
      ('gstack-code-zephyr-net-abcdef12', 'gstack-code-zephyr-net-abcdef12', '{"federated":true,"strategy":"code"}'),
      ('secret-vault', 'secret-vault', '{"federated":false}')
     ON CONFLICT (id) DO NOTHING`,
  );

  // Default source: PR notes + prior-ticket conversation (no exact page titled "acme-router" or "http3")
  await engine.putPage('notes/pr-42-sse-body-limit', {
    type: 'note',
    title: 'PR #42: Bound SSE POST body size in acme-router',
    compiled_truth: 'acme-router SSE handler enforces a 4 MiB request body bound using io.LimitReader.',
    timeline: '',
  }, { sourceId: 'default' });
  await installFixtureChunks(engine, 'notes/pr-42-sse-body-limit', [
    { chunk_index: 0, chunk_text: 'acme-router SSE handler enforces a 4 MiB request body bound using io.LimitReader.', chunk_source: 'compiled_truth', token_count: 16 },
  ], { sourceId: 'default' });

  await engine.putPage('conversations/ticket-1-acme-router', {
    type: 'conversation',
    title: 'Session notes for acme-router http3 transport',
    compiled_truth: 'Investigated acme-router http3 frame limits and stream reset handling.',
    timeline: '',
  }, { sourceId: 'default' });
  await installFixtureChunks(engine, 'conversations/ticket-1-acme-router', [
    { chunk_index: 0, chunk_text: 'Investigated acme-router http3 frame limits and stream reset handling.', chunk_source: 'compiled_truth', token_count: 12 },
  ], { sourceId: 'default' });

  // Code source for acme-router
  await engine.putPage('code/server/http3-go', {
    type: 'code',
    title: 'server/http3.go',
    compiled_truth: 'package server // http3 stream frame decoder and header size check for acme-router',
    timeline: '',
  }, { sourceId: 'gstack-code-acme-router-12345678' });
  await installFixtureChunks(engine, 'code/server/http3-go', [
    { chunk_index: 0, chunk_text: 'package server http3 stream frame decoder and header size check for acme-router', chunk_source: 'compiled_truth', token_count: 14 },
  ], { sourceId: 'gstack-code-acme-router-12345678' });

  // Code source for zephyr-net whose text does NOT repeat the hyphenated repo slug
  await engine.putPage('code/transport/dialer-go', {
    type: 'code',
    title: 'transport/dialer.go',
    compiled_truth: 'package transport // connection pooling and dial timeout logic',
    timeline: '',
  }, { sourceId: 'gstack-code-zephyr-net-abcdef12' });
  await installFixtureChunks(engine, 'code/transport/dialer-go', [
    { chunk_index: 0, chunk_text: 'package transport connection pooling and dial timeout logic', chunk_source: 'compiled_truth', token_count: 10 },
  ], { sourceId: 'gstack-code-zephyr-net-abcdef12' });

  // Private page in default source (must NEVER leak to remote callers)
  await engine.putPage('notes/private-acme-secret', {
    type: 'note',
    title: 'Private acme-router credentials note',
    compiled_truth: 'PRIVATE-CANARY-9911 acme-router internal token notes.',
    timeline: '',
    frontmatter: { visibility: 'private' },
  }, { sourceId: 'default' });
  await installFixtureChunks(engine, 'notes/private-acme-secret', [
    { chunk_index: 0, chunk_text: 'PRIVATE-CANARY-9911 acme-router internal token notes.', chunk_source: 'compiled_truth', token_count: 10 },
  ], { sourceId: 'default' });

  // Unauthorized source page (must NEVER leak outside allowedSources)
  await engine.putPage('notes/secret-vault-guide', {
    type: 'note',
    title: 'Secret Vault Guide',
    compiled_truth: 'SECRET-VAULT-CANARY-7722 secret-vault confidential architecture.',
    timeline: '',
  }, { sourceId: 'secret-vault' });
  await installFixtureChunks(engine, 'notes/secret-vault-guide', [
    { chunk_index: 0, chunk_text: 'SECRET-VAULT-CANARY-7722 secret-vault confidential architecture.', chunk_source: 'compiled_truth', token_count: 10 },
  ], { sourceId: 'secret-vault' });
}

describe('GST-6367 Bug 1a: Gemini-shape context_pack fallback on non-entity repo/topic brains', () => {
  test('array-of-strings entities matching repo/topic pages return schema-valid non-empty cards and text', async () => {
    await seedRepoBrain();
    const res = await dispatchToolCall(
      engine as never,
      'context_pack',
      { entities: ['acme-router', 'http3'] },
      {
        remote: true,
        transport: 'stdio',
        sourceId: 'default',
        allowedOps: STARTER,
        surface: 'starter',
        localFederatedSourceIds: ['default', 'gstack-code-acme-router-12345678', 'gstack-code-zephyr-net-abcdef12'],
      },
    );
    const body = parseBody(res);
    expect(body.protocol_version).toBe(1);
    expect(validateAgainstSchema(body, RESPONSE_SCHEMAS.context_pack)).toEqual([]);
    expect(body.cards.length).toBeGreaterThan(0);
    expect(body.text.length).toBeGreaterThan(0);
    expect(body.text).toContain('## Standing entities');
    // Privacy invariant: private page must never appear for remote callers
    expect(JSON.stringify(body)).not.toContain('PRIVATE-CANARY-9911');
    expect(body.cards.some((c: any) => c.slug === 'notes/private-acme-secret')).toBe(false);
    // Source-scope invariant: unauthorized source never leaks
    expect(JSON.stringify(body)).not.toContain('SECRET-VAULT-CANARY-7722');
  });

  test('budget_tokens is still strictly enforced on fallback cards', async () => {
    await seedRepoBrain();
    const res = await dispatchToolCall(
      engine as never,
      'context_pack',
      { entities: ['acme-router', 'http3'], budget_tokens: 120 },
      {
        remote: true,
        transport: 'stdio',
        sourceId: 'default',
        allowedOps: STARTER,
        surface: 'starter',
        localFederatedSourceIds: ['default', 'gstack-code-acme-router-12345678'],
      },
    );
    const body = parseBody(res);
    expect(validateAgainstSchema(body, RESPONSE_SCHEMAS.context_pack)).toEqual([]);
    expect(body.cards.length).toBeGreaterThan(0);
    expect(estimateTokens(body.text)).toBeLessThanOrEqual(120);
    expect(body.budget_used).toBeLessThanOrEqual(120);
  });

  test('source-name fallback surfaces pages from an authorized code source whose slug matches the entity', async () => {
    await seedRepoBrain();
    const res = await dispatchToolCall(
      engine as never,
      'context_pack',
      { entities: ['zephyr-net'] },
      {
        remote: true,
        transport: 'stdio',
        sourceId: 'default',
        allowedOps: STARTER,
        surface: 'starter',
        localFederatedSourceIds: ['default', 'gstack-code-zephyr-net-abcdef12'],
      },
    );
    const body = parseBody(res);
    expect(validateAgainstSchema(body, RESPONSE_SCHEMAS.context_pack)).toEqual([]);
    expect(body.cards.length).toBeGreaterThan(0);
    expect(body.cards[0].source_id).toBe('gstack-code-zephyr-net-abcdef12');
    expect(body.text).toContain('code/transport/dialer-go');
  });

  test('quarantined exact entity in a secondary federated source stays withheld without keyword fallback', async () => {
    await seedRepoBrain();
    await engine.putPage(
      'people/fed-quarantined',
      {
        type: 'person',
        title: 'Fed Quarantined',
        compiled_truth: 'Secondary federated quarantined canary.',
        timeline: '',
        frontmatter: { quarantine: true },
      },
      { sourceId: 'gstack-code-acme-router-12345678' },
    );
    await engine.putPage(
      'notes/mentions-fed-q',
      {
        type: 'note',
        title: 'Notes mentioning Fed Quarantined',
        compiled_truth: 'Mentions Fed Quarantined in default source.',
        timeline: '',
      },
      { sourceId: 'default' },
    );

    const body = parseBody(await dispatchToolCall(
      engine as never,
      'context_pack',
      { entities: ['Fed Quarantined'] },
      {
        remote: true,
        transport: 'stdio',
        sourceId: 'default',
        allowedOps: STARTER,
        surface: 'starter',
        localFederatedSourceIds: ['default', 'gstack-code-acme-router-12345678'],
      },
    ));
    expect(body.cards).toEqual([]);
  });

  test('source-name listPages fallback never leaks pinned-question pages and skips real QuarantineMarker objects', async () => {
    await seedRepoBrain();
    await engine.putPage(
      'questions/private-review-12345678',
      {
        type: 'question',
        title: 'Private owner review question',
        compiled_truth: 'PRIVATE-QUESTION-CANARY',
        timeline: '',
        frontmatter: { pinned_question: { scope: 'default' } },
      },
      { sourceId: 'gstack-code-zephyr-net-abcdef12' },
    );
    await engine.putPage(
      'code/transport/junk-quarantined',
      {
        type: 'code',
        title: 'Quarantined Junk Page',
        compiled_truth: 'QUARANTINE-OBJECT-CANARY',
        timeline: '',
        frontmatter: { quarantine: { reason: 'junk_pattern', detail: 'cloudflare', assessed_at: '2026-12-11T00:00:00Z' } },
      },
      { sourceId: 'gstack-code-zephyr-net-abcdef12' },
    );

    const body = parseBody(await dispatchToolCall(
      engine as never,
      'context_pack',
      { entities: ['zephyr-net'], include_private: true },
      {
        remote: false,
        transport: 'stdio',
        sourceId: 'default',
        allowedOps: STARTER,
        surface: 'starter',
        localFederatedSourceIds: ['default', 'gstack-code-zephyr-net-abcdef12'],
      },
    ));
    expect(body.cards.length).toBeGreaterThan(0);
    expect(body.text).not.toContain('PRIVATE-QUESTION-CANARY');
    expect(body.text).not.toContain('QUARANTINE-OBJECT-CANARY');
    expect(body.cards.every((c: { type?: string }) => c.type !== 'question')).toBe(true);
  });

  test('strict keyword hits and matching source names outrank relaxed OR title matches and honor hard excludes', async () => {
    await seedRepoBrain();
    // 4 unrelated pages matching only the first word "Alice" in their titles
    for (let i = 1; i <= 4; i++) {
      await engine.putPage(
        `notes/alice-meeting-${i}`,
        { type: 'note', title: `Alice weekly sync ${i}`, compiled_truth: 'Routine standup notes.', timeline: '' },
        { sourceId: 'default' },
      );
    }
    // Strict all-terms body hit for "Alice Plumbus"
    await engine.putPage(
      'architecture/plumbus-body-only',
      { type: 'code', title: 'Subsystem Design', compiled_truth: 'Alice Plumbus owns the router cache.', timeline: '' },
      { sourceId: 'default' },
    );
    await installFixtureChunks(engine, 'architecture/plumbus-body-only', [
      { chunk_index: 0, chunk_text: 'Alice Plumbus owns the router cache.', chunk_source: 'compiled_truth', token_count: 8 },
    ], { sourceId: 'default' });

    const strictBody = parseBody(await dispatchToolCall(
      engine as never,
      'context_pack',
      { entities: ['Alice Plumbus'] },
      {
        remote: true,
        transport: 'stdio',
        sourceId: 'default',
        allowedOps: STARTER,
        surface: 'starter',
        localFederatedSourceIds: ['default'],
      },
    ));
    expect(strictBody.cards.map((c: { slug: string }) => c.slug)).toEqual(['architecture/plumbus-body-only']);

    // Relaxed single-token OR title hits must never surface unrelated pages for a missing/restricted multi-word entity
    const noRelaxedLeak = parseBody(await dispatchToolCall(
      engine as never,
      'context_pack',
      { entities: ['Alice Nonexistent'] },
      {
        remote: true,
        transport: 'stdio',
        sourceId: 'default',
        allowedOps: STARTER,
        surface: 'starter',
        localFederatedSourceIds: ['default'],
      },
    ));
    expect(noRelaxedLeak.cards).toEqual([]);

    // Hard-excluded slugs (.raw/, attachments/, atoms/_*) must not crowd out real pages in source-name fallback
    await engine.putPage('.raw/dump-1', { type: 'note', title: 'Raw Dump', compiled_truth: 'raw sidecar', timeline: '' }, { sourceId: 'gstack-code-zephyr-net-abcdef12' });
    await engine.putPage('attachments/binary-meta', { type: 'note', title: 'Binary Meta', compiled_truth: 'attachment', timeline: '' }, { sourceId: 'gstack-code-zephyr-net-abcdef12' });
    await engine.putPage('atoms/_culled/retired-1', { type: 'note', title: 'Retired Atom', compiled_truth: 'retired stub', timeline: '' }, { sourceId: 'gstack-code-zephyr-net-abcdef12' });

    const srcBody = parseBody(await dispatchToolCall(
      engine as never,
      'context_pack',
      { entities: ['zephyr-net'] },
      {
        remote: true,
        transport: 'stdio',
        sourceId: 'default',
        allowedOps: STARTER,
        surface: 'starter',
        localFederatedSourceIds: ['default', 'gstack-code-zephyr-net-abcdef12'],
      },
    ));
    expect(srcBody.cards.some((c: { slug: string }) => c.slug === 'code/transport/dialer-go')).toBe(true);
    expect(srcBody.cards.some((c: { slug: string }) => c.slug.startsWith('.raw/') || c.slug.startsWith('attachments/') || c.slug.startsWith('atoms/_'))).toBe(false);
  });

  test('truly nonexistent entities and unauthorized source names stay empty without leaking', async () => {
    await seedRepoBrain();
    const miss = parseBody(await dispatchToolCall(
      engine as never,
      'context_pack',
      { entities: ['nonexistent-zxq999'] },
      {
        remote: true,
        transport: 'stdio',
        sourceId: 'default',
        allowedOps: STARTER,
        surface: 'starter',
        localFederatedSourceIds: ['default', 'gstack-code-acme-router-12345678'],
      },
    ));
    expect(miss.cards).toEqual([]);
    expect(miss.text).toBe('');

    const unauth = parseBody(await dispatchToolCall(
      engine as never,
      'context_pack',
      { entities: ['secret-vault'] },
      {
        remote: true,
        transport: 'stdio',
        sourceId: 'default',
        allowedOps: STARTER,
        surface: 'starter',
        localFederatedSourceIds: ['default', 'gstack-code-acme-router-12345678'],
      },
    ));
    expect(unauth.cards).toEqual([]);
    expect(JSON.stringify(unauth)).not.toContain('SECRET-VAULT-CANARY-7722');
  });

  test('quarantined exact entity stays withheld and never falls back to surface quarantined content', async () => {
    await seedRepoBrain();
    await engine.putPage('people/quarantined-example', {
      type: 'person',
      title: 'Quarantined Example',
      compiled_truth: 'QUARANTINE-CANARY-8833 quarantined payload.',
      timeline: '',
      frontmatter: { quarantine: true },
    }, { sourceId: 'default' });
    await installFixtureChunks(engine, 'people/quarantined-example', [
      { chunk_index: 0, chunk_text: 'QUARANTINE-CANARY-8833 quarantined payload.', chunk_source: 'compiled_truth', token_count: 6 },
    ], { sourceId: 'default' });

    const body = parseBody(await dispatchToolCall(
      engine as never,
      'context_pack',
      { entities: ['Quarantined Example'] },
      {
        remote: true,
        transport: 'stdio',
        sourceId: 'default',
        allowedOps: STARTER,
        surface: 'starter',
      },
    ));
    expect(body.cards).toEqual([]);
    expect(JSON.stringify(body)).not.toContain('QUARANTINE-CANARY-8833');
  });

  test('exact entity matches still take precedence without running keyword fallback', async () => {
    await seedRepoBrain();
    await engine.putPage('projects/acme-router', {
      type: 'project',
      title: 'acme-router',
      compiled_truth: 'Exact canonical project page for acme-router.',
      timeline: '',
    }, { sourceId: 'default' });
    const body = parseBody(await dispatchToolCall(
      engine as never,
      'context_pack',
      { entities: ['acme-router'] },
      {
        remote: true,
        transport: 'stdio',
        sourceId: 'default',
        allowedOps: STARTER,
        surface: 'starter',
        localFederatedSourceIds: ['default', 'gstack-code-acme-router-12345678'],
      },
    ));
    expect(body.cards.map((c: any) => c.slug)).toEqual(['projects/acme-router']);
  });
});

describe('GST-6367 Bug 1b: no false-positive onboarding coaching on context_pack + clean non-interactive/env mute', () => {
  async function inHome<T>(fn: () => Promise<T>, env: Record<string, string | undefined> = {}): Promise<T> {
    const home = mkdtempSync(join(tmpdir(), 'gb-gst6367-onboard-'));
    try {
      return await withEnv({
        GBRAIN_HOME: home,
        GBRAIN_NO_ONBOARD_NUDGE: undefined,
        GBRAIN_NON_INTERACTIVE: undefined,
        ...env,
      }, fn);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  test('context_pack never emits onboard_stale_chunks or onboard_no_takes coaching notices', async () => {
    const fakeKey = ['sk', 'test', String(Date.now())].join('-');
    await inHome(async () => {
      await seedRepoBrain();
      await __warmOnboardingCacheForTests(engine as never);
      const config = { engine: 'pglite', embedding_model: 'openai:text-embedding-3-small' } as GBrainConfig;
      const res = await dispatchToolCall(
        engine as never,
        'context_pack',
        { entities: ['acme-router'] },
        {
          remote: true,
          transport: 'stdio',
          sourceId: 'default',
          allowedOps: STARTER,
          surface: 'starter',
          config,
          localFederatedSourceIds: ['default', 'gstack-code-acme-router-12345678'],
        },
      );
      const codes = noticeCodes(res);
      expect(codes).not.toContain('onboard_stale_chunks');
      expect(codes).not.toContain('onboard_no_takes');
    }, { OPENAI_API_KEY: fakeKey });
  });

  test('GBRAIN_NO_ONBOARD_NUDGE=true and GBRAIN_NON_INTERACTIVE=1 silence stdio MCP onboarding coaching notices', async () => {
    const fakeKey = ['sk', 'test', String(Date.now())].join('-');
    for (const env of [
      { GBRAIN_NO_ONBOARD_NUDGE: 'true', OPENAI_API_KEY: fakeKey },
      { GBRAIN_NON_INTERACTIVE: '1', OPENAI_API_KEY: fakeKey },
    ]) {
      await inHome(async () => {
        await seedRepoBrain();
        await __warmOnboardingCacheForTests(engine as never);
        const config = { engine: 'pglite', embedding_model: 'openai:text-embedding-3-small' } as GBrainConfig;
        const r1 = await dispatchToolCall(engine as never, 'recall', { query: 'acme-router' }, {
          remote: true, transport: 'stdio', sourceId: 'default', allowedOps: STARTER, surface: 'starter', config,
        });
        const r2 = await dispatchToolCall(engine as never, 'list_pages', {}, {
          remote: true, transport: 'stdio', sourceId: 'default', allowedOps: STARTER, surface: 'starter', config,
        });
        const allCodes = [...noticeCodes(r1), ...noticeCodes(r2)];
        expect(allCodes.filter(c => c.startsWith('onboard_') || c === 'first_run_decisions' || c === 'features_auto_fix')).toEqual([]);
      }, env);
    }
  });
});
