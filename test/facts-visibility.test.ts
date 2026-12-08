/**
 * v0.31 Phase 6 — visibility ACL parity with takes (D21).
 *
 * Pins: visibility column is private/world; remote (untrusted) callers see
 * world-only when the recall op enforces the filter. Local CLI sees all.
 */

import { describe, test, expect, beforeAll, afterAll, afterEach } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import {
  resolveDefaultVisibility,
  resolveVisibilityParam,
  FACTS_DEFAULT_VISIBILITY_KEY,
} from '../src/core/facts/visibility.ts';
import { runFactsBackstop } from '../src/core/facts/backstop.ts';
import { __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import {
  markShortLivedCliProcess,
  __resetShortLivedCliForTests,
} from '../src/core/facts/cli-process-mode.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { asOwner } from './helpers/owner-tier.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await asOwner(engine, tx => tx.insertFact(
    { fact: 'world-visible', kind: 'fact', entity_slug: 'vis-test', source: 'test', visibility: 'world' },
    { source_id: 'default' },
  ));
  await asOwner(engine, tx => tx.insertFact(
    { fact: 'private-only', kind: 'fact', entity_slug: 'vis-test', source: 'test', visibility: 'private' },
    { source_id: 'default' },
  ));
});

afterAll(async () => {
  await engine.disconnect();
});

describe('visibility column', () => {
  test('insertFact stores visibility in DB', async () => {
    const rows = await engine.executeRaw<{ visibility: string }>(
      `SELECT visibility FROM facts WHERE entity_slug = 'vis-test'`,
    );
    const tiers = rows.map(r => r.visibility).sort();
    expect(tiers).toEqual(['private', 'world']);
  });

  test('listFactsByEntity with visibility=[world] returns only world rows', async () => {
    const rows = await engine.listFactsByEntity('default', 'vis-test', { visibility: ['world'] });
    expect(rows.length).toBe(1);
    expect(rows[0].fact).toBe('world-visible');
    expect(rows[0].visibility).toBe('world');
  });

  test('listFactsByEntity with visibility=[private,world] returns both', async () => {
    const rows = await engine.listFactsByEntity('default', 'vis-test', { visibility: ['private', 'world'] });
    expect(rows.length).toBe(2);
  });

  test('listFactsByEntity with no visibility filter returns all', async () => {
    const rows = await engine.listFactsByEntity('default', 'vis-test');
    expect(rows.length).toBe(2);
  });
});

describe('recall op visibility enforcement', () => {
  test('remote=true → only world facts in payload', async () => {
    const result = await dispatchToolCall(engine, 'recall', { entity: 'vis-test' }, {
      remote: true,
      sourceId: 'default',
    });
    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(result.content[0].text);
    expect(payload.facts.length).toBe(1);
    expect(payload.facts[0].fact).toBe('world-visible');
  });

  test('remote=false → all visibility tiers in payload', async () => {
    const result = await dispatchToolCall(engine, 'recall', { entity: 'vis-test' }, {
      remote: false,
      sourceId: 'default',
    });
    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(result.content[0].text);
    expect(payload.facts.length).toBe(2);
  });
});

// ── [ENG-8] facts.default_visibility — the ONE resolver helper ──────────────

describe('resolveDefaultVisibility [ENG-8]', () => {
  afterEach(async () => {
    await engine.unsetConfig(FACTS_DEFAULT_VISIBILITY_KEY);
  });

  test('unset config → private (fail-closed floor)', async () => {
    expect(await resolveDefaultVisibility(engine)).toBe('private');
  });

  test('world opt-in resolves world (whitespace/case tolerant)', async () => {
    await engine.setConfig(FACTS_DEFAULT_VISIBILITY_KEY, 'world');
    expect(await resolveDefaultVisibility(engine)).toBe('world');
    await engine.setConfig(FACTS_DEFAULT_VISIBILITY_KEY, '  WORLD ');
    expect(await resolveDefaultVisibility(engine)).toBe('world');
  });

  test('invalid config value → private', async () => {
    await engine.setConfig(FACTS_DEFAULT_VISIBILITY_KEY, 'everyone');
    expect(await resolveDefaultVisibility(engine)).toBe('private');
  });

  test('config read failure → private (never widen on error)', async () => {
    const broken = { getConfig: async () => { throw new Error('db down'); } } as unknown as BrainEngine;
    expect(await resolveDefaultVisibility(broken)).toBe('private');
  });
});

