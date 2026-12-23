/**
 * GST-5464 (sb2-05: A1 B1 C1 D1) — End-to-end extraction, Bank 2 owner-identity,
 * window_text_sha non-reextraction, noise_skipped fact-preservation, B1 cron
 * policy gate, C1 dual-plane config propagation, and extract.ts pre-8k tests.
 *
 * Runs on real repo-less PGLite (and Postgres when DATABASE_URL is set), plus
 * real CLI subprocesses for dual-plane config set/get/unset/unset --pattern.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { REQUESTED_TEXT } from '../src/core/facts/exclusions.ts';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { acquireNativeLock } from '../src/core/persistence/native-lock.ts';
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
import { runMaintenanceSweep } from '../src/core/sweep.ts';
import { bankWritebackTurn } from '../src/core/context/corpus-segments.ts';
import { cronExcludedPageSql } from '../src/core/facts/noise-scrubber-config.ts';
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
        const out = await extractFactsFromTurnWithOutcome({ maySend: REQUESTED_TEXT,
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

    test('Pass 1 regressions: mixed heartbeat narrows active world claim to private; legacy & full segmented pages reopen on scrubber off without --force; --limit 1 is not starved by cron pages; shadow reports counts', async () => {
      // 1. Astra #1: An unrelated heartbeat window on the same page MUST NOT keep an older active world claim publicly visible when re-extracted with keep-quiet
      const slugPriv = 'conversations/mixed-heartbeat-privacy';
      const basePrivContent = [
        '---',
        'type: conversation',
        'title: Mixed Heartbeat Privacy',
        'date: 2026-08-04',
        '---',
        `**Alice Example** (10:00 AM): Acme Example signed a lease in Austin.`,
        `**Assistant** (10:01 AM): Noted.`,
      ].join('\n');
      await importFromContent(engine, slugPriv, basePrivContent, { noEmbed: true, sourceId: 'default' });
      await engine.setConfig('facts.default_visibility', 'world');
      await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: slugPriv,
        noEmbed: true,
        extractor: async () => [{
          fact: 'Acme Example signed a lease in Austin',
          kind: 'fact',
          entity_slug: null,
          attributed_to: 'user',
          source: 'cli:extract-conversation-facts',
          confidence: 0.95,
          notability: 'high',
        }],
      });
      // Now page gains keep-quiet on the claim PLUS an unrelated heartbeat window >30m later
      const narrowedContent = [
        '---',
        'type: conversation',
        'title: Mixed Heartbeat Privacy',
        'date: 2026-08-04',
        '---',
        `**Alice Example** (10:00 AM): Please keep this quiet: Acme Example signed a lease in Austin.`,
        `**Assistant** (10:01 AM): Noted.`,
        `**Alice Example** (12:00 PM): ${CONVO_INFO({ message_id: 'hb-priv' })}`,
        `**Assistant** (12:01 PM): HEARTBEAT_OK`,
      ].join('\n');
      await importFromContent(engine, slugPriv, narrowedContent, { noEmbed: true, sourceId: 'default' });
      const privRun = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: slugPriv,
        noEmbed: true,
        extractor: async () => [{
          fact: 'Acme Example signed a lease in Austin',
          kind: 'fact',
          entity_slug: null,
          attributed_to: 'user',
          source: 'cli:extract-conversation-facts',
          confidence: 0.95,
          notability: 'high',
        }],
      });
      expect(privRun.windows_noise_skipped).toBe(1);
      const activeWorldRows = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM facts WHERE source_markdown_slug = $1 AND fact = 'Acme Example signed a lease in Austin' AND visibility <> 'private'`,
        [slugPriv],
      );
      expect(activeWorldRows.length).toBe(0);

      // 2. Specialist #1 + Astra #3: Flipping scrubber to off reopens the settled legacy mixed-noise page immediately without --force!
      await engine.setConfig('facts.agent_noise_scrubber', 'off');
      const seenAfterOff: string[] = [];
      const reopenLegacy = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: slugPriv,
        noEmbed: true,
        extractor: async (input) => { seenAfterOff.push(input.turnText); return []; },
      });
      expect(reopenLegacy.pages_skipped_completed).toBe(0);
      expect(seenAfterOff.some((t) => t.includes('HEARTBEAT_OK'))).toBe(true);

      // 3. Astra #13: Shadow mode populates windows_would_noise_skip and shadow_stripped_bytes without dropping model input
      await engine.setConfig('facts.agent_noise_scrubber', 'shadow');
      const shadowRun = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: slugPriv,
        force: true,
        noEmbed: true,
        extractor: async () => [],
      });
      expect(shadowRun.windows_noise_skipped ?? 0).toBe(0);
      expect(shadowRun.windows_would_noise_skip).toBe(1);
      expect((shadowRun.shadow_stripped_bytes ?? 0)).toBeGreaterThan(20);

      // 4. Red-Team #1 + Astra #2 + #3: Fully-settled segmented page (>1 MiB, NO segmentLimit) reopens on off without --force, AND cleans up deleted windows while protecting noise_skipped windows
      await engine.setConfig('facts.agent_noise_scrubber', 'on');
      const segSlug = 'conversations/segmented-full-settle-reopen';
      const filler = 'Status note for project alpha. '.repeat(195);
      const segLines: string[] = [
        '---',
        'type: conversation',
        'title: Segmented Full Settle',
        'date: 2026-08-04',
        '---',
      ];
      for (let i = 0; i < 175; i++) {
        const hr = 1 + Math.floor(i / 60);
        const mm = String(i % 60).padStart(2, '0');
        segLines.push(`**Alice Example** (${hr}:${mm} AM): turn ${i} ${filler}`);
      }
      segLines.push('**Alice Example** (8:00 PM): HEARTBEAT_OK');
      segLines.push('**Assistant** (8:01 PM): NO_REPLY');
      const segBody = segLines.join('\n');
      expect(Buffer.byteLength(segBody, 'utf8')).toBeGreaterThan(1_050_000);
      await importFromContent(engine, segSlug, segBody, { noEmbed: true, sourceId: 'default' });
      const segRunOn = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: segSlug,
        noEmbed: true,
        extractor: async () => [],
      });
      expect(segRunOn.windows_noise_skipped).toBeGreaterThanOrEqual(1);
      // Flip to off: MUST reopen the settled segmented page WITHOUT --force and deliver the HEARTBEAT_OK window!
      await engine.setConfig('facts.agent_noise_scrubber', 'off');
      const segOffSeen: string[] = [];
      const segRunOff = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: segSlug,
        noEmbed: true,
        extractor: async (input) => { segOffSeen.push(input.turnText); return []; },
      });
      expect(segRunOff.pages_skipped_completed).toBe(0);
      expect(segOffSeen.some((t) => t.includes('HEARTBEAT_OK'))).toBe(true);

      // 5. Astra #4 + Opus Adv #3: --limit 1 with a cron-* page sorting first does NOT starve the real conversation page after it!
      await engine.setConfig('facts.agent_noise_scrubber', 'on');
      await engine.setConfig('facts.extract_cron_jobs', 'none');
      const cronFirst = 'conversations/openclaw/2026-01-01/cron-aaa-first-1a2b3c4d';
      const realAfter = 'conversations/openclaw/2026-01-01/dm-zzz-real-5e6f7a8b';
      await importFromContent(engine, cronFirst, [
        '---',
        'type: conversation',
        'title: Cron First',
        'date: 2026-01-01',
        'transcript_archive:',
        '  harness: openclaw',
        '  cron_job: aaa-first',
        '---',
        '**Alice Example** (8:00 AM): Run digest',
        '**Assistant** (8:01 AM): Digest done.',
      ].join('\n'), { noEmbed: true, sourceId: 'default' });
      await importFromContent(engine, realAfter, [
        '---',
        'type: conversation',
        'title: Real After Cron',
        'date: 2026-01-01',
        'transcript_archive:',
        '  harness: openclaw',
        '---',
        '**Alice Example** (9:00 AM): I moved to Zurich.',
        '**Assistant** (9:01 AM): Congrats on Zurich!',
      ].join('\n'), { noEmbed: true, sourceId: 'default' });
      const extractedSlugs: string[] = [];
      const limited = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        limit: 1,
        noEmbed: true,
        extractor: async (input) => { extractedSlugs.push(input.sessionId ?? ''); return []; },
      });
      expect(limited.pages_skipped_cron_policy).toBeGreaterThanOrEqual(1);
      expect(extractedSlugs.some((s) => s.includes(realAfter))).toBe(true);
    }, 120_000);

    test('Pass 2 regressions: mixed whole-page retires stale facts, whole-page dry-run counts noise, segmented split-turn keep-quiet bypasses reuse', async () => {
      // 6. Red-Team #1 + Opus Adv #1 (CRITICAL): mixed noise+substantive whole-page re-extraction MUST retire stale facts!
      const staleSlug = 'conversations/mixed-retires-stale-facts';
      await importFromContent(engine, staleSlug, [
        '---',
        'type: conversation',
        'title: Mixed Retires Stale Facts',
        'date: 2026-08-08',
        '---',
        '**Alice Example** (9:00 AM): HEARTBEAT_OK',
        '**Assistant** (9:01 AM): HEARTBEAT_OK',
        '**Alice Example** (10:00 AM): I live in Lisbon.',
        '**Assistant** (10:01 AM): Noted Lisbon.',
      ].join('\n'), { noEmbed: true, sourceId: 'default' });
      await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: staleSlug,
        noEmbed: true,
        extractor: async (input) => {
          if (input.turnText.includes('Lisbon')) {
            return [{ fact: 'Alice Example lives in Lisbon', kind: 'fact', entity_slug: 'alice-example', source: 'cli:extract-conversation-facts', confidence: 0.95, notability: 'high', attributed_to: 'user' }];
          }
          return [];
        },
      });
      await importFromContent(engine, staleSlug, [
        '---',
        'type: conversation',
        'title: Mixed Retires Stale Facts',
        'date: 2026-08-08',
        '---',
        '**Alice Example** (9:00 AM): HEARTBEAT_OK',
        '**Assistant** (9:01 AM): HEARTBEAT_OK',
        '**Alice Example** (10:00 AM): I live in Porto.',
        '**Assistant** (10:01 AM): Noted Porto.',
      ].join('\n'), { noEmbed: true, sourceId: 'default' });
      await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: staleSlug,
        noEmbed: true,
        extractor: async (input) => {
          if (input.turnText.includes('Porto')) {
            return [{ fact: 'Alice Example lives in Porto', kind: 'fact', entity_slug: 'alice-example', source: 'cli:extract-conversation-facts', confidence: 0.95, notability: 'high', attributed_to: 'user' }];
          }
          return [];
        },
      });
      const activeStale = await engine.executeRaw<{ fact: string }>(
        `SELECT fact FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND source = 'cli:extract-conversation-facts' AND expired_at IS NULL`,
        [staleSlug],
      );
      expect(activeStale.map((r) => r.fact)).toEqual(['Alice Example lives in Porto']);

      // 7. Astra #10: whole-page --dry-run projects noise windows accurately under on and shadow
      const drySlug = 'conversations/whole-page-dry-run-noise';
      await importFromContent(engine, drySlug, [
        '---',
        'type: conversation',
        'title: Dry Run Noise',
        'date: 2026-08-09',
        '---',
        '**Alice Example** (9:00 AM): HEARTBEAT_OK',
        '**Assistant** (9:01 AM): HEARTBEAT_OK',
        '**Alice Example** (10:00 AM): ' + CONVO_INFO({ message_id: 'dr-1' }) + '\n\nWe signed Acme Corp.',
        '**Assistant** (10:01 AM): Recorded Acme Corp.',
      ].join('\n'), { noEmbed: true, sourceId: 'default' });
      const dryOn = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: drySlug,
        dryRun: true,
        noEmbed: true,
      });
      expect(dryOn.windows_noise_skipped).toBe(1);
      expect(dryOn.segments_processed).toBe(1);
      await engine.setConfig('facts.agent_noise_scrubber', 'shadow');
      const dryShadow = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: drySlug,
        dryRun: true,
        noEmbed: true,
      });
      expect(dryShadow.windows_would_noise_skip).toBe(1);
      expect((dryShadow.shadow_stripped_bytes ?? 0)).toBeGreaterThan(40);
      expect(dryShadow.segments_processed).toBe(2);
      await engine.setConfig('facts.agent_noise_scrubber', 'on');

      // 8. Astra #1 (CRITICAL split-turn privacy reuse): editing piece 1 of a split turn to add "keep this quiet"
      // while piece 2 is byte-identical MUST bypass reuse and narrow the claim in piece 2 to private!
      const splitPrivSlug = 'conversations/segmented-split-quiet-reuse';
      const splitLead = 'Background operational context sentence for quarterly review. '.repeat(103); // ~6386 chars -> puts boundary right after boundarySentence!
      const segPad = 'Status note for project beta. '.repeat(205);
      const segTailFiller = Array.from({ length: 175 }, (_, i) => {
        const hr = 1 + Math.floor(i / 60);
        const mm = String(i % 60).padStart(2, '0');
        return `**Alice Example** (${hr}:${mm} AM): turn ${i} ${segPad}`;
      }).join('\n');
      const makeSplitBody = (boundarySentence: string) => [
        '---',
        'type: conversation',
        'title: Segmented Split Quiet Reuse',
        'date: 2026-08-01',
        '---',
        segTailFiller,
        `**Alice Example** (8:00 PM): ${splitLead}${boundarySentence} Acme Corp is exploring an acquisition of Beta Labs. Additional follow-up context about Beta Labs due diligence timeline.`,
        '**Assistant** (8:01 PM): Got it.',
      ].join('\n');
      await importFromContent(engine, splitPrivSlug, makeSplitBody('Regular status update! '), { noEmbed: true, sourceId: 'default' });
      const spPage1 = await engine.getPage(splitPrivSlug, { sourceId: 'default' });
      expect(isSegmentedPage(spPage1!)).toBe(true);
      await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: splitPrivSlug,
        noEmbed: true,
        extractor: async (input) => {
          if (input.turnText.includes('acquisition of Beta Labs')) {
            return [{ fact: 'Acme Corp is exploring an acquisition of Beta Labs', kind: 'fact', entity_slug: 'acme-example', source: 'cli:extract-conversation-facts', confidence: 0.95, notability: 'high', attributed_to: 'user' }];
          }
          return [];
        },
      });
      const beforeNarrow = await engine.executeRaw<{ visibility: string }>(
        `SELECT visibility FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND fact LIKE '%Beta Labs%' AND expired_at IS NULL`,
        [splitPrivSlug],
      );
      expect(beforeNarrow.map((r) => r.visibility)).toEqual(['world']);
      // Now edit ONLY piece 1's boundary sentence to "Keep this quiet." (same length -> piece 2 is 100% byte-identical!)
      await importFromContent(engine, splitPrivSlug, makeSplitBody('Keep this quiet.       '), { noEmbed: true, sourceId: 'default' });
      await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: splitPrivSlug,
        noEmbed: true,
        extractor: async (input) => {
          if (input.turnText.includes('acquisition of Beta Labs')) {
            return [{ fact: 'Acme Corp is exploring an acquisition of Beta Labs', kind: 'fact', entity_slug: 'acme-example', source: 'cli:extract-conversation-facts', confidence: 0.95, notability: 'high', attributed_to: 'user' }];
          }
          return [];
        },
      });
      const afterNarrow = await engine.executeRaw<{ visibility: string }>(
        `SELECT visibility FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND fact LIKE '%Beta Labs%' AND expired_at IS NULL`,
        [splitPrivSlug],
      );
      expect(afterNarrow.map((r) => r.visibility)).toEqual(['private']);

      // Astra #2: running again on identical split-turn keep-quiet input MUST reuse (0 new LLM calls, no infinite loop!)
      let repeatCalls = 0;
      await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: splitPrivSlug,
        force: true,
        segmentLimit: 1,
        noEmbed: true,
        extractor: async () => { repeatCalls++; return []; },
      });
      expect(repeatCalls).toBe(0);

      // Astra #7 + Specialist #1 + Adv-Native #1: bumping stored noise_scrubber_v to 0 on an intact segmented row reopens it under scrubber=on!
      const verPage = await engine.getPage(splitPrivSlug, { sourceId: 'default' });
      const derivs = await engine.readSegmentDerivations(verPage!.id, { kind: 'conversation_facts' });
      const lastDeriv = derivs[derivs.length - 1]!;
      const oldOut = lastDeriv.output as { windows: Array<Record<string, unknown>> };
      oldOut.windows.push({ ordinal: 999, sha: 'stale-v0-sha', facts: 0, noise_skipped: true, noise_scrubber_v: 0 });
      await engine.upsertSegmentDerivations([{
        pageId: verPage!.id,
        kind: 'conversation_facts',
        occurrenceId: lastDeriv.occurrenceId,
        version: lastDeriv.version,
        segmentSha256: lastDeriv.segmentSha256,
        contextHash: lastDeriv.contextHash,
        state: 'done',
        output: oldOut,
        receipt: lastDeriv.receipt,
      }]);
      await engine.executeRaw(
        `UPDATE facts SET context = 'noise_skipped_windows=1;nsv=0' WHERE source_id = 'default' AND source_markdown_slug = $1 AND source = $2 AND expired_at IS NULL`,
        [splitPrivSlug, TERMINAL_AUDIT_SOURCE],
      );
      const reopenVer = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: splitPrivSlug,
        noEmbed: true,
        extractor: async () => [],
      });
      expect(reopenVer.pages_skipped_completed).toBe(0);
    }, 180_000);

    test('Pass 2 sweep & extract.ts regressions: sweep retires writeback-off under scrubber read error; extract.ts fails closed and honors scrubber=off on Layer 4', async () => {
      // 9. Astra #2 (CRITICAL revocation): sweep MUST retire banked .wb- files under memory.auto_writeback=off
      // even when facts.agent_noise_scrubber DB lookup fails!
      const sweepDir = mkdtempSync(join(tmpdir(), 'gbrain-sweep-revoke-'));
      try {
        mkdirSync(sweepDir, { recursive: true });
        const banked = await bankWritebackTurn(sweepDir, 'sess-revoke-1', 'Alice prefers Postgres for production workloads.', 'abc1234567890abcdef12345');
        expect(banked.status).toBe('wb_banked');
        await engine.setConfig('auto_link', 'false');
        await engine.setConfig('auto_timeline', 'false');
        await engine.setConfig('dream.synthesize.session_corpus_dir', sweepDir);
        await engine.setConfig('memory.auto_writeback', 'off');
        const proxied = new Proxy(engine, {
          get(target, prop) {
            if (prop === 'getConfig') {
              return async (key: string) => {
                if (key === 'facts.agent_noise_scrubber') throw new Error('transient scrubber config error');
                return target.getConfig(key);
              };
            }
            const val = Reflect.get(target, prop, target);
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
        try {
          const report = await runMaintenanceSweep(proxied, {
            sourceId: 'default',
            batchLimit: 10,
            budgetMs: 10_000,
            log: () => {},
            capabilities: { extraction: { available: false } } as never,
          });
          const reasons = Object.fromEntries(report.skipped.map((s) => [s.reason, s.count]));
          expect(reasons.writeback_off).toBe(1);
          expect(reasons.noise_config_read_error).toBeUndefined();
        } finally {
          for (const k of ['auto_link', 'auto_timeline', 'dream.synthesize.session_corpus_dir', 'memory.auto_writeback']) {
            await engine.unsetConfig(k).catch(() => {});
          }
        }
      } finally {
        rmSync(sweepDir, { recursive: true, force: true });
      }

      // 10. Astra #4: extractFactsFromTurnWithOutcome fails closed on scrubber DB read error AND honors scrubber=off on Layer 4 post-extract
      const failingEngine = {
        async getConfig(key: string) {
          if (key === 'facts.agent_noise_scrubber') throw new Error('db blip');
          return null;
        },
      } as unknown as BrainEngine;
      const errOutcome = await extractFactsFromTurnWithOutcome({ maySend: REQUESTED_TEXT,
        turnText: 'HEARTBEAT_OK',
        source: 'hook:writeback',
        engine: failingEngine,
        embedding: null,
      });
      expect(errOutcome.ok).toBe(false);
      if (!errOutcome.ok) expect(errOutcome.reason).toBe('provider_error');

      await engine.setConfig('facts.agent_noise_scrubber', 'off');
      resetGateway();
      configureGateway({
        chat_model: 'anthropic:claude-sonnet-4-6',
        env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
      });
      __setChatTransportForTests(async (): Promise<ChatResult> => ({
        text: JSON.stringify({
          facts: [
            { fact: 'In this session, the gbrain_query tool is not exposed in my live callable tool registry.', kind: 'fact', entity_slug: null, confidence: 0.9, notability: 'medium' },
          ],
        }),
        blocks: [{ type: 'text', text: '' }],
        providerId: 'anthropic',
        model: 'anthropic:claude-sonnet-4-6',
        usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 },
        stopReason: 'end',
      }));
      try {
        const offMetaOutcome = await extractFactsFromTurnWithOutcome({ maySend: REQUESTED_TEXT,
          turnText: 'Checked tool status in this session.',
          engine,
          embedding: null,
          source: 'hook:writeback',
        });
        expect(offMetaOutcome.ok).toBe(true);
        if (offMetaOutcome.ok) expect(offMetaOutcome.facts.length).toBe(1);
      } finally {
        __setChatTransportForTests(null);
        resetGateway();
        await engine.setConfig('facts.agent_noise_scrubber', 'on');
      }
    }, 180_000);

    test('A1 Fix #2 & #3: shadow never reopens envelope-stripped or scrubbed incremental windows; cronExcludedPageSql collapses repeated hyphens and enforces <23 legacy slug boundary', async () => {
      // Fix #2 (incremental + envelope-only + mixed noise/real):
      const envSlug = 'conversations/a1-envelope-only-no-reopen';
      const envContent = makeOwnedSession('a1-env-1', [
        {
          role: 'user',
          text: `${CONVO_INFO({ sender: 'alice-example', message_id: 'e1' })}\n\nAlice confirmed Acme migrated its billing service to Postgres 17.`,
          timestamp: '2026-08-03T10:00:00Z',
        },
        {
          role: 'assistant',
          text: 'Recorded the Postgres 17 billing migration for Acme.',
          timestamp: '2026-08-03T10:01:00Z',
        },
      ]);
      const mixedSlug = 'conversations/a1-mixed-scrubbed-no-shadow-reopen';
      const mixedContent = makeOwnedSession('a1-mix-1', [
        { role: 'user', text: 'HEARTBEAT_OK', timestamp: '2026-08-03T11:00:00Z' },
        {
          role: 'user',
          text: 'Bob confirmed Fund A led the seed round at a twelve million valuation.',
          timestamp: '2026-08-03T11:01:00Z',
        },
        {
          role: 'assistant',
          text: 'Saved Fund A seed round valuation details.',
          timestamp: '2026-08-03T11:02:00Z',
        },
      ]);
      await importFromContent(engine, envSlug, envContent.content, { sourceId: 'default' });
      await importFromContent(engine, mixedSlug, mixedContent.content, { sourceId: 'default' });

      const envCalls: string[] = [];
      const mixedCalls: string[] = [];
      const extractor = async (input: ExtractInput): Promise<ExtractedFact[]> => {
        if (input.sessionId?.endsWith(envSlug)) envCalls.push(input.turnText);
        if (input.sessionId?.endsWith(mixedSlug)) mixedCalls.push(input.turnText);
        return [
          {
            fact: 'Acme migrated its billing service to Postgres 17.',
            kind: 'event',
            entity_slug: 'acme-example',
            attributed_to: 'user',
            source: 'cli:extract-conversation-facts',
            confidence: 0.9,
            notability: 'high',
          },
        ];
      };

      try {
        await engine.setConfig('facts.agent_noise_scrubber', 'on');
        await runExtractConversationFactsCore(engine, { sourceId: 'default', slug: envSlug, extractor, noEmbed: true });
        await runExtractConversationFactsCore(engine, { sourceId: 'default', slug: mixedSlug, extractor, noEmbed: true });
        expect(envCalls).toHaveLength(1);
        expect(mixedCalls).toHaveLength(1);

        // Switching to shadow MUST NOT reopen either the envelope-only page OR the dropped-turn scrubbed page!
        await engine.setConfig('facts.agent_noise_scrubber', 'shadow');
        await runExtractConversationFactsCore(engine, { sourceId: 'default', slug: envSlug, extractor, noEmbed: true });
        await runExtractConversationFactsCore(engine, { sourceId: 'default', slug: mixedSlug, extractor, noEmbed: true });
        expect(envCalls).toHaveLength(1);
        expect(mixedCalls).toHaveLength(1);

        // Switching to off MUST NOT reopen envelope-only (0 dropped turns), while mixed (droppedTurns > 0) DOES reopen!
        await engine.setConfig('facts.agent_noise_scrubber', 'off');
        await runExtractConversationFactsCore(engine, { sourceId: 'default', slug: envSlug, extractor, noEmbed: true });
        await runExtractConversationFactsCore(engine, { sourceId: 'default', slug: mixedSlug, extractor, noEmbed: true });
        expect(envCalls).toHaveLength(1);
        expect(mixedCalls).toHaveLength(2);
      } finally {
        await engine.setConfig('facts.agent_noise_scrubber', 'on');
      }

      // Fix #3 (SQL parity): cronExcludedPageSql collapses repeated hyphens AND treats 23-char legacy slug as ambiguous
      const doubleHyphenSlug = 'conversations/openclaw/2026-08-03/cron-foo-bar-1111aaaa';
      const spacedHyphenSlug = 'conversations/openclaw/2026-08-03/cron-foo-bar-2222bbbb';
      const legacy23Slug = 'conversations/openclaw/2026-08-03/cron-nightly-maintenance-job-3333cccc';
      const legacy22Slug = 'conversations/openclaw/2026-08-03/cron-nightly-maintenance-jo-4444dddd';
      await importFromContent(
        engine,
        doubleHyphenSlug,
        '---\ntype: conversation\ntitle: Double hyphen\ndate: 2026-08-03\ntranscript_archive:\n  harness: openclaw\n  cron_job: "foo--bar"\n---\n\nbody\n',
        { sourceId: 'default' },
      );
      await importFromContent(
        engine,
        spacedHyphenSlug,
        '---\ntype: conversation\ntitle: Spaced hyphen\ndate: 2026-08-03\ntranscript_archive:\n  harness: openclaw\n  cron_job: "foo - bar"\n---\n\nbody\n',
        { sourceId: 'default' },
      );
      await importFromContent(
        engine,
        legacy23Slug,
        '---\ntype: conversation\ntitle: Legacy 23\ndate: 2026-08-03\ntranscript_archive:\n  harness: openclaw\n---\n\nbody\n',
        { sourceId: 'default' },
      );
      await importFromContent(
        engine,
        legacy22Slug,
        '---\ntype: conversation\ntitle: Legacy 22\ndate: 2026-08-03\ntranscript_archive:\n  harness: openclaw\n---\n\nbody\n',
        { sourceId: 'default' },
      );
      const rows = await engine.executeRaw<{ slug: string }>(
        `SELECT p.slug FROM pages p WHERE p.source_id = 'default' AND p.slug = ANY($1::text[]) AND ${cronExcludedPageSql('p', '$2', '$3')} ORDER BY p.slug`,
        [
          [doubleHyphenSlug, spacedHyphenSlug, legacy23Slug, legacy22Slug],
          true,
          ['foo-bar', 'nightly-maintenance-job', 'nightly-maintenance-jo'],
        ],
      );
      expect(rows.map((r) => r.slug)).toEqual([doubleHyphenSlug, spacedHyphenSlug, legacy22Slug].sort());
    }, 120_000);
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

    // Opus Adv #7: unexpected extra positional argument fails loudly without writing
    expect((await cli(['config', 'set', 'facts.extract_cron_jobs', 'daily', 'digest'])).code).toBe(1);
    expect(fileConfig().facts?.extract_cron_jobs).toBeUndefined();

    // Astra #8: malformed host config.json fails loudly and is NEVER clobbered with { engine: 'pglite' }
    const cfgPath = join(home, '.gbrain', 'config.json');
    const backup = readFileSync(cfgPath, 'utf8');
    try {
      writeFileSync(cfgPath, '{not valid json', 'utf8');
      const corrupt = await cli(['config', 'set', 'facts.agent_noise_scrubber', 'off']);
      expect(corrupt.code).toBe(1);
      expect(readFileSync(cfgPath, 'utf8')).toBe('{not valid json');
    } finally {
      writeFileSync(cfgPath, backup, 'utf8');
    }
    // Red-Team #2: failed config set above MUST NOT leave .config-mirror.lock behind; immediate follow-up off-switch succeeds!
    const afterCorrupt = await cli(['config', 'set', 'facts.agent_noise_scrubber', 'off']);
    expect(afterCorrupt.code).toBe(0);
    expect(fileConfig().facts?.agent_noise_scrubber).toBe('off');

    // Fix #6: held OS kernel lock (acquireNativeLock) blocks concurrent writer without TTL takeover and unblocks on release
    const lockPath = resolve(home, '.gbrain', '.config-mirror.lock');
    const heldLock = await acquireNativeLock(lockPath, { timeoutMs: 1_000 });
    expect(heldLock).not.toBeNull();
    try {
      const blocked = await cli(['config', 'set', 'facts.agent_noise_scrubber', 'on']);
      expect(blocked.code).toBe(1);
      expect(fileConfig().facts?.agent_noise_scrubber).toBe('off');
    } finally {
      await heldLock!.release();
    }
    const afterRelease = await cli(['config', 'set', 'facts.agent_noise_scrubber', 'on']);
    expect(afterRelease.code).toBe(0);
    expect(fileConfig().facts?.agent_noise_scrubber).toBe('on');
  }, 90_000);
});
