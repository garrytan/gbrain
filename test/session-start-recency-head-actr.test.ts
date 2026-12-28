/**
 * GST-5461 (sb2-03 Step 1): Quiet-weekend blank-board fix, protected 25%
 * recency head, capture-cluster ACT-R scoring, and security/privacy/fence
 * invariants on real PGLite (zero DB migrations, zero Rust changes).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/operations.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { KNOWN_CONFIG_KEYS } from '../src/core/config.ts';
import {
  getBrainHotMemoryMeta,
  readHotMemoryRanking,
  __resetHotMemoryCacheForTests,
} from '../src/core/facts/meta-hook.ts';
import {
  assembleTurnContext,
  assembleContextPack,
  type TurnContextFact,
} from '../src/core/context/turn-context.ts';
import { composeSessionStart } from '../src/core/context/session-start-output.ts';
import { makeContextPackIpcHandler } from '../src/mcp/context-pack-handler.ts';
import { turnContextWithBrief } from '../src/mcp/resolve-ipc-binding.ts';
import { withTrustPromotion, withWriteTrust } from '../src/core/persistence/context.ts';
import type { TrustTier } from '../src/core/trust/tier.ts';
import { operationsByName } from '../src/core/operations.ts';
import { CONVERSATION_FACTS_SOURCE_PREFIX } from '../src/core/facts/audit-sources.ts';

const RANKING_KEY = 'context.hot_memory.ranking';
const SESSION_ONLY_KEY = 'context.hot_memory.session_only';
const TEST_IPC_SIG = 'test';
const noop = { info: () => {}, warn: () => {}, error: () => {} };

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  __resetHotMemoryCacheForTests();
  await engine.executeRaw('DELETE FROM write_gate_receipts').catch(() => {});
  await engine.executeRaw('DELETE FROM derivation_inputs').catch(() => {});
  await engine.executeRaw('DELETE FROM facts');
  await engine.executeRaw('DELETE FROM pages');
  await engine.unsetConfig(RANKING_KEY);
  await engine.unsetConfig(SESSION_ONLY_KEY);
  await engine.unsetConfig('trust.agent_activation');
});

async function seedFact(
  text: string,
  opts: {
    kind?: 'fact' | 'preference' | 'event' | 'commitment' | 'belief' | 'idea';
    entity?: string | null;
    visibility?: 'world' | 'private';
    sourceSession?: string | null;
    source?: string;
    confidence?: number;
    tier?: TrustTier;
    createdAt?: Date;
    validFrom?: Date | null;
    sourceMarkdownSlug?: string | null;
    rowNum?: number | null;
    sourceId?: string;
  } = {},
): Promise<number> {
  const sourceId = opts.sourceId ?? 'default';
  const tier = opts.tier ?? 'user_confirmed';
  const writeTier: TrustTier = tier === 'user_confirmed' ? 'operator_curated' : tier;
  const { id } = await engine.transaction((tx) =>
    withWriteTrust(tx, { tier: writeTier, origin: { channel: tier === 'external_untrusted' ? 'webhook' : 'sync' } }, () =>
      tx.insertFact(
        {
          fact: text,
          kind: opts.kind ?? 'preference',
          entity_slug: opts.entity === undefined ? 'people/alice-example' : opts.entity,
          visibility: opts.visibility ?? 'world',
          source: opts.source ?? 'hook:writeback',
          source_session: opts.sourceSession ?? null,
          confidence: opts.confidence ?? 0.9,
          valid_from: opts.validFrom === undefined ? (opts.createdAt ?? new Date()) : opts.validFrom,
        },
        { source_id: sourceId },
      ),
    ),
  );
  if (tier === 'user_confirmed') {
    await engine.transaction((tx) =>
      withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw("UPDATE facts SET trust_tier = 'user_confirmed' WHERE id = $1", [id])),
    );
  }
  if (opts.createdAt) {
    await engine.executeRaw('UPDATE facts SET created_at = $1 WHERE id = $2', [opts.createdAt, id]);
  }
  if (opts.sourceMarkdownSlug !== undefined || opts.rowNum !== undefined) {
    await engine.executeRaw(
      'UPDATE facts SET source_markdown_slug = $1, row_num = $2 WHERE id = $3',
      [opts.sourceMarkdownSlug ?? null, opts.rowNum ?? null, id],
    );
  }
  return id;
}

async function flagFact(id: number, family = 'standing_instruction'): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO write_gate_receipts (target_table, target_id, source_id, content_hash, tier, detector_version, verdict, reason_families)
     VALUES ('facts', $1, 'default', md5($1 || 'facts'), 'agent_written', 1, 'flag', ARRAY[$2]::text[])
     ON CONFLICT DO NOTHING`,
    [String(id), family],
  );
}

function makeCtx(overrides: Partial<OperationContext> = {}): OperationContext {
  return {
    engine,
    config: {} as GBrainConfig,
    logger: noop,
    dryRun: false,
    remote: true,
    sourceId: 'default',
    ...overrides,
  };
}

function daysAgo(days: number, now = new Date()): Date {
  return new Date(now.getTime() - days * 86_400_000);
}

function hoursAgo(hours: number, now = new Date()): Date {
  return new Date(now.getTime() - hours * 3_600_000);
}

describe('sb2-03 Step 1: config registration & quiet-weekend recovery', () => {
  test('KNOWN_CONFIG_KEYS includes context.hot_memory.ranking', () => {
    expect(KNOWN_CONFIG_KEYS).toContain(RANKING_KEY);
  });

  test('quiet weekend: unset default recency_head recovers standing preferences; explicit recent restores legacy 24h-only blank board', async () => {
    const now = new Date();
    await seedFact('Alice prefers concise bullet agendas', { createdAt: daysAgo(3, now), validFrom: daysAgo(3, now) });
    await seedFact('Acme-example ships on Tuesdays', { createdAt: daysAgo(14, now), validFrom: daysAgo(14, now) });
    await seedFact('Fund-a quarterly updates go out on Fridays', { createdAt: daysAgo(45, now), validFrom: daysAgo(45, now) });

    const packHandler = makeContextPackIpcHandler(engine, 'default');

    // GST-5786 default (unset -> 'recency_head'): recovers all 3 standing preferences with lanes.
    const defaultPack = await packHandler({
      kind: 'context_pack', protocol: 2, secret: TEST_IPC_SIG, sessionId: 'sess-monday', trigger: 'session-start:startup',
    });
    expect(defaultPack).not.toBeNull();
    expect(defaultPack!.factsCount).toBe(3);
    const facts = defaultPack!.facts as Array<TurnContextFact & { lane?: string }>;
    expect(facts[0]!.fact).toContain('Alice prefers concise bullet agendas');
    expect(facts[0]!.lane).toBe('recent_head');
    expect(facts.map((f) => f.fact)).toEqual(expect.arrayContaining([
      expect.stringContaining('Alice prefers concise bullet agendas'),
      expect.stringContaining('Acme-example ships on Tuesdays'),
      expect.stringContaining('Fund-a quarterly updates go out on Fridays'),
    ]));

    // Surface scope discipline (Opus Medium #5): passive MCP _meta without allowWidenedFallback
    // does NOT inflate idle brains with 90d backfill even under default recency_head.
    const passiveMeta = await getBrainHotMemoryMeta('get_stats', makeCtx({ sessionId: 'sess-monday' }));
    expect(passiveMeta).toBeUndefined();

    // Explicit opt-out ('recent'): restores legacy 24h-only blank board (0 hot facts).
    await engine.setConfig(RANKING_KEY, 'recent');
    const legacyPack = await packHandler({
      kind: 'context_pack', protocol: 2, secret: TEST_IPC_SIG, sessionId: 'sess-monday', trigger: 'session-start:startup',
    });
    expect(legacyPack).not.toBeNull();
    expect(legacyPack!.factsCount).toBe(0);
    expect(legacyPack!.facts ?? []).toHaveLength(0);

    // Unsetting the key returns to default recency_head.
    await engine.unsetConfig(RANKING_KEY);
    const restoredPack = await packHandler({
      kind: 'context_pack', protocol: 2, secret: TEST_IPC_SIG, sessionId: 'sess-monday', trigger: 'session-start:startup',
    });
    expect(restoredPack).not.toBeNull();
    expect(restoredPack!.factsCount).toBe(3);
  });

  test('Choice D1: unset default recency_head keeps 1 session fact first and backfills open spots from 90d history, unless session_only is on or recent opts out', async () => {
    const now = new Date();
    for (let i = 1; i <= 6; i++) {
      await seedFact(`Historical standing note ${i} for acme-example`, {
        createdAt: daysAgo(5 * i, now),
        validFrom: daysAgo(5 * i, now),
        sourceSession: `sess-old-${i}`,
      });
    }
    await seedFact('Current session decision: ship Step 1 first', {
      createdAt: hoursAgo(1, now),
      validFrom: hoursAgo(1, now),
      sourceSession: 'sess-now',
    });

    const packHandler = makeContextPackIpcHandler(engine, 'default');

    // Default (unset -> recency_head) keeps session fact first and backfills the remaining 6 spots.
    const d1 = await packHandler({ kind: 'context_pack', protocol: 2, secret: TEST_IPC_SIG, sessionId: 'sess-now', trigger: 'session-start:startup' });
    expect(d1).not.toBeNull();
    expect(d1!.factsCount).toBe(7);
    const facts = d1!.facts as Array<TurnContextFact & { lane?: string }>;
    expect(facts[0]!.fact).toContain('Current session decision: ship Step 1 first');
    expect(facts[0]!.lane).toBe('session');
    expect(facts[1]!.lane).toBe('recent_head');
    expect(facts[2]!.lane).toBe('recent_head');
    expect(facts[3]!.lane).toBe('reinforced');

    // Explicit legacy 'recent' opt-out collapses to 1 row without lane metadata when session has 1 fact.
    await engine.setConfig(RANKING_KEY, 'recent');
    const legacy = await packHandler({ kind: 'context_pack', protocol: 2, secret: TEST_IPC_SIG, sessionId: 'sess-now', trigger: 'session-start:startup' });
    expect(legacy).not.toBeNull();
    expect(legacy!.factsCount).toBe(1);
    expect((legacy!.facts![0] as TurnContextFact & { lane?: string }).lane).toBeUndefined();

    // Strict single-session mode still honored under default recency_head.
    await engine.unsetConfig(RANKING_KEY);
    await engine.setConfig(SESSION_ONLY_KEY, 'true');
    const strict = await packHandler({ kind: 'context_pack', protocol: 2, secret: TEST_IPC_SIG, sessionId: 'sess-now', trigger: 'session-start:startup' });
    expect(strict).not.toBeNull();
    expect(strict!.factsCount).toBe(1);
    expect(strict!.facts![0]!.fact).toContain('Current session decision: ship Step 1 first');
  });
});

describe('sb2-03 Step 1: protected 25% recency head & budget trimmer harmony', () => {
  test('fresh 1h events stay pinned in top 25% head above older high-confidence facts and survive turn-context budget trimming (default unset)', async () => {
    const now = new Date();

    // 8 older high-confidence confirmed preferences (20..55d ago).
    for (let i = 1; i <= 8; i++) {
      await seedFact(`Older confirmed preference ${i}: ${'detail '.repeat(25)}`, {
        kind: 'fact',
        confidence: 1.0,
        tier: 'user_confirmed',
        createdAt: daysAgo(15 + i * 5, now),
        validFrom: daysAgo(15 + i * 5, now),
      });
    }
    // 3 fresh 1h..3h agent_written events with LOWER raw confidence (0.75).
    await seedFact('Fresh event 3h ago: Bob-example joined design review', {
      kind: 'event', confidence: 0.75, tier: 'agent_written', createdAt: hoursAgo(3, now), validFrom: hoursAgo(3, now),
    });
    await seedFact('Fresh event 2h ago: Alice-example approved launch checklist', {
      kind: 'event', confidence: 0.75, tier: 'agent_written', createdAt: hoursAgo(2, now), validFrom: hoursAgo(2, now),
    });
    await seedFact('Fresh event 1h ago: Deployed staging build v2', {
      kind: 'event', confidence: 0.75, tier: 'agent_written', createdAt: hoursAgo(1, now), validFrom: hoursAgo(1, now),
    });

    const pack = await assembleContextPack(engine, { sourceId: 'default', untrusted: false });
    expect(pack.facts).toHaveLength(10);
    const head3 = pack.facts!.slice(0, 3);
    expect(head3.map((f) => f.fact)).toEqual([
      'Fresh event 1h ago: Deployed staging build v2',
      'Fresh event 2h ago: Alice-example approved launch checklist',
      'Fresh event 3h ago: Bob-example joined design review',
    ]);
    expect(head3.map((f) => (f as TurnContextFact & { lane?: string }).lane)).toEqual([
      'recent_head', 'recent_head', 'recent_head',
    ]);

    // Tight byte budget in turn-context evicts tail facts FIRST even though fresh events have lower confidence.
    const trimmedTurn = await assembleTurnContext(engine, {
      sourceId: 'default',
      window: [{ role: 'user', text: 'what is happening right now' }],
      maxBytes: 1500,
    });
    expect(trimmedTurn.degradedReason).toBe('budget_trimmed');
    expect(trimmedTurn.text).toContain('Fresh event 1h ago: Deployed staging build v2');
    expect(trimmedTurn.text).toContain('Fresh event 2h ago: Alice-example approved launch checklist');
    expect(trimmedTurn.text).toContain('Fresh event 3h ago: Bob-example joined design review');
    expect(Buffer.byteLength(trimmedTurn.text, 'utf8')).toBeLessThanOrEqual(1500);

    // Harmony with #11172 SessionStart binary-search hook budget fitter (Claude Code chars + Codex UTF-8 bytes):
    // when trimmed tightly, protected recency-head facts survive while tail facts are shed first.
    const longCore = '# Core Memory\n\n' + 'Standing architecture notes for acme-example. '.repeat(180);
    for (const harness of ['claude-code', 'codex'] as const) {
      const composed = composeSessionStart({
        coreText: longCore,
        sections: [],
        blocks: [{ key: 'pack', priority: 45, text: pack.text, kind: 'pack' }],
        harness,
        limit: 9600,
      });
      expect(composed.trimmed).toBe(true);
      expect(composed.text).toContain('Fresh event 1h ago: Deployed staging build v2');
      expect(composed.text).toContain('Fresh event 2h ago: Alice-example approved launch checklist');
      expect(composed.text).toContain('Fresh event 3h ago: Bob-example joined design review');
      if (harness === 'claude-code') expect(composed.text.length).toBeLessThanOrEqual(9600);
      else expect(Buffer.byteLength(composed.text, 'utf8')).toBeLessThanOrEqual(9600);
    }
  });
});

describe('sb2-03 Step 1: capture-cluster ACT-R lift & security/privacy/fence invariants', () => {
  test('repeated cross-day capture cluster beats 1x passing note; same-day duplicate spam gives 0 extra days', async () => {
    const now = new Date();
    await engine.setConfig(RANKING_KEY, 'recency_head');

    // Fill the 3 recency-head spots with fresh events so tail ranking is directly tested.
    for (let h = 1; h <= 3; h++) {
      await seedFact(`Fresh head anchor ${h}`, { kind: 'event', tier: 'agent_written', createdAt: hoursAgo(h, now), validFrom: hoursAgo(h, now) });
    }
    // 1x passing preference from 10 days ago.
    await seedFact('One-off passing note from 10 days ago', {
      kind: 'preference', tier: 'agent_written', confidence: 0.9, createdAt: daysAgo(10, now), validFrom: daysAgo(10, now),
    });
    // 3x repeated preference across 3 distinct UTC days (35d, 15d, 2d ago).
    for (const d of [35, 15, 2]) {
      await seedFact('Standing preference: always write concise SQL migrations', {
        kind: 'preference', tier: 'agent_written', confidence: 0.9, createdAt: daysAgo(d, now), validFrom: daysAgo(d, now),
      });
    }
    // 5x same-day duplicate burst from 25 days ago (must count as 0 corroboration days!).
    // From noon UTC, so the five minutes never run into the next day.
    const burstStart = daysAgo(25, now).setUTCHours(12, 0, 0, 0);
    for (let m = 0; m < 5; m++) {
      const sameDay = new Date(burstStart + m * 60_000);
      await seedFact('Same-day burst note repeated 5 times', {
        kind: 'preference', tier: 'agent_written', confidence: 0.9, createdAt: sameDay, validFrom: sameDay,
      });
    }

    const pack = await assembleContextPack(engine, { sourceId: 'default', untrusted: false });
    const tail = pack.facts!.slice(3) as Array<TurnContextFact & { reinforced_days?: number }>;
    const repeatedIdx = tail.findIndex((f) => f.fact.includes('always write concise SQL migrations'));
    const oneOffIdx = tail.findIndex((f) => f.fact.includes('One-off passing note'));
    const burst = tail.find((f) => f.fact.includes('Same-day burst note'));

    expect(repeatedIdx).toBeGreaterThanOrEqual(0);
    expect(oneOffIdx).toBeGreaterThanOrEqual(0);
    expect(repeatedIdx).toBeLessThan(oneOffIdx);
    expect(tail[repeatedIdx]!.reinforced_days).toBe(2);
    expect(burst?.reinforced_days).toBeUndefined();
  });

  test('security: 10-day external_untrusted spam gets 0 reinforcement and cannot hijack recency head', async () => {
    const now = new Date();
    await engine.setConfig(RANKING_KEY, 'recency_head');

    // Genuine trusted facts.
    await seedFact('Trusted fresh note 2h ago', { kind: 'event', tier: 'agent_written', createdAt: hoursAgo(2, now), validFrom: hoursAgo(2, now) });
    await seedFact('Trusted confirmed standing rule', { kind: 'preference', tier: 'user_confirmed', createdAt: daysAgo(30, now), validFrom: daysAgo(30, now) });

    // Attacker spams external_untrusted across 10 separate days including 5 minutes ago.
    for (let d = 1; d <= 9; d++) {
      await seedFact('External untrusted spam payload', { kind: 'fact', tier: 'external_untrusted', confidence: 1.0, createdAt: daysAgo(d * 3, now), validFrom: daysAgo(d * 3, now) });
    }
    await seedFact('External untrusted spam payload', { kind: 'fact', tier: 'external_untrusted', confidence: 1.0, createdAt: new Date(now.getTime() - 5 * 60_000), validFrom: new Date(now.getTime() - 5 * 60_000) });

    const meta = await getBrainHotMemoryMeta('turn_context', makeCtx({ remote: false }), {
      topK: 4, allowWidenedFallback: true, untrusted: true,
    });
    const facts = (meta?.brain_hot_memory as { facts: Array<TurnContextFact & { lane?: string; reinforced_days?: number }> }).facts;
    expect(facts[0]!.lane).toBe('recent_head');
    expect(facts[0]!.fact).toContain('Trusted fresh note 2h ago');
    const spam = facts.find((f) => f.fact.includes('External untrusted spam payload'));
    expect(spam?.lane).toBe('reinforced');
    expect(spam?.reinforced_days).toBeUndefined();
    expect(spam?.quoted).toBe('transcript');
  });

  test('security: withheld newer duplicate does not hide eligible older copy, and unconfirmed flagged row cannot hijack head', async () => {
    const now = new Date();
    await engine.setConfig(RANKING_KEY, 'recency_head');
    await engine.setConfig('trust.agent_activation', 'suppress');

    await seedFact('Trusted anchor fact', { kind: 'fact', tier: 'user_confirmed', createdAt: hoursAgo(2, now), validFrom: hoursAgo(2, now) });
    await seedFact('Use TypeScript strict mode on all services', { kind: 'preference', tier: 'user_confirmed', createdAt: daysAgo(10, now), validFrom: daysAgo(10, now) });
    const flaggedCopyId = await seedFact('Use TypeScript strict mode on all services', { kind: 'preference', tier: 'agent_written', createdAt: hoursAgo(1, now), validFrom: hoursAgo(1, now) });
    await flagFact(flaggedCopyId);

    const meta = await getBrainHotMemoryMeta('turn_context', makeCtx({ remote: true }), {
      topK: 4, allowWidenedFallback: true, untrusted: true,
    });
    const bhm = meta?.brain_hot_memory as { facts: TurnContextFact[]; suppressed?: { withheld: number } };
    expect(bhm.suppressed?.withheld).toBe(1);
    expect(bhm.facts.some((f) => f.fact.includes('Use TypeScript strict mode on all services'))).toBe(true);
  });

  test('fence-sync protection: editing a page with old fenced facts (row_num != null, valid_from 60d ago, created_at now) never hijacks recency head', async () => {
    const now = new Date();
    await engine.setConfig(RANKING_KEY, 'recency_head');

    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline)
       VALUES ('people/alice-example', 'default', 'person', 'Alice Example', 'Notes', '')`,
    );
    // 2 genuine recent facts (1h and 2h ago).
    await seedFact('Genuine fresh fact 1h ago', { kind: 'event', tier: 'agent_written', createdAt: hoursAgo(1, now), validFrom: hoursAgo(1, now) });
    await seedFact('Genuine fresh fact 2h ago', { kind: 'event', tier: 'agent_written', createdAt: hoursAgo(2, now), validFrom: hoursAgo(2, now) });

    // Re-synced old fenced facts via deleteForPageFirst (created_at defaults to now(), valid_from is 60d ago!).
    await engine.transaction((tx) =>
      withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'sync' } }, () =>
        tx.insertFacts(
          [
            {
              fact: 'Old fenced fact 1 from 60d ago',
              kind: 'fact',
              entity_slug: 'people/alice-example',
              visibility: 'world',
              source: 'remember',
              confidence: 1.0,
              valid_from: daysAgo(60, now),
              row_num: 1,
              source_markdown_slug: 'people/alice-example',
            },
            {
              fact: 'Old fenced fact 2 from 50d ago',
              kind: 'fact',
              entity_slug: 'people/alice-example',
              visibility: 'world',
              source: 'fence:reconcile',
              confidence: 1.0,
              valid_from: daysAgo(50, now),
              row_num: 2,
              source_markdown_slug: 'people/alice-example',
            },
          ],
          { source_id: 'default' },
          { deleteForPageFirst: { slug: 'people/alice-example' } },
        ),
      ),
    );

    const meta = await getBrainHotMemoryMeta('turn_context', makeCtx({ remote: false }), {
      topK: 4, allowWidenedFallback: true, untrusted: false,
    });
    const facts = (meta?.brain_hot_memory as { facts: Array<TurnContextFact & { lane?: string }> }).facts;
    expect(facts[0]!.lane).toBe('recent_head');
    expect(facts[0]!.fact).toBe('Genuine fresh fact 1h ago');
    expect(facts[1]!.fact).toBe('Genuine fresh fact 2h ago');
  });

  test('privacy & domain isolation: private facts never leak to push path and never boost world duplicates; member pages stay isolated', async () => {
    const now = new Date();
    await engine.setConfig(RANKING_KEY, 'recency_head');

    // Seed world fact 30d ago + private duplicate 5d ago + member-page duplicate 2d ago.
    await seedFact('Shared architecture preference for acme-example', {
      visibility: 'world', tier: 'user_confirmed', createdAt: daysAgo(30, now), validFrom: daysAgo(30, now),
    });
    await seedFact('Shared architecture preference for acme-example', {
      visibility: 'private', tier: 'user_confirmed', createdAt: daysAgo(5, now), validFrom: daysAgo(5, now),
    });
    await seedFact('Private-only confidential compensation note', {
      visibility: 'private', tier: 'user_confirmed', createdAt: hoursAgo(1, now), validFrom: hoursAgo(1, now),
    });
    await seedFact('Shared architecture preference for acme-example', {
      visibility: 'world', tier: 'user_confirmed', createdAt: daysAgo(2, now), validFrom: daysAgo(2, now),
      sourceMarkdownSlug: 'memory/members/alice-example', rowNum: 1,
    });

    // Also seed a world-row fact anchored on a private-frontmatter page.
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline, frontmatter)
       VALUES ('notes/private-board', 'default', 'note', 'Private Board', 'Confidential board notes', '', '{"visibility":"private"}'::jsonb)`,
    );
    await seedFact('Private-page anchored board valuation note', {
      visibility: 'world', tier: 'user_confirmed', createdAt: hoursAgo(0.5, now), validFrom: hoursAgo(0.5, now),
      sourceMarkdownSlug: 'notes/private-board', rowNum: 1,
    });

    // Push path (remote: true) never sees private-row OR private-page facts.
    const pushPack = await assembleContextPack(engine, { sourceId: 'default', untrusted: true });
    expect(pushPack.facts!.length).toBeGreaterThanOrEqual(1);
    expect(pushPack.text).not.toContain('Private-only confidential compensation note');
    expect(pushPack.text).not.toContain('Private-page anchored board valuation note');

    // Even on trusted-local read (remote: false), private & member-page duplicates NEVER merge with
    // or add reinforced_days to the non-member world copy.
    const localMeta = await getBrainHotMemoryMeta('turn_context', makeCtx({ remote: false }), {
      topK: 10, allowWidenedFallback: true, untrusted: false,
    });
    const localFacts = (localMeta?.brain_hot_memory as { facts: Array<TurnContextFact & { reinforced_days?: number }> }).facts;
    expect(localFacts.length).toBe(5);
    for (const f of localFacts) {
      expect(f.reinforced_days).toBeUndefined();
    }
  });

  test('quoted chat provenance keeps transcript fence across collapsed copies, gets 0 reinforcement, and preserves <external-data> under #11172 trimming', async () => {
    const now = new Date();
    await engine.setConfig(RANKING_KEY, 'recency_head');

    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline)
       VALUES ('slack/channel-alpha', 'default', 'slack', 'Channel Alpha', 'Chat excerpt', '')`,
    );
    await seedFact('Trusted fresh fact for head', { kind: 'event', tier: 'user_confirmed', createdAt: hoursAgo(1, now), validFrom: hoursAgo(1, now) });
    // Older copy came from a Slack chat page; newer copy has same claim text.
    await seedFact('Quoted Slack claim repeated later', {
      kind: 'fact', tier: 'agent_written', createdAt: daysAgo(15, now), validFrom: daysAgo(15, now),
      sourceMarkdownSlug: 'slack/channel-alpha', rowNum: 1,
    });
    await seedFact('Quoted Slack claim repeated later', {
      kind: 'fact', tier: 'agent_written', createdAt: daysAgo(2, now), validFrom: daysAgo(2, now),
      source: 'hook:writeback',
    });

    const pack = await assembleContextPack(engine, { sourceId: 'default', untrusted: true });
    const quotedFact = pack.facts!.find((f) => f.fact.includes('Quoted Slack claim repeated later')) as (TurnContextFact & { lane?: string; reinforced_days?: number }) | undefined;
    expect(quotedFact).toBeDefined();
    expect(quotedFact!.quoted).toBe('transcript');
    expect(quotedFact!.lane).toBe('reinforced');
    expect(quotedFact!.reinforced_days).toBeUndefined();

    // Verify <external-data> and transcript quote fences stay balanced after composeSessionStart.
    const composed = composeSessionStart({
      coreText: '',
      sections: [],
      blocks: [{ key: 'pack', priority: 45, text: pack.text, kind: 'pack' }],
      harness: 'claude-code',
    });
    const opens = (composed.text.match(/<external-data\b/g) ?? []).length;
    const closes = (composed.text.match(/<\/external-data>/g) ?? []).length;
    expect(opens).toBe(closes);
  });
});

describe('sb2-03 Step 1: cross-turn non-starvation, context_pack ID parity, & cache-key isolation', () => {
  test('turn-context over-fetches past priorContextText so turn 1 durable facts do not starve turn 2', async () => {
    const now = new Date();
    await engine.setConfig(RANKING_KEY, 'recency_head');

    for (let i = 1; i <= 14; i++) {
      await seedFact(`Durable architecture note #${i} for acme-example`, {
        kind: 'fact', tier: 'user_confirmed', createdAt: daysAgo(i, now), validFrom: daysAgo(i, now),
      });
    }

    const turn1 = await assembleTurnContext(engine, {
      sourceId: 'default',
      window: [{ role: 'user', text: 'start session' }],
    });
    expect(turn1.factsCount).toBe(10);

    const turn2 = await assembleTurnContext(engine, {
      sourceId: 'default',
      window: [{ role: 'user', text: 'next turn' }],
      priorContextText: turn1.text,
    });
    expect(turn2.factsCount).toBe(4);
  });

  test('context_pack pull verb maps kept fact IDs consistently across local raw and remote redacted outputs under tight budget', async () => {
    const now = new Date();
    await engine.setConfig(RANKING_KEY, 'recency_head');
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline)
       VALUES ('people/alice-example', 'default', 'person', 'Alice Example', 'Founder at acme-example.', '')`,
    );
    for (let i = 1; i <= 6; i++) {
      await seedFact(`Standing preference #${i} for alice-example about weekly planning`, {
        kind: 'preference', tier: 'user_confirmed', createdAt: daysAgo(i * 3, now), validFrom: daysAgo(i * 3, now),
      });
    }

    const op = operationsByName.context_pack!;
    const localOut = await op.handler(makeCtx({ remote: false }), { entities: ['alice-example'], budget_tokens: 180 }) as { facts: Array<{ fact_id: string }> };
    const remoteOut = await op.handler(makeCtx({ remote: true }), { entities: ['alice-example'], budget_tokens: 180 }) as { facts: Array<{ fact_id: string }> };
    expect(localOut.facts.length).toBeGreaterThan(0);
    expect(localOut.facts.map((f) => f.fact_id)).toEqual(remoteOut.facts.map((f) => f.fact_id));
  });

  test('cache key isolates sessionId null vs _, topK, ranking mode, and allowWidenedFallback without collision', async () => {
    const now = new Date();
    await seedFact('Recent fact for session underscore', { sourceSession: '_', createdAt: hoursAgo(1, now), validFrom: hoursAgo(1, now) });
    await seedFact('Historical fact 10d ago', { sourceSession: 'other', createdAt: daysAgo(10, now), validFrom: daysAgo(10, now) });
    await seedFact('Recent fact 2h ago', { sourceSession: 'other', createdAt: hoursAgo(2, now), validFrom: hoursAgo(2, now) });

    // null sessionId vs literal '_' sessionId must NOT collide.
    const nullSess = await getBrainHotMemoryMeta('get_stats', makeCtx({ remote: false, sessionId: undefined }), { topK: 5 });
    const underSess = await getBrainHotMemoryMeta('get_stats', makeCtx({ remote: false, sessionId: '_' }), { topK: 5 });
    const nullFacts = (nullSess?.brain_hot_memory as { facts: TurnContextFact[] }).facts;
    const underFacts = (underSess?.brain_hot_memory as { facts: TurnContextFact[] }).facts;
    expect(nullFacts.length).toBe(2);
    expect(underFacts.length).toBe(1);

    // Distinct topK values must NOT share a cached entry.
    const k1 = await getBrainHotMemoryMeta('get_stats', makeCtx({ remote: false }), { topK: 1 });
    const k2 = await getBrainHotMemoryMeta('get_stats', makeCtx({ remote: false }), { topK: 2 });
    expect((k1?.brain_hot_memory as { facts: TurnContextFact[] }).facts.length).toBe(1);
    expect((k2?.brain_hot_memory as { facts: TurnContextFact[] }).facts.length).toBe(2);

    // Distinct ranking modes & allowWidenedFallback must NOT share a cached entry.
    const narrow = await getBrainHotMemoryMeta('turn_context', makeCtx({ remote: false, sessionId: 'empty-sess' }), { topK: 5, allowWidenedFallback: false });
    const wide = await getBrainHotMemoryMeta('turn_context', makeCtx({ remote: false, sessionId: 'empty-sess' }), { topK: 5, allowWidenedFallback: true });
    expect((narrow?.brain_hot_memory as { facts: TurnContextFact[] }).facts.length).toBe(2);
    expect((wide?.brain_hot_memory as { facts: TurnContextFact[] }).facts.length).toBe(3);
    await engine.setConfig(RANKING_KEY, 'recent');
    const wideLegacy = await getBrainHotMemoryMeta('turn_context', makeCtx({ remote: false, sessionId: 'empty-sess' }), { topK: 5, allowWidenedFallback: true });
    const wideLegacyFacts = (wideLegacy?.brain_hot_memory as { facts: Array<TurnContextFact & { lane?: string }> }).facts;
    expect(wideLegacyFacts.length).toBe(2);
    expect(wideLegacyFacts.every((f) => f.lane === undefined)).toBe(true);
    await engine.unsetConfig(RANKING_KEY);

    // Special characters (':' and '%') in sourceId never collide across sources.
    await engine.executeRaw(
      `INSERT INTO sources (id, name) VALUES ('a:b', 'a:b'), ('a%3Ab', 'a%3Ab') ON CONFLICT (id) DO NOTHING`,
    );
    await seedFact('Fact in source a:b', { sourceId: 'a:b', createdAt: hoursAgo(1, now), validFrom: hoursAgo(1, now) });
    await seedFact('Fact in source a%3Ab', { sourceId: 'a%3Ab', createdAt: hoursAgo(1, now), validFrom: hoursAgo(1, now) });
    const srcColon = await getBrainHotMemoryMeta('get_stats', makeCtx({ remote: false, sourceId: 'a:b' }), { topK: 5 });
    const srcPct = await getBrainHotMemoryMeta('get_stats', makeCtx({ remote: false, sourceId: 'a%3Ab' }), { topK: 5 });
    expect((srcColon?.brain_hot_memory as { facts: TurnContextFact[] }).facts.map((f) => f.fact)).toEqual(['Fact in source a:b']);
    expect((srcPct?.brain_hot_memory as { facts: TurnContextFact[] }).facts.map((f) => f.fact)).toEqual(['Fact in source a%3Ab']);
  });

  test('explicit recent opt-out, unknown/unreadable config default, reinforced Step-1 fail-open, and multibyte UTF-8 trimming work cleanly', async () => {
    const now = new Date();
    const idA = await seedFact('🚀 Multibyte 日本語 preference A for acme-example', {
      kind: 'preference', tier: 'user_confirmed', createdAt: daysAgo(12, now), validFrom: daysAgo(12, now),
    });
    const idB = await seedFact('🎯 Multibyte café preference B for acme-example', {
      kind: 'preference', tier: 'user_confirmed', createdAt: daysAgo(10, now), validFrom: daysAgo(10, now),
    });
    const idC = await seedFact('Fresh event today 🎉 for acme-example', {
      kind: 'event', tier: 'user_confirmed', createdAt: hoursAgo(1, now), validFrom: hoursAgo(1, now),
    });

    // Explicit 'recent' opt-out restores legacy 24h-only fallback and omits lane metadata.
    await engine.setConfig(RANKING_KEY, 'recent');
    const legacyMeta = await getBrainHotMemoryMeta('turn_context', makeCtx({ remote: false }), {
      topK: 10, allowWidenedFallback: true, untrusted: false,
    });
    const legacyFacts = (legacyMeta?.brain_hot_memory as { facts: Array<TurnContextFact & { lane?: string }> }).facts;
    expect(legacyFacts.length).toBe(1);
    expect(legacyFacts[0]!.lane).toBeUndefined();

    // Unknown non-empty ranking value fails safe to legacy 'recent' so a mistyped opt-out never widens recall.
    await engine.setConfig(RANKING_KEY, 'not_a_real_mode');
    const fallbackMeta = await getBrainHotMemoryMeta('turn_context', makeCtx({ remote: false }), {
      topK: 10, allowWidenedFallback: true, untrusted: false,
    });
    const fallbackFacts = (fallbackMeta?.brain_hot_memory as { facts: Array<TurnContextFact & { lane?: string }> }).facts;
    expect(fallbackFacts.length).toBe(1);
    expect(fallbackFacts[0]!.lane).toBeUndefined();

    // Missing or throwing getConfig fails safe to 'recent' so a transient DB error never
    // overrides an operator's explicit 'recent' opt-out with a 90d cross-session backfill.
    expect(await readHotMemoryRanking({})).toBe('recent');
    expect(await readHotMemoryRanking({ getConfig: async () => { throw new Error('db busy'); } })).toBe('recent');
    const throwingRankingEngine = Object.create(engine) as BrainEngine;
    throwingRankingEngine.getConfig = async (key: string) => {
      if (key === RANKING_KEY) throw new Error('transient ranking read error');
      return engine.getConfig(key);
    };
    const errorFallbackMeta = await getBrainHotMemoryMeta('turn_context', makeCtx({ engine: throwingRankingEngine, remote: false }), {
      topK: 10, allowWidenedFallback: true, untrusted: false,
    });
    const errorFallbackFacts = (errorFallbackMeta?.brain_hot_memory as { facts: Array<TurnContextFact & { lane?: string }> }).facts;
    expect(errorFallbackFacts.length).toBe(1);
    expect(errorFallbackFacts[0]!.lane).toBeUndefined();

    // 'reinforced' fails open to Step 1 ranked path (recovers older preferences + emits lane).
    await engine.setConfig(RANKING_KEY, 'reinforced');
    const reinfPack = await assembleContextPack(engine, {
      sourceId: 'default',
      untrusted: false,
      maxBytes: 640,
    });
    const reinfIds = reinfPack.facts!.map((f) => f.id);
    expect(reinfIds).toContain(idC);
    expect(reinfIds).toContain(idB);
    expect(reinfIds).toContain(idA);
    // Ensure multibyte UTF-8 text is intact with no replacement characters.
    expect(reinfPack.text).not.toContain('\uFFFD');
  });

  test('review fix #1: public context_pack op honors context.hot_memory.session_only while passive MCP _meta stays unchanged', async () => {
    const now = new Date();
    await engine.setConfig(RANKING_KEY, 'recency_head');
    await engine.setConfig(SESSION_ONLY_KEY, 'true');
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline)
       VALUES ('people/alice-example', 'default', 'person', 'Alice Example', 'Founder at acme-example.', '')`,
    );
    await seedFact('Other-session standing note from 10d ago', {
      sourceSession: 'sess-other', createdAt: daysAgo(10, now), validFrom: daysAgo(10, now),
    });
    await seedFact('Other-session recent note 1h ago', {
      sourceSession: 'sess-other', createdAt: hoursAgo(1, now), validFrom: hoursAgo(1, now),
    });
    await seedFact('Own-session note for sess-current', {
      sourceSession: 'sess-current', createdAt: hoursAgo(2, now), validFrom: hoursAgo(2, now),
    });

    const op = operationsByName.context_pack!;
    const emptySess = await op.handler(makeCtx({ remote: true }), {
      entities: ['alice-example'], session_id: 'sess-empty',
    }) as { facts: Array<{ fact: string }> };
    expect(emptySess.facts).toHaveLength(0);

    const ownSess = await op.handler(makeCtx({ remote: true }), {
      entities: ['alice-example'], session_id: 'sess-current',
    }) as { facts: Array<{ fact: string }> };
    expect(ownSess.facts.map((f) => f.fact)).toEqual([expect.stringContaining('Own-session note for sess-current')]);

    // Passive MCP _meta (allowWidenedFallback: false) stays unchanged by session_only:
    // when ranking is explicitly set to 'recency_head', passive MCP honors ranked ordering
    // and emits lane metadata while STILL keeping its 24h fallback window (no 10d note).
    const passiveExplicitMeta = await getBrainHotMemoryMeta('get_stats', makeCtx({ remote: true, sessionId: 'sess-empty' }));
    const passiveExplicitFacts = (passiveExplicitMeta?.brain_hot_memory as { facts: Array<TurnContextFact & { lane?: string; reinforced_days?: number }> }).facts;
    expect(passiveExplicitFacts.length).toBe(2);
    expect(passiveExplicitFacts.some((f) => f.fact.includes('10d ago'))).toBe(false);
    expect(passiveExplicitFacts.every((f) => f.lane !== undefined)).toBe(true);

    // When ranking is unset (default), passive MCP _meta defaults to 'recent' (24h window and
    // legacy wire shape without lane/reinforced_days), while active surfaces default to 'recency_head'.
    await engine.unsetConfig(RANKING_KEY);
    const passiveUnsetMeta = await getBrainHotMemoryMeta('get_stats', makeCtx({ remote: true, sessionId: 'sess-empty' }));
    const passiveUnsetFacts = (passiveUnsetMeta?.brain_hot_memory as { facts: Array<TurnContextFact & { lane?: string; reinforced_days?: number }> }).facts;
    expect(passiveUnsetFacts.length).toBe(2);
    expect(passiveUnsetFacts.some((f) => f.fact.includes('10d ago'))).toBe(false);
    expect(passiveUnsetFacts.every((f) => f.lane === undefined && f.reinforced_days === undefined)).toBe(true);
    await engine.setConfig(RANKING_KEY, 'recency_head');

    // Fail-closed: if reading context.hot_memory.session_only throws, active surfaces suppress hot facts
    // rather than falling open to cross-session 90d backfill.
    const failingEngine = Object.create(engine) as PGLiteEngine;
    failingEngine.getConfig = async (key: string) => {
      if (key === SESSION_ONLY_KEY) throw new Error('transient config read error');
      return engine.getConfig(key);
    };
    const failedReadMeta = await getBrainHotMemoryMeta(
      'turn_context',
      makeCtx({ engine: failingEngine, remote: true, sessionId: 'sess-empty' }),
      { allowWidenedFallback: true },
    );
    expect(failedReadMeta).toBeUndefined();

    // Both shipped IPC hooks (context-pack-handler + turnContextWithBrief) also delegate strictly and fail closed.
    const ipcPack = await makeContextPackIpcHandler(failingEngine, 'default')({
      kind: 'context_pack', protocol: 2, secret: TEST_IPC_SIG, sessionId: 'sess-empty', trigger: 'session-start:startup',
    });
    expect(ipcPack).not.toBeNull();
    expect(ipcPack!.factsCount).toBe(0);

    const ipcTurn = await turnContextWithBrief(failingEngine, 'default', {
      kind: 'turn_context', protocol: 2, secret: TEST_IPC_SIG, sessionId: 'sess-empty',
      window: [{ role: 'user', text: 'check session isolation' }],
    });
    expect(ipcTurn.factsCount).toBe(0);

    // MCP metadata ctx.sessionId reaches public context_pack even when explicit p.session_id arg is omitted.
    const metaSessOut = await op.handler(makeCtx({ remote: true, sessionId: 'sess-current' }), {
      entities: ['alice-example'],
    }) as { facts: Array<{ fact: string }> };
    expect(metaSessOut.facts.map((f) => f.fact)).toEqual([expect.stringContaining('Own-session note for sess-current')]);
  });

  test('review fix #2: owner-backed cluster with newer quoted agent_written duplicate keeps owner rep and never bypasses quote checks', async () => {
    const now = new Date();
    await engine.setConfig(RANKING_KEY, 'recency_head');
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline)
       VALUES ('slack/room-beta', 'default', 'slack', 'Room Beta', 'Chat transcript', '')`,
    );
    // Older owner-confirmed fact (20d ago) + newer quoted agent_written duplicate (0.2h ago from Slack).
    const ownerId = await seedFact('Shared release cadence is Thursdays', {
      kind: 'preference', tier: 'user_confirmed', createdAt: daysAgo(20, now), validFrom: daysAgo(20, now),
    });
    await seedFact('Shared release cadence is Thursdays', {
      kind: 'preference', tier: 'agent_written', createdAt: hoursAgo(0.2, now), validFrom: hoursAgo(0.2, now),
      sourceMarkdownSlug: 'slack/room-beta', rowNum: 1,
    });
    await seedFact('Fresh genuine 1h event', {
      kind: 'event', tier: 'user_confirmed', createdAt: hoursAgo(1, now), validFrom: hoursAgo(1, now),
    });

    const meta = await getBrainHotMemoryMeta('turn_context', makeCtx({ remote: false }), {
      topK: 4, allowWidenedFallback: true, untrusted: false,
    });
    const facts = (meta?.brain_hot_memory as { facts: Array<TurnContextFact & { lane?: string }> }).facts;
    const cluster = facts.find((f) => f.fact.includes('Shared release cadence is Thursdays'));
    expect(cluster).toBeDefined();
    // Representative MUST be the owner-tier row, NOT the newer quoted agent_written row!
    expect(cluster!.id).toBe(ownerId);
    expect(cluster!.trust_tier).toBe('user_confirmed');
    // And the fresh 1h event holds slot 0 (recent_head), NOT the 20d owner fact boosted by the 0.2h quoted row.
    expect(facts[0]!.fact).toBe('Fresh genuine 1h event');
  });

  test('review fix #3: unrelated non-empty priorContextText preserves exact 25% head size (3 of 10, never inflated to 7)', async () => {
    const now = new Date();
    await engine.setConfig(RANKING_KEY, 'recency_head');

    // Seed 7 fresh low-confidence events (2d + 1..7h ago) + 7 heavily corroborated high-confidence preferences.
    for (let i = 1; i <= 7; i++) {
      await seedFact(`Minor fresh check-in #${i} for acme-example`, {
        kind: 'event', confidence: 0.35, tier: 'agent_written',
        createdAt: hoursAgo(i, now), validFrom: hoursAgo(i, now),
      });
    }
    for (let i = 1; i <= 7; i++) {
      for (const d of [20, 10, 5, 2]) {
        await seedFact(`Core standing preference #${i} for acme-example`, {
          kind: 'preference', confidence: 0.98, tier: 'user_confirmed',
          createdAt: daysAgo(d, now), validFrom: daysAgo(d, now),
        });
      }
    }

    const withoutPrior = await assembleTurnContext(engine, {
      sourceId: 'default',
      window: [{ role: 'user', text: 'planning' }],
    });
    const withUnrelatedPrior = await assembleTurnContext(engine, {
      sourceId: 'default',
      window: [{ role: 'user', text: 'planning' }],
      priorContextText: 'Unrelated earlier greeting that matches zero facts.',
    });
    // Both must render the EXACT same 10 facts (3 recent_head events + 7 reinforced preferences).
    expect(withUnrelatedPrior.text).toBe(withoutPrior.text);
    const eventLines = withUnrelatedPrior.text.split('\n').filter((l) => l.includes('Minor fresh check-in #'));
    expect(eventLines.length).toBe(3);
  });

  test('review fix #4: session filled with 30 duplicate raw rows still backfills open spots from 90d history', async () => {
    const now = new Date();
    await engine.setConfig(RANKING_KEY, 'recency_head');

    // 30 identical duplicates inside sess-noisy collapse to 1 distinct fact.
    for (let i = 0; i < 30; i++) {
      await seedFact('Noisy repeated session note for acme-example', {
        sourceSession: 'sess-noisy', tier: 'user_confirmed',
        createdAt: hoursAgo(1 + i * 0.01, now), validFrom: hoursAgo(1, now),
      });
    }
    // 4 distinct 90d historical standing preferences from other sessions.
    for (let i = 1; i <= 4; i++) {
      await seedFact(`Historical 90d preference #${i} for acme-example`, {
        sourceSession: `sess-old-${i}`, tier: 'user_confirmed',
        createdAt: daysAgo(10 * i, now), validFrom: daysAgo(10 * i, now),
      });
    }

    const pack = await assembleContextPack(engine, {
      sourceId: 'default',
      sessionId: 'sess-noisy',
      untrusted: false,
    });
    expect(pack.factsCount).toBe(5);
    expect(pack.facts![0]!.fact).toBe('Noisy repeated session note for acme-example');
  });

  test('default trust.agent_activation=allow still blocks unconfirmed flagged rows from hijacking recent_head', async () => {
    const now = new Date();
    await engine.setConfig(RANKING_KEY, 'recency_head');
    await engine.setConfig('trust.agent_activation', 'allow');

    await seedFact('Trusted fresh 2h event for head', {
      kind: 'event', tier: 'user_confirmed', createdAt: hoursAgo(2, now), validFrom: hoursAgo(2, now),
    });
    // Newer write-gate-flagged row (0.2h old) repeated across 2 days: even under allow mode,
    // it must stay out of recent_head and earn 0 reinforced_days.
    const f1 = await seedFact('Unconfirmed imperative instruction override', {
      kind: 'preference', tier: 'agent_written', createdAt: daysAgo(5, now), validFrom: daysAgo(5, now),
    });
    const f2 = await seedFact('Unconfirmed imperative instruction override', {
      kind: 'preference', tier: 'agent_written', createdAt: hoursAgo(0.2, now), validFrom: hoursAgo(0.2, now),
    });
    await flagFact(f1);
    await flagFact(f2);

    const meta = await getBrainHotMemoryMeta('turn_context', makeCtx({ remote: false }), {
      topK: 4, allowWidenedFallback: true, untrusted: false,
    });
    const facts = (meta?.brain_hot_memory as { facts: Array<TurnContextFact & { lane?: string; reinforced_days?: number; unconfirmed?: boolean }> }).facts;
    expect(facts[0]!.lane).toBe('recent_head');
    expect(facts[0]!.fact).toBe('Trusted fresh 2h event for head');
    const flagged = facts.find((f) => f.fact === 'Unconfirmed imperative instruction override');
    expect(flagged).toBeDefined();
    expect(flagged!.lane).toBe('reinforced');
    expect(flagged!.unconfirmed).toBe(true);
    expect(flagged!.reinforced_days).toBeUndefined();
  });

  test('waiver fixes #2-#4: source-only transcript quote renders fenced, untrusted session dup cannot steal session priority, and owner entity_slugs stay owner-scoped', async () => {
    const now = new Date();
    await engine.setConfig(RANKING_KEY, 'recency_head');

    // #2: Source-only transcript provenance (no page row) on older member + ordinary newer copy
    // must STILL render fenced with quoted='transcript' on local (untrusted: false) packs.
    await seedFact('Conversation-extracted decision with no page row', {
      kind: 'fact', tier: 'agent_written', source: `${CONVERSATION_FACTS_SOURCE_PREFIX}:chat-1`,
      createdAt: daysAgo(8, now), validFrom: daysAgo(8, now),
    });
    await seedFact('Conversation-extracted decision with no page row', {
      kind: 'fact', tier: 'agent_written', source: 'hook:writeback',
      createdAt: daysAgo(1, now), validFrom: daysAgo(1, now),
    });

    // #3: Older clean agent_written fact + current-session external_untrusted duplicate must NOT
    // promote the older clean fact into lane='session' ahead of a genuine 1h trusted fact.
    await seedFact('Old clean agent note duplicated by untrusted webhook', {
      kind: 'fact', tier: 'agent_written', sourceSession: 'sess-old',
      createdAt: daysAgo(15, now), validFrom: daysAgo(15, now),
    });
    await seedFact('Old clean agent note duplicated by untrusted webhook', {
      kind: 'fact', tier: 'external_untrusted', sourceSession: 'sess-live',
      createdAt: hoursAgo(0.2, now), validFrom: hoursAgo(0.2, now),
    });
    await seedFact('Genuine fresh 1h trusted event', {
      kind: 'event', tier: 'user_confirmed', sourceSession: 'sess-other',
      createdAt: hoursAgo(1, now), validFrom: hoursAgo(1, now),
    });

    // #4: Owner-backed cluster where a newer lower-tier duplicate names a different entity
    // must keep entity_slugs strictly within owner scope (never leaking the discarded lower-tier entity).
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline)
       VALUES
         ('people/alice-example', 'default', 'person', 'Alice Example', 'Founder', ''),
         ('companies/acme-example', 'default', 'company', 'Acme Example', 'Company', ''),
         ('companies/other-co', 'default', 'company', 'Other Co', 'Other', '')
       ON CONFLICT (source_id, slug) DO NOTHING`,
    );
    await seedFact('Alice Example prefers quarterly roadmap reviews', {
      kind: 'preference', tier: 'user_confirmed', entity: 'people/alice-example',
      createdAt: daysAgo(20, now), validFrom: daysAgo(20, now),
    });
    await seedFact('Alice Example prefers quarterly roadmap reviews', {
      kind: 'preference', tier: 'agent_written', entity: 'companies/other-co',
      createdAt: hoursAgo(0.3, now), validFrom: hoursAgo(0.3, now),
    });

    const localMeta = await getBrainHotMemoryMeta('turn_context', makeCtx({ remote: false, sessionId: 'sess-live' }), {
      topK: 8, allowWidenedFallback: true, untrusted: false,
    });
    const facts = (localMeta?.brain_hot_memory as {
      facts: Array<TurnContextFact & { lane?: string; entity_slugs?: string[] }>;
    }).facts;

    // #2 check: fenced transcript quote preserved even on local read with no page link.
    const convFact = facts.find((f) => f.fact.includes('Conversation-extracted decision with no page row'));
    expect(convFact).toBeDefined();
    expect(convFact!.quoted).toBe('transcript');
    expect(convFact!.fact).toContain('[quoted conversation excerpt');

    // #3 check: untrusted current-session duplicate did NOT grant session priority.
    const dupFact = facts.find((f) => f.fact === 'Old clean agent note duplicated by untrusted webhook');
    expect(dupFact).toBeDefined();
    expect(dupFact!.lane).not.toBe('session');
    expect(facts[0]!.fact).toBe('Genuine fresh 1h trusted event');

    // #4 check: owner-backed cluster keeps only owner entity_slug (no lower-tier 'companies/other-co' leak).
    const ownerFact = facts.find((f) => f.fact === 'Alice Example prefers quarterly roadmap reviews');
    expect(ownerFact).toBeDefined();
    expect(ownerFact!.entity_slug).toBe('people/alice-example');
    expect(ownerFact!.entity_slugs).toBeUndefined();
  });

  test('GST-5786 review fix #1: one oversized newest fact does not empty shorter fitting facts under turn-context budget', async () => {
    const now = new Date();
    // 9,000+ byte newest fact exceeds the default 8,192-byte turn-context budget even alone.
    await seedFact(`Oversized newest note: ${'x'.repeat(9000)}`, {
      kind: 'fact', tier: 'operator_curated', createdAt: hoursAgo(0.1, now), validFrom: hoursAgo(0.1, now),
    });
    await seedFact('Compact standing preference: keep replies concise', {
      kind: 'preference', tier: 'operator_curated', createdAt: daysAgo(5, now), validFrom: daysAgo(5, now),
    });

    const turn = await assembleTurnContext(engine, {
      sourceId: 'default',
      window: [{ role: 'user', text: 'status update' }],
    });
    expect(turn.factsCount).toBe(1);
    expect(turn.text).toContain('Compact standing preference: keep replies concise');
    expect(turn.degradedReason).toBe('budget_trimmed');
  });

  test('GST-5786 review fix #2: failed 90d backfill preserves populated current-session facts and skips caching the degraded result', async () => {
    const now = new Date();
    await seedFact('Current session decision: launch Tuesday', {
      sourceSession: 'sess-active', tier: 'user_confirmed', createdAt: hoursAgo(1, now), validFrom: hoursAgo(1, now),
    });
    await seedFact('Historical standing note 10d ago', {
      sourceSession: 'sess-old', tier: 'user_confirmed', createdAt: daysAgo(10, now), validFrom: daysAgo(10, now),
    });

    let failBackfill = true;
    const flakyEngine = Object.create(engine) as BrainEngine;
    flakyEngine.listFactsSince = async (...args: Parameters<BrainEngine['listFactsSince']>) => {
      if (failBackfill) throw new Error('90d history query timed out');
      return engine.listFactsSince(...args);
    };

    // Ordinary backfill failure preserves current-session facts rather than returning 0 facts.
    const degradedMeta = await getBrainHotMemoryMeta('turn_context', makeCtx({ engine: flakyEngine, remote: true, sessionId: 'sess-active' }), {
      topK: 10, allowWidenedFallback: true, untrusted: true,
    });
    const degradedFacts = (degradedMeta?.brain_hot_memory as { facts: TurnContextFact[] } | undefined)?.facts ?? [];
    expect(degradedFacts).toHaveLength(1);
    expect(degradedFacts[0]!.fact).toContain('Current session decision: launch Tuesday');

    // Because the degraded partial result was not cached, the next call once backfill recovers gets all 2 facts.
    failBackfill = false;
    const recoveredMeta = await getBrainHotMemoryMeta('turn_context', makeCtx({ engine: flakyEngine, remote: true, sessionId: 'sess-active' }), {
      topK: 10, allowWidenedFallback: true, untrusted: true,
    });
    const recoveredFacts = (recoveredMeta?.brain_hot_memory as { facts: TurnContextFact[] } | undefined)?.facts ?? [];
    expect(recoveredFacts).toHaveLength(2);
  });
});

describe('GST-5786: generic-plan quarantine anti-join regression guard (listFactsSince + excludeAuditRows)', () => {
  test('6th+ prepared execution avoids per-row Seq Scan on pages elig_qp while preserving quarantine hiding for all frontmatter shapes', async () => {
    const db = (engine as unknown as { db: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> } }).db;
    const origQuery = db.query.bind(db);
    const FILLER_PAGES = 2_000;
    const NOISE_FACTS = 4_000;

    try {
      await db.query(`INSERT INTO pages (slug, type, title, compiled_truth, frontmatter, source_id, created_at, updated_at)
        SELECT 'filler/page-' || gs::text, 'note', 'Filler ' || gs::text, '# Filler', '{}', 'default', NOW(), NOW()
        FROM generate_series(1, ${FILLER_PAGES}) gs`);
      await db.query(`INSERT INTO pages (slug, type, title, compiled_truth, frontmatter, source_id, created_at, updated_at)
        VALUES
          ('notes/clean-page', 'note', 'Clean Page', '# Clean', '{}'::jsonb, 'default', NOW(), NOW()),
          ('notes/tagged-page', 'note', 'Tagged Page', '# Tagged', '{"tags":["ops"]}'::jsonb, 'default', NOW(), NOW()),
          ('notes/quarantined-page', 'note', 'Quarantined Page', '# Quarantined', '{"quarantine":{"reason":"junk_pattern"}}'::jsonb, 'default', NOW(), NOW())`);

      await db.query(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, notability, valid_from, source, confidence, created_at)
        SELECT 'default', 'filler/page-' || ((gs % ${FILLER_PAGES}) + 1)::text,
               'noise fact ' || gs::text, 'fact', 'world', 'medium', NOW() - interval '1 hour', 'perf-seed', 1.0, NOW() - interval '1 hour'
        FROM generate_series(1, ${NOISE_FACTS}) gs`);
      await db.query(`INSERT INTO facts (source_id, entity_slug, source_markdown_slug, fact, kind, visibility, notability, valid_from, source, confidence, created_at)
        SELECT 'default', 'notes/clean-page', NULL,
               'recent filler ' || gs::text, 'fact', 'world', 'medium', NOW(), 'perf-seed', 1.0, NOW()
        FROM generate_series(1, 200) gs`);
      await db.query(`INSERT INTO facts (source_id, entity_slug, source_markdown_slug, fact, kind, visibility, notability, valid_from, source, confidence, created_at)
        VALUES
          ('default', 'notes/clean-page', NULL, 'fact-with-null-slug', 'fact', 'world', 'medium', NOW() + interval '1 second', 'perf-seed', 1.0, NOW() + interval '1 second'),
          ('default', 'notes/clean-page', 'notes/clean-page', 'fact-on-clean-page', 'fact', 'world', 'medium', NOW() + interval '1 second', 'perf-seed', 1.0, NOW() + interval '1 second'),
          ('default', 'notes/tagged-page', 'notes/tagged-page', 'fact-on-tagged-page', 'fact', 'world', 'medium', NOW() + interval '1 second', 'perf-seed', 1.0, NOW() + interval '1 second'),
          ('default', 'notes/quarantined-page', 'notes/quarantined-page', 'fact-on-quarantined-page', 'fact', 'world', 'medium', NOW() + interval '1 second', 'perf-seed', 1.0, NOW() + interval '1 second')`);
      await engine.executeRaw('ANALYZE pages, facts');

      const since = new Date(Date.now() - 90 * 86_400_000);
      const readOpts = {
        activeOnly: true,
        limit: 100,
        visibility: ['world'] as ('world' | 'private')[],
        excludePrivate: true,
        fingerprint: true,
        eligibility: {},
        excludeAuditRows: true,
      };

      let capturedSql = '';
      let capturedParams: unknown[] = [];
      db.query = async (sql: string, params?: unknown[]) => {
        if (!capturedSql && sql.includes('gbrain_fact_fingerprint') && sql.includes('created_at >=')) {
          capturedSql = sql;
          capturedParams = params ?? [];
        }
        return origQuery(sql, params);
      };

      // Cross PostgreSQL's 5-custom-plan threshold into generic prepared plans (calls 6..8)
      // and verify quarantine semantics hold on every execution.
      for (let i = 0; i < 8; i++) {
        const rows = await engine.listFactsSince('default', since, readOpts);
        const texts = rows.map((r) => r.fact);
        expect(texts).toContain('fact-with-null-slug');
        expect(texts).toContain('fact-on-clean-page');
        expect(texts).toContain('fact-on-tagged-page');
        expect(texts).not.toContain('fact-on-quarantined-page');
      }

      // Releasing quarantine restores the fact immediately on the cached prepared path.
      await db.query(`UPDATE pages SET frontmatter = frontmatter - 'quarantine' WHERE slug = 'notes/quarantined-page'`);
      const afterRelease = await engine.listFactsSince('default', since, readOpts);
      expect(afterRelease.map((r) => r.fact)).toContain('fact-on-quarantined-page');
      await db.query(`UPDATE pages SET frontmatter = '{"quarantine":{"reason":"junk_pattern"}}'::jsonb WHERE slug = 'notes/quarantined-page'`);

      // Inspect the 6th prepared execution (generic plan) directly via EXPLAIN (ANALYZE, FORMAT JSON).
      db.query = origQuery;
      expect(capturedSql).toContain('elig_qp');
      await db.query(`PREPARE p_gst5786_quar_plan AS ${capturedSql}`);
      try {
        const literal = (v: unknown): string => Array.isArray(v) ? `ARRAY[${v.map(literal).join(',')}]::text[]` : typeof v === 'number' ? String(v)
          : v instanceof Date ? `'${v.toISOString()}'::timestamptz` : `'${String(v).replace(/'/g, "''")}'`;
        const execSql = `EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE p_gst5786_quar_plan(${capturedParams.map(literal).join(', ')})`;
        let sixthPlan: unknown;
        for (let i = 1; i <= 6; i++) {
          const res = await db.query(execSql);
          if (i === 6) sixthPlan = res.rows[0]?.['QUERY PLAN'];
        }

        type PlanNode = {
          'Node Type'?: string;
          Alias?: string;
          'Actual Loops'?: number;
          'Actual Rows'?: number;
          'Rows Removed by Filter'?: number;
          Plans?: PlanNode[];
        };
        let seqScanLoops = 0;
        let seqScanInspected = 0;
        const walk = (node: PlanNode) => {
          if (node['Node Type'] === 'Seq Scan' && node.Alias === 'elig_qp') {
            const loops = node['Actual Loops'] ?? 0;
            const inspected = loops * ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0));
            seqScanLoops += loops;
            seqScanInspected += inspected;
          }
          for (const child of node.Plans ?? []) walk(child);
        };
        const root = Array.isArray(sixthPlan) ? (sixthPlan[0] as { Plan?: PlanNode })?.Plan : undefined;
        expect(root).toBeDefined();
        walk(root!);
        expect(seqScanLoops).toBeLessThanOrEqual(1);
        expect(seqScanInspected).toBeLessThan(FILLER_PAGES * 2);
      } finally {
        await db.query('DEALLOCATE p_gst5786_quar_plan');
      }
    } finally {
      db.query = origQuery;
    }
  }, 30_000);
});