describe('resolveVisibilityParam — explicit caller value ALWAYS wins [ENG-8]', () => {
  afterEach(async () => {
    await engine.unsetConfig(FACTS_DEFAULT_VISIBILITY_KEY);
  });

  test("explicit 'private' beats a world default", async () => {
    await engine.setConfig(FACTS_DEFAULT_VISIBILITY_KEY, 'world');
    expect(await resolveVisibilityParam(engine, 'private')).toBe('private');
  });

  test("explicit 'world' beats the private floor", async () => {
    expect(await resolveVisibilityParam(engine, 'world')).toBe('world');
  });

  test('unset resolves the config default (the old ternary coerced this to private)', async () => {
    await engine.setConfig(FACTS_DEFAULT_VISIBILITY_KEY, 'world');
    expect(await resolveVisibilityParam(engine, undefined)).toBe('world');
    expect(await resolveVisibilityParam(engine, null)).toBe('world');
  });

  test('unset with no config → private', async () => {
    expect(await resolveVisibilityParam(engine, undefined)).toBe('private');
  });

  test('garbage values stay private even with a world default (fail-closed)', async () => {
    await engine.setConfig(FACTS_DEFAULT_VISIBILITY_KEY, 'world');
    expect(await resolveVisibilityParam(engine, 'banana')).toBe('private');
    expect(await resolveVisibilityParam(engine, 42)).toBe('private');
  });
});

describe('ontology_propose visibility site (operations.ts ~:5812) [ENG-8]', () => {
  afterEach(async () => {
    await engine.unsetConfig(FACTS_DEFAULT_VISIBILITY_KEY);
  });

  async function propose(entity: string, value: string, visibility?: string) {
    const result = await dispatchToolCall(engine, 'ontology_propose', {
      entity,
      dimension: 'role',
      value,
      ...(visibility ? { visibility } : {}),
    }, { remote: false, sourceId: 'default' });
    expect(result.isError).toBeFalsy();
    const rows = await engine.executeRaw<{ visibility: string }>(
      `SELECT visibility FROM facts WHERE entity_slug = $1 AND dimension = 'role' AND value = $2`,
      [entity, value],
    );
    expect(rows.length).toBe(1);
    return rows[0].visibility;
  }

  test('unset + no config → private (historic behavior preserved)', async () => {
    expect(await propose('people/ont-a', 'advisor')).toBe('private');
  });

  test('unset + world config → world (the config default finally reaches the op)', async () => {
    await engine.setConfig(FACTS_DEFAULT_VISIBILITY_KEY, 'world');
    expect(await propose('people/ont-b', 'advisor')).toBe('world');
  });

  test('explicit private wins over world config default', async () => {
    await engine.setConfig(FACTS_DEFAULT_VISIBILITY_KEY, 'world');
    expect(await propose('people/ont-c', 'advisor', 'private')).toBe('private');
  });

  test('explicit world wins over the private floor', async () => {
    expect(await propose('people/ont-d', 'advisor', 'world')).toBe('world');
  });
});

