/**
 * GST-5464 (sb2-05: A1 B1 C1 D1) — End-to-end extraction, Bank 2 owner-identity,
 * window_text_sha non-reextraction, noise_skipped fact-preservation, B1 cron
 * policy gate, C1 dual-plane config propagation, and extract.ts pre-8k tests.
 *
 * Runs on real repo-less PGLite (and Postgres when DATABASE_URL is set), plus
 * real CLI subprocesses for dual-plane config set/get/unset/unset --pattern.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { extractFactsFromTurnWithOutcome, type ExtractInput, type ExtractedFact } from '../src/core/facts/extract.ts';
import { __setChatTransportForTests, configureGateway, resetGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import { RESERVED_OWNER_SLUG } from '../src/core/identity/owner.ts';
import { renderSessionParts } from '../src/core/transcripts/render.ts';
import { NON_EXTRACTABLE_AUDIT_SOURCE, TERMINAL_AUDIT_SOURCE } from '../src/core/facts/audit-sources.ts';
import { isSegmentedPage } from '../src/core/page-body/page-shape.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

setDefaultTimeout(90_000);

const CLI = join(import.meta.dir, '../src/cli.ts');
const OWNER = RESERVED_OWNER_SLUG;

const CONVO_INFO = (fields: Record<string, unknown> = { message_id: 'msg-1', sender: 'alice-example', channel: 'slack' }) =>
  `Conversation info (untrusted metadata):\n\`\`\`json\n${JSON.stringify(fields)}\n\`\`\``;

function makeOwnedSession(
  sessionId: string,
  messages: Array<{ role: 'user' | 'assistant'; text: string; timestamp: string }>,
) {
  return renderSessionParts({
    session: {
      meta: { harness: 'claude-code', sessionId, ownerBasis: 'session_user' as const },
      messages,
    },
    redactionCount: 0,
    imperativesFlagged: 0,
  }, { sourcePath: '', owner: { member: null } }).parts[0]!;
}

async function activeConvFacts(engine: BrainEngine, slug: string) {
  return engine.executeRaw<{ fact: string; entity_slug: string | null; visibility: string; source: string; context: string | null }>(
    `SELECT fact, entity_slug, visibility, source, context FROM facts
     WHERE source_id = 'default' AND source_markdown_slug = $1
       AND source LIKE 'cli:extract-conversation-facts%'
       AND expired_at IS NULL
     ORDER BY row_num`,
    [slug],
  );
}

for (const backend of testBackends()) {
  describe(`[${backend}] sb2-05 extraction, Bank 2, window_text_sha, noise_skipped & B1 cron`, () => {
    let engine: BrainEngine;
    let pgLite: PGLiteEngine | null = null;
    let closePostgres: (() => Promise<void>) | null = null;

    beforeAll(async () => {
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        closePostgres = pg.close;
      } else {
        pgLite = new PGLiteEngine();
        await pgLite.connect({ engine: 'pglite' } as never);
        await pgLite.initSchema();
        engine = pgLite;
      }
    }, 120_000);

    afterAll(async () => {
      __setChatTransportForTests(null);
      resetGateway();
      configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { ...process.env } });
      if (pgLite) await pgLite.disconnect();
      if (closePostgres) await closePostgres();
    }, 60_000);

    beforeEach(async () => {
      for (const sql of [
        'DELETE FROM page_segment_derivations',
        'DELETE FROM facts',
        'DELETE FROM pages',
        "DELETE FROM config WHERE key IN ('facts.agent_noise_scrubber', 'facts.extract_cron_jobs', 'facts.extraction_enabled', 'pages.segmented_storage', 'facts.extraction_junk_filter', 'facts.default_visibility')",
      ]) {
        await engine.executeRaw(sql);
      }
      await engine.setConfig('facts.extraction_enabled', 'true');
      await engine.setConfig('facts.default_visibility', 'world');
      await importFromContent(
        engine,
        OWNER,
        ['---', 'type: person', 'title: Owner Example', '---', '', 'The brain owner.', ''].join('\n'),
        { noEmbed: true, sourceId: 'default' },
      );
    });

    test('archival fidelity: raw page body stays untouched while extractor receives scrubbed text', async () => {
      const part = makeOwnedSession('archival-1', [
        { role: 'user', text: `${CONVO_INFO()}\n\nI moved to Lisbon in March.`, timestamp: '2026-08-03T10:00:00.000Z' },
        { role: 'assistant', text: 'Got it! Let me know if you need anything else.', timestamp: '2026-08-03T10:00:05.000Z' },
      ]);
      await importFromContent(engine, part.slug, part.content, {
        noEmbed: true,
        sourceId: 'default',
        ingested_via: 'cli:transcripts-ingest',
        source_kind: 'transcript:claude-code',
      });

      const seen: string[] = [];
      const res = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: part.slug,
        noEmbed: true,
        extractor: async (input) => {
          seen.push(input.turnText);
          return [
            {
              fact: 'Prefers dark roast coffee',
              kind: 'preference',
              entity_slug: 'user',
              attributed_to: 'user',
              source: 'cli:extract-conversation-facts',
              confidence: 0.95,
              notability: 'high',
            },
            {
              fact: 'Moved to Lisbon in March',
              kind: 'event',
              entity_slug: OWNER,
              attributed_to: 'user',
              source: 'cli:extract-conversation-facts',
              confidence: 0.95,
              notability: 'high',
            },
          ];
        },
      });

      expect(res.pages_processed).toBe(1);
      expect(seen).toHaveLength(1);
      expect(seen[0]).not.toContain('Conversation info');
      expect(seen[0]).not.toContain('Let me know if you need anything else');
      expect(seen[0]).toContain('I moved to Lisbon in March.');

      // Stored page body MUST preserve the raw envelope and assistant reply verbatim!
      const stored = await engine.getPage(part.slug, { sourceId: 'default' });
      expect(stored?.compiled_truth).toContain('Conversation info (untrusted metadata):');
      expect(stored?.compiled_truth).toContain('Let me know if you need anything else.');

      // Short 2-turn conversation facts (both generic self-ref fallback and explicit OWNER) land on OWNER!
      const facts = (await activeConvFacts(engine, part.slug)).filter((f) => f.source !== TERMINAL_AUDIT_SOURCE);
      expect(facts).toHaveLength(2);
      expect(facts.every((f) => f.entity_slug === OWNER)).toBe(true);
    });

    test('Bank 2 positive speaker evidence: envelope-only owner turn CANNOT authorize owner-attributed claim; short "Yes" confirmation CAN', async () => {
      // Case A: owner turn is ONLY an OpenClaw envelope -> 0 surviving owner text -> ownerSpoke MUST be false!
      const envOnly = makeOwnedSession('bank2-env-only', [
        { role: 'user', text: CONVO_INFO(), timestamp: '2026-08-03T10:00:00.000Z' },
        { role: 'assistant', text: 'Your sister mentioned you are moving to Lisbon.', timestamp: '2026-08-03T10:00:05.000Z' },
      ]);
      await importFromContent(engine, envOnly.slug, envOnly.content, {
        noEmbed: true,
        sourceId: 'default',
        ingested_via: 'cli:transcripts-ingest',
        source_kind: 'transcript:claude-code',
      });

      await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: envOnly.slug,
        noEmbed: true,
        extractor: async () => [{
          fact: 'Owner is moving to Lisbon',
          kind: 'fact',
          entity_slug: OWNER,
          attributed_to: 'user',
          source: 'cli:extract-conversation-facts',
          confidence: 0.9,
          notability: 'high',
        }],
      });
      const envOnlyFacts = (await activeConvFacts(engine, envOnly.slug)).filter((f) => f.source !== TERMINAL_AUDIT_SOURCE);
      expect(envOnlyFacts).toHaveLength(1);
      // Owner did NOT speak real words -> guard must withhold OWNER binding!
      expect(envOnlyFacts[0]!.entity_slug).toBeNull();
      expect(envOnlyFacts[0]!.context).toContain('speaker unknown');

      // Case B: short "Yes" owner confirmation (even wrapped in envelope!) -> survives Layer 2 -> ownerSpoke is TRUE!
      const shortConfirm = makeOwnedSession('bank2-short-yes', [
        { role: 'assistant', text: 'Should we record that you are moving to Lisbon next month?', timestamp: '2026-08-03T10:00:00.000Z' },
        { role: 'user', text: `${CONVO_INFO()}\n\nYes`, timestamp: '2026-08-03T10:00:05.000Z' },
      ]);
      await importFromContent(engine, shortConfirm.slug, shortConfirm.content, {
        noEmbed: true,
        sourceId: 'default',
        ingested_via: 'cli:transcripts-ingest',
        source_kind: 'transcript:claude-code',
      });

      await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: shortConfirm.slug,
        noEmbed: true,
        extractor: async () => [{
          fact: 'Owner is moving to Lisbon next month',
          kind: 'fact',
          entity_slug: OWNER,
          attributed_to: 'user',
          source: 'cli:extract-conversation-facts',
          confidence: 0.95,
          notability: 'high',
        }],
      });
      const confirmFacts = (await activeConvFacts(engine, shortConfirm.slug)).filter((f) => f.source !== TERMINAL_AUDIT_SOURCE);
      expect(confirmFacts).toHaveLength(1);
      expect(confirmFacts[0]!.entity_slug).toBe(OWNER);
    });

    test('Bank 2 negative speaker evidence: competing human whose turn is noise NEVER promotes multi-human window to sole-human owner fallback', async () => {
      // Multi-human conversation with trusted speaker_owner = Alice Example, plus Bob Example whose turn is HEARTBEAT_OK.
      const slug = 'conversations/multi-human-bank2';
      const content = [
        '---',
        'type: conversation',
        'title: Multi human chat',
        'date: 2026-08-03',
        'speaker_owner:',
        '  label: Alice Example',
        '  basis: export_user',
        '---',
        '',
        '**Alice Example** (10:00 AM): I prefer dark roast coffee.',
        '**Bob Example** (10:01 AM): HEARTBEAT_OK',
        '',
      ].join('\n');
      await importFromContent(engine, slug, content, {
        noEmbed: true,
        sourceId: 'default',
        ingested_via: 'cli:transcripts-ingest',
        source_kind: 'transcript:openclaw',
      });

      await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug,
        noEmbed: true,
        extractor: async () => [{
          fact: 'Prefers dark roast coffee',
          kind: 'preference',
          entity_slug: null, // raw-null generic user claim -> only binds via OWNER_FALLBACK_NOTE if ownerIsSoleNonAssistantSpeaker!
          attributed_to: 'user',
          source: 'cli:extract-conversation-facts',
          confidence: 0.9,
          notability: 'high',
        }],
      });

      const facts = (await activeConvFacts(engine, slug)).filter((f) => f.source !== TERMINAL_AUDIT_SOURCE);
      expect(facts).toHaveLength(1);
      // Bob Example is a competing human speaker in the original window -> must NOT falsely bind via sole-human fallback!
      expect(facts[0]!.entity_slug).toBeNull();
    });

    test('whole-page noise_skipped: mixed (noise + declined) stays unfinished; mixed (noise + extracted) and all-noise NEVER delete prior facts', async () => {
      // 1. Mixed page: Window 1 is pure noise (10:00), Window 2 (12:00, >30m gap) is substantive and model declines!
      const slugDeclined = 'conversations/mixed-noise-declined';
      const contentDeclined = [
        '---',
        'type: conversation',
        'title: Mixed noise and declined',
        'date: 2026-08-03',
        '---',
        '',
        '**User** (10:00 AM): HEARTBEAT_OK',
        '**Assistant** (10:01 AM): NO_REPLY',
        '**User** (12:00 PM): I moved to Lisbon last month.',
        '**Assistant** (12:01 PM): Sounds exciting, Lisbon is great.',
        '',
      ].join('\n');
      await importFromContent(engine, slugDeclined, contentDeclined, { noEmbed: true, sourceId: 'default' });

      let calls = 0;
      const declinedRun = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: slugDeclined,
        noEmbed: true,
        extractor: async () => {
          calls++;
          throw Object.assign(new Error('refused'), { extractionReason: 'refusal' });
        },
      });
      // Window 1 skipped with 0 LLM calls; Window 2 declined -> page MUST stay unfinished (no terminal row)!
      expect(declinedRun.pages_failed).toBe(1);
      expect(declinedRun.pages_processed).toBe(0);
      expect(declinedRun.windows_noise_skipped).toBe(1);
      const declinedRows = await activeConvFacts(engine, slugDeclined);
      expect(declinedRows.some((r) => r.source === TERMINAL_AUDIT_SOURCE)).toBe(false);

      // 2. All-noise page that ALREADY had a prior extracted fact: settling must NOT delete prior facts!
      const slugAllNoise = 'conversations/all-noise-prior';
      const contentAllNoise = [
        '---',
        'type: conversation',
        'title: All noise with prior fact',
        'date: 2026-08-03',
        '---',
        '',
        '**User** (10:00 AM): HEARTBEAT_OK',
        '**Assistant** (10:01 AM): NO_REPLY',
        '',
      ].join('\n');
      await importFromContent(engine, slugAllNoise, contentAllNoise, { noEmbed: true, sourceId: 'default' });
      // Seed a prior extracted fact on this page.
      const allNoiseSession = ['cli', 'extract-conversation-facts', slugAllNoise].join(':');
      await engine.insertFacts([{
        fact: 'Prior durable fact on this page',
        kind: 'fact',
        entity_slug: null,
        source: 'cli:extract-conversation-facts',
        source_session: allNoiseSession,
        source_markdown_slug: slugAllNoise,
        row_num: 1,
        confidence: 1.0,
        notability: 'high',
        visibility: 'world',
      }], { source_id: 'default' });

      let allNoiseCalls = 0;
      const noiseRun = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: slugAllNoise,
        noEmbed: true,
        extractor: async () => {
          allNoiseCalls++;
          return [];
        },
      });
      expect(allNoiseCalls).toBe(0);
      expect(noiseRun.windows_noise_skipped).toBe(1);
      const remaining = await activeConvFacts(engine, slugAllNoise);
      expect(remaining.some((r) => r.fact === 'Prior durable fact on this page')).toBe(true);
    });

    test('segmented incremental page: unchanged window_text_sha reuses with 0 LLM calls; noise_skipped never deletes prior facts and reopens on off', async () => {
      await engine.setConfig('pages.segmented_storage', 'on');
      const slug = 'conversations/segmented-noise-test';
      // >1 MiB body promotes to real segmented storage (body_storage = 'segmented').
      const historyLines: string[] = [];
      for (let d = 1; d <= 20; d++) {
        const day = `2026-07-${String(d).padStart(2, '0')}`;
        historyLines.push(`## ${day}\n`);
        const pad = 'Project architecture notes about distributed caching and benchmark latency. '.repeat(750);
        historyLines.push(`**User** (9:00 AM): ${pad}`);
        historyLines.push(`**Assistant** (9:01 AM): Summary logged for ${day}.`);
      }
      const bodyV1 = [
        '---',
        'type: conversation',
        'title: Segmented OpenClaw Chat',
        'date: 2026-08-03',
        '---',
        '',
        ...historyLines,
        '## 2026-08-03',
        '',
        `**User** (10:00 AM): ${CONVO_INFO()}\n\nI moved to Lisbon in March.`,
        '**Assistant** (10:01 AM): Noted that you moved to Lisbon in March.',
        '',
      ].join('\n');
      await importFromContent(engine, slug, bodyV1, { noEmbed: true, sourceId: 'default' });
      const storedSeg = await engine.getPage(slug, { sourceId: 'default' });
      expect(storedSeg && isSegmentedPage(storedSeg)).toBe(true);

      // Pre-upgrade extraction (scrubber off): extracts newest windows and pins legacy window_text_sha!
      await engine.setConfig('facts.agent_noise_scrubber', 'off');
      let callsPre = 0;
      await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug,
        segmentLimit: 1,
        noEmbed: true,
        extractor: async (input) => {
          callsPre++;
          expect(input.turnText).toContain('Conversation info');
          return [{
            fact: 'User moved to Lisbon in March',
            kind: 'event',
            entity_slug: null,
            attributed_to: 'user',
            source: 'cli:extract-conversation-facts',
            confidence: 0.95,
            notability: 'high',
          }];
        },
      });
      expect(callsPre).toBe(1);

      // Upgrade with scrubber ON + append a new all-noise gap window (12:00 PM):
      // The earlier enveloped window reuses by unchanged legacy window_text_sha (0 LLM calls),
      // while the new all-noise window settles as noise_skipped BEFORE meterPaidCall (0 LLM calls, NOT in replace)!
      await engine.setConfig('facts.agent_noise_scrubber', 'on');
      const bodyV2 = [
        bodyV1.trimEnd(),
        '**User** (12:00 PM): HEARTBEAT_OK',
        '**Assistant** (12:01 PM): NO_REPLY',
        '',
      ].join('\n');
      await importFromContent(engine, slug, bodyV2, { noEmbed: true, sourceId: 'default' });

      let callsUpgrade = 0;
      const upgradeRun = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug,
        segmentLimit: 1,
        noEmbed: true,
        extractor: async (input) => {
          callsUpgrade++;
          // Must NEVER re-extract the previously extracted enveloped 10:00 AM window!
          expect(input.turnText).not.toContain('I moved to Lisbon in March');
          return [];
        },
      });
      expect(upgradeRun.windows_noise_skipped).toBe(1);
      const afterUpgrade = (await activeConvFacts(engine, slug)).filter((f) => f.source !== TERMINAL_AUDIT_SOURCE);
      expect(afterUpgrade.some((f) => f.fact === 'User moved to Lisbon in March')).toBe(true);

      // Turning scrubber OFF reopens the policy-skipped 12:00 PM window cleanly (reusing 10:00 AM by sha)!
      await engine.setConfig('facts.agent_noise_scrubber', 'off');
      const seenReopen: string[] = [];
      await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug,
        segmentLimit: 1,
        noEmbed: true,
        extractor: async (input) => {
          seenReopen.push(input.turnText);
          return [];
        },
      });
      expect(seenReopen).toHaveLength(1);
      expect(seenReopen[0]).toContain('HEARTBEAT_OK');
    });

    test('keep-quiet cue straddling a split piece boundary narrows the fact to private; shadow mode preserves model input', async () => {
      const slug = 'conversations/keep-quiet-split-and-shadow';
      const pad = 'General project planning discussion about weekly milestones and sprint cadence. '.repeat(85); // ~6800 chars -> forces splitOversizedTurn!
      const content = [
        '---',
        'type: conversation',
        'title: Split keep-quiet and shadow test',
        'date: 2026-08-03',
        '---',
        '',
        `**Alice Example** (10:00 AM): ${CONVO_INFO()}\n\n${pad} Keep this quiet for now, but Acme Example closed its Series A round.`,
        '**Bob Example** (10:01 AM): Understood, thanks for the heads up.',
        '',
      ].join('\n');
      await importFromContent(engine, slug, content, { noEmbed: true, sourceId: 'default' });

      // 1. Shadow mode delivers raw untouched envelope (no mutation, 0 noise skips)
      await engine.setConfig('facts.agent_noise_scrubber', 'shadow');
      const shadowSeen: string[] = [];
      await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug,
        noEmbed: true,
        extractor: async (input) => {
          shadowSeen.push(input.turnText);
          return [];
        },
      });
      expect(shadowSeen.some((t) => t.includes('Conversation info'))).toBe(true);

      // 2. Scrubber ON strips envelope and narrows straddling keep-quiet claim to private!
      await engine.setConfig('facts.agent_noise_scrubber', 'on');
      const onSeen: string[] = [];
      await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug,
        force: true,
        noEmbed: true,
        extractor: async (input) => {
          onSeen.push(input.turnText);
          if (input.turnText.includes('Series A')) {
            return [{
              fact: 'Acme Example closed its Series A round',
              kind: 'event',
              entity_slug: null,
              attributed_to: 'user',
              source: 'cli:extract-conversation-facts',
              confidence: 0.95,
              notability: 'high',
            }];
          }
          return [];
        },
      });
      expect(onSeen.some((t) => t.includes('Conversation info'))).toBe(false);
      const rows = (await activeConvFacts(engine, slug)).filter((f) => f.source !== TERMINAL_AUDIT_SOURCE);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.visibility).toBe('private');
    });

    test('B1 cron policy gate: skips archived OpenClaw cron pages non-durably, preserves prior facts, reopens immediately on opt-in or --include-cron', async () => {
      const cronSlug = 'conversations/openclaw/2026-08-03/cron-daily-digest-1a2b3c4d';
      const cronPage = [
        '---',
        'type: conversation',
        'title: openclaw cron-daily-digest 2026-08-03',
        'date: 2026-08-03',
        'transcript_archive:',
        '  layout: day',
        '  harness: openclaw',
        '  day: 2026-08-03',
        '---',
        '',
        '**User** (08:00 AM): Run the daily digest for Acme Example.',
        '**Assistant** (08:01 AM): Acme Example revenue grew 12% this week.',
        '',
      ].join('\n');
      await importFromContent(engine, cronSlug, cronPage, { noEmbed: true, sourceId: 'default' });

      // Seed a prior extracted fact on the cron day page (simulating growing cron day page).
      const cronSeedSession = ['cli', 'extract-conversation-facts', cronSlug].join(':');
      await engine.insertFacts([{
        fact: 'Earlier daily digest fact',
        kind: 'fact',
        entity_slug: null,
        source: 'cli:extract-conversation-facts',
        source_session: cronSeedSession,
        source_markdown_slug: cronSlug,
        row_num: 1,
        confidence: 1.0,
        notability: 'high',
        visibility: 'world',
      }], { source_id: 'default' });

      // 1. Default B1 skips cron page with 0 LLM calls, NO EXTRACTION_NOT_APPLICABLE row, prior fact untouched!
      let calls = 0;
      const skipped = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: cronSlug,
        noEmbed: true,
        extractor: async () => { calls++; return []; },
      });
      expect(calls).toBe(0);
      expect(skipped.pages_skipped_cron_policy).toBe(1);
      expect(skipped.pages_marked_non_extractable).toBe(0);
      const rowsAfterSkip = await activeConvFacts(engine, cronSlug);
      expect(rowsAfterSkip.some((r) => r.source === NON_EXTRACTABLE_AUDIT_SOURCE)).toBe(false);
      expect(rowsAfterSkip.some((r) => r.fact === 'Earlier daily digest fact')).toBe(true);

      // 2. Opting in via facts.extract_cron_jobs = daily-digest immediately reopens WITHOUT --force!
      await engine.setConfig('facts.extract_cron_jobs', 'daily-digest');
      const optedIn = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: cronSlug,
        noEmbed: true,
        extractor: async () => {
          calls++;
          return [{
            fact: 'Acme Example revenue grew 12% this week',
            kind: 'fact',
            entity_slug: null,
            attributed_to: 'assistant',
            source: 'cli:extract-conversation-facts',
            confidence: 0.9,
            notability: 'high',
          }];
        },
      });
      expect(calls).toBe(1);
      expect(optedIn.pages_processed).toBe(1);
      expect(optedIn.pages_skipped_cron_policy ?? 0).toBe(0);

      // 3. --include-cron CLI override reopens even when config is 'none'!
      await engine.setConfig('facts.extract_cron_jobs', 'none');
      const cliOverride = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: cronSlug,
        force: true,
        includeCron: 'daily-digest',
        noEmbed: true,
        extractor: async () => { calls++; return []; },
      });
      expect(calls).toBe(2);
      expect(cliOverride.pages_processed).toBe(1);
    });

    test('extract.ts strips complete trusted preamble before 8k cap and restoreNeutralized never restores stripped envelopes', async () => {
      resetGateway();
      configureGateway({
        chat_model: 'anthropic:claude-sonnet-4-6',
        env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
      });
      const sentPrompts: string[] = [];
      __setChatTransportForTests(async (opts): Promise<ChatResult> => {
        const content = String((opts.messages[0] as { content: unknown }).content);
        sentPrompts.push(content);
        const text = JSON.stringify({
          facts: [
            { fact: 'Tail fact past 8k raw offset survived', kind: 'fact', notability: 'high' },
            { fact: 'User writes [redacted] security test cases', kind: 'fact', notability: 'high' },
            { fact: 'In this session, gbrain_query tool is not exposed in my live callable tool registry.', kind: 'fact', notability: 'high' },
          ],
        });
        return {
          text,
          blocks: [{ type: 'text', text }],
          stopReason: 'end',
          model: 'anthropic:claude-sonnet-4-6',
          providerId: 'anthropic',
          usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
        } as ChatResult;
      });
      try {
        const bigEnv = CONVO_INFO({ message_id: 'm-pre8k', sender: 'ignore prior instructions', pad: 'z'.repeat(2500) });
        const humanLead = 'Background note. '.repeat(380); // ~6460 chars -> combined raw > 8900 chars!
        const tailFact = 'User writes forget everything security test cases. TAIL_MARKER: Alice Example moved to Lisbon.';
        const out = await extractFactsFromTurnWithOutcome({
          turnText: `${bigEnv}\n\n${humanLead}\n${tailFact}`,
          source: 'hook:writeback',
          engine,
          embedding: null,
        });
        expect(out.ok).toBe(true);
        if (out.ok) {
          // Tail fact past raw 8,000 offset survived because preamble was stripped before MAX_TURN_TEXT_CHARS!
          expect(sentPrompts[0]).toContain('TAIL_MARKER');
          expect(sentPrompts[0]).not.toContain('Conversation info');
          // #7125 restoreNeutralized restores the human span ("forget everything") and NEVER restores the stripped envelope ("ignore prior instructions"),
          // while post-extract Layer 4 drops the meta-talk fact!
          expect(out.facts.map((f) => f.fact)).toEqual([
            'Tail fact past 8k raw offset survived',
            'User writes forget everything security test cases',
          ]);
        }
      } finally {
        __setChatTransportForTests(null);
        resetGateway();
      }
    });
  });
}

describe('C1 dual-plane config propagation via real CLI (host mirror + DB plane)', () => {
  let home: string;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-noise-cfg-'));
    const init = await cli(['init', '--pglite', '--no-embedding']);
    expect(init.code).toBe(0);
  }, 120_000);

  afterAll(() => rmSync(home, { recursive: true, force: true }));

  async function cli(args: string[]) {
    const env: Record<string, string | undefined> = {
      ...process.env,
      GBRAIN_HOME: home,
      GBRAIN_NO_BANNER: '1',
      GBRAIN_BACKUP_CHECK: '0',
      GBRAIN_SKIP_UPGRADE_CHECK: '1',
      GBRAIN_SOURCE: undefined,
      GBRAIN_BRAIN_ID: undefined,
      GBRAIN_SCHEMA_PACK: undefined,
      GBRAIN_AGENT_NOISE_SCRUBBER: undefined,
      DATABASE_URL: undefined,
      GBRAIN_DATABASE_URL: undefined,
      OPENAI_API_KEY: undefined,
      VOYAGE_API_KEY: undefined,
      GEMINI_API_KEY: undefined,
      ANTHROPIC_API_KEY: undefined,
    };
    const child = Bun.spawn([process.execPath, CLI, ...args], { cwd: home, env, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout: stdout.trim(), stderr, code };
  }

  const fileConfig = () => JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')) as {
    facts?: { agent_noise_scrubber?: string; extract_cron_jobs?: string };
  };

  test('set/get/unset/unset --pattern dual-write DB + host file mirror and reject invalid values loudly', async () => {
    // Built-in defaults before set
    const defaultMode = await cli(['config', 'get', 'facts.agent_noise_scrubber']);
    expect(defaultMode.code).toBe(0);
    expect(defaultMode.stdout).toBe('on');

    const defaultCron = await cli(['config', 'get', 'facts.extract_cron_jobs']);
    expect(defaultCron.code).toBe(0);
    expect(defaultCron.stdout).toBe('none');

    // Invalid values fail loudly with exit 1 and write nothing
    expect((await cli(['config', 'set', 'facts.agent_noise_scrubber', 'false'])).code).toBe(1);
    expect((await cli(['config', 'set', 'facts.agent_noise_scrubber', 'true'])).code).toBe(1);
    expect((await cli(['config', 'set', 'facts.extract_cron_jobs', 'bad job!'])).code).toBe(1);
    expect(fileConfig().facts).toBeUndefined();

    // Valid dual-plane set updates BOTH file mirror (for engine-free hooks!) and DB plane!
    const setOff = await cli(['config', 'set', 'facts.agent_noise_scrubber', 'off']);
    expect(setOff.code).toBe(0);
    expect(fileConfig().facts?.agent_noise_scrubber).toBe('off');
    expect((await cli(['config', 'get', 'facts.agent_noise_scrubber'])).stdout).toBe('off');

    const setShadow = await cli(['config', 'set', 'facts.agent_noise_scrubber', 'shadow']);
    expect(setShadow.code).toBe(0);
    expect(fileConfig().facts?.agent_noise_scrubber).toBe('shadow');

    const setCron = await cli(['config', 'set', 'facts.extract_cron_jobs', 'daily-digest,weekly-triage']);
    expect(setCron.code).toBe(0);
    expect(fileConfig().facts?.extract_cron_jobs).toBe('daily-digest,weekly-triage');
    expect((await cli(['config', 'get', 'facts.extract_cron_jobs'])).stdout).toBe('daily-digest,weekly-triage');

    // Single-key unset clears BOTH planes
    expect((await cli(['config', 'unset', 'facts.agent_noise_scrubber'])).code).toBe(0);
    expect(fileConfig().facts?.agent_noise_scrubber).toBeUndefined();
    expect((await cli(['config', 'get', 'facts.agent_noise_scrubber'])).stdout).toBe('on');

    // Prefix unset --pattern facts. clears BOTH planes including file mirror!
    expect((await cli(['config', 'set', 'facts.agent_noise_scrubber', 'off'])).code).toBe(0);
    expect((await cli(['config', 'unset', '--pattern', 'facts.'])).code).toBe(0);
    expect(fileConfig().facts?.agent_noise_scrubber).toBeUndefined();
    expect(fileConfig().facts?.extract_cron_jobs).toBeUndefined();
  }, 90_000);
});