describe('backstop minion-payload visibility site (backstop.ts queue mode) [ENG-8]', () => {
  // The backstop gates on extraction availability before enqueueing; this
  // block asserts the minion PAYLOAD, not availability — stub the chat
  // transport so the gate passes regardless of shard env keys.
  beforeAll(() => {
    __setChatTransportForTests(async () => ({
      text: '[]',
      blocks: [{ type: 'text', text: '[]' }],
      stopReason: 'end' as const,
      usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'anthropic:claude-sonnet-4-6',
      providerId: 'anthropic',
    }));
  });
  afterAll(() => { __setChatTransportForTests(null); });
  afterEach(async () => {
    __resetShortLivedCliForTests();
    await engine.unsetConfig(FACTS_DEFAULT_VISIBILITY_KEY);
    await engine.executeRaw(`DELETE FROM minion_jobs WHERE name = 'facts-absorb'`).catch(() => {});
  });

  async function submitAndReadPayload(slug: string, visibility?: 'private' | 'world', frontmatter: Record<string, unknown> = {}) {
    markShortLivedCliProcess(); // route queue mode through the durable minion job
    const r = await runFactsBackstop(
      {
        slug,
        type: 'note',
        compiled_truth: `An eligible note body for ${slug}. ${'Enough prose to clear the minimum body length gate. '.repeat(3)}`,
        frontmatter,
      },
      {
        engine,
        sourceId: 'default',
        sessionId: null,
        source: 'mcp:put_page',
        mode: 'queue',
        ...(visibility ? { visibility } : {}),
      },
    );
    expect(r.mode).toBe('queue');
    expect((r as { enqueued: boolean }).enqueued).toBe(true);
    const rows = await engine.executeRaw<{ data: unknown }>(
      `SELECT data FROM minion_jobs WHERE name = 'facts-absorb'`,
    );
    const payloads = rows.map((row) =>
      (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) as { slug: string; visibility: string },
    );
    const mine = payloads.find((p) => p.slug === slug);
    expect(mine).toBeDefined();
    return mine!.visibility;
  }

  test('caller-unset visibility resolves the world config default at submit time', async () => {
    await engine.setConfig(FACTS_DEFAULT_VISIBILITY_KEY, 'world');
    expect(await submitAndReadPayload('wiki/notes/vis-default-world')).toBe('world');
  });

  test('explicit private wins over a world config default', async () => {
    await engine.setConfig(FACTS_DEFAULT_VISIBILITY_KEY, 'world');
    expect(await submitAndReadPayload('wiki/notes/vis-explicit-private', 'private')).toBe('private');
  });

  test('caller-unset + no config → private (historic behavior preserved)', async () => {
    expect(await submitAndReadPayload('wiki/notes/vis-floor')).toBe('private');
  });

  test('page frontmatter visibility=private tightens over a world config default (GST-5496)', async () => {
    await engine.setConfig(FACTS_DEFAULT_VISIBILITY_KEY, 'world');
    expect(await submitAndReadPayload('wiki/notes/vis-frontmatter-private', undefined, { visibility: 'private' })).toBe('private');
  });

  test('extract-conversation-facts inherits world for open conversations under world default while keeping private chat sources private (GST-5496)', async () => {
    await engine.setConfig(FACTS_DEFAULT_VISIBILITY_KEY, 'world');
    await engine.putPage('people/dana-example', {
      type: 'person',
      title: 'Dana Example',
      compiled_truth: '# Dana Example\n\nEnergy systems researcher.',
    });
    const chatBody = [
      '**Alice Example** (2026-05-10 9:00 AM): Did you watch the public solar manufacturing interview with Dana Example?',
      '**Bob Example** (2026-05-10 9:02 AM): Yes, Dana Example discussed solar manufacturing economics and grid storage in detail.',
    ].join('\n');
    await engine.putPage('conversations/public-forum-example', {
      type: 'conversation',
      title: 'Public Forum Discussion',
      compiled_truth: chatBody,
    });
    await engine.putPage('conversations/private-dm-example', {
      type: 'conversation',
      title: 'Private DM Discussion',
      compiled_truth: chatBody,
      frontmatter: { visibility: 'private' },
    });

    try {
      const pubRes = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: 'conversations/public-forum-example',
        sleepMs: 0,
        noEmbed: true,
        extractor: async () => [{ fact: 'Dana Example discussed solar manufacturing in a public interview', kind: 'event', entity_slug: 'people/dana-example', source: 'cli:extract-conversation-facts', confidence: 0.95, notability: 'high' }],
      });
      expect(pubRes.facts_inserted).toBe(1);

      const privRes = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: 'conversations/private-dm-example',
        sleepMs: 0,
        noEmbed: true,
        extractor: async () => [{ fact: 'Dana Example sent private follow-up notes after the solar interview', kind: 'event', entity_slug: 'people/dana-example', source: 'cli:extract-conversation-facts', confidence: 0.95, notability: 'high' }],
      });
      expect(privRes.facts_inserted).toBe(1);

      const rows = await engine.executeRaw<{ source_markdown_slug: string; visibility: string }>(
        `SELECT source_markdown_slug, visibility FROM facts WHERE source = 'cli:extract-conversation-facts' ORDER BY source_markdown_slug`,
      );
      expect(rows).toEqual([
        { source_markdown_slug: 'conversations/private-dm-example', visibility: 'private' },
        { source_markdown_slug: 'conversations/public-forum-example', visibility: 'world' },
      ]);
    } finally {
      await engine.executeRaw(`DELETE FROM facts WHERE source = 'cli:extract-conversation-facts'`).catch(() => {});
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'extract-conversation-facts'`).catch(() => {});
    }
  });
});
