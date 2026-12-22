/**
 * #13131: Claude Code stores `/note Alice Example moved to Acme Example ...` as
 * `<command-message>`, `<command-name>`, and `<command-args>`. The text inside
 * `<command-args>` is what the person typed, so the default-ON agent noise scrubber must
 * strip only the wrapper tags while preserving non-empty `<command-args>` text across
 * session corpus sweeps and archived conversation extraction. Empty `<command-args>`
 * (e.g. `/clear`) must still be dropped as `empty_after_preamble`.
 *
 * Both engines: PGLite always, Postgres with DATABASE_URL (test/postgres-unit-arms.txt).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { __setChatTransportForTests, type ChatResult } from '../src/core/ai/gateway.ts';
import type { CapabilityReport } from '../src/core/capability.ts';
import { conversationOutcomesStaleCheck } from '../src/commands/doctor/checks/conversation-outcomes.ts';
import { shouldReopenNoiseOutcome } from '../src/core/facts/conversation-noise-policy.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { isSegmentedPage } from '../src/core/page-body/page-shape.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { runMaintenanceSweep } from '../src/core/sweep.ts';
import {
  AGENT_NOISE_SCRUBBER_RULES_VERSION,
  classifyNoiseTurn,
  findEnvelopeExclusionSpans,
  projectSpansOntoSlice,
  stripAgentPreamble,
} from '../src/core/transcripts/agent-noise-scrubber.ts';
import { parseTranscript, toCorpusText } from '../src/core/transcripts/claude-code-jsonl.ts';
import { renderSessionParts } from '../src/core/transcripts/render.ts';
import { stripNonProseForSignals } from '../src/core/facts/write-promise-signals.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { testBackends } from './helpers/test-backends.ts';

const SAID = 'Alice Example moved to Acme Example as finance lead in March.';
const slash = (name: string, args: string) =>
  `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>${args ? `\n<command-args>${args}</command-args>` : '\n<command-args></command-args>'}`;
const KEYED: CapabilityReport = {
  embeddings: { available: false },
  extraction: { available: true, provider: 'anthropic' },
  search: 'keyword-only',
  mode: 'keyed',
};

describe('agent-noise-scrubber <command-args> preservation (unit)', () => {
  test('preserves non-empty <command-args> text while stripping wrapper tags', () => {
    const turn = slash('note', SAID);
    const res = classifyNoiseTurn(turn);
    expect(res.noise).toBe(false);
    expect(res.reason).toBeNull();
    expect(res.hasSurvivingText).toBe(true);
    expect(res.scrubbed).toBe(SAID);
    expect(res.scrubbed).not.toContain('<command-');
  });

  test('drops empty or whitespace-only <command-args> as empty_after_preamble (/clear control)', () => {
    for (const emptyArgs of ['', '   ', '\n  \t  ']) {
      const turn = `<command-message>clear</command-message>\n<command-name>/clear</command-name>\n<command-args>${emptyArgs}</command-args>`;
      const res = classifyNoiseTurn(turn);
      expect(res.noise).toBe(true);
      expect(res.reason).toBe('empty_after_preamble');
      expect(res.scrubbed.trim()).toBe('');
    }
  });

  test('preserves newline boundary when additional user lines follow </command-args>', () => {
    const turn = `<command-message>note</command-message>\n<command-name>/note</command-name>\n<command-args>${SAID}</command-args>\nFollow-up line about Acme Example.`;
    const pre = stripAgentPreamble(turn);
    expect(pre.text).toBe(`${SAID}\nFollow-up line about Acme Example.`);
  });

  test('projects split <command-args> tag spans cleanly across chunk slices', () => {
    const body = 'Alpha sentence for slice one. ' + 'Beta sentence for slice two. '.repeat(2);
    const turn = slash('note', body);
    const spans = findEnvelopeExclusionSpans(turn);
    const cut = Math.floor(turn.length / 2);
    const part1 = projectSpansOntoSlice(turn.slice(0, cut), 0, spans);
    const part2 = projectSpansOntoSlice(turn.slice(cut), cut, spans);
    expect(part1 + part2).toBe(body);
  });

  test('an outcome of rules version 1 stays settled and version 0 or an unknown one reopens', () => {
    expect(AGENT_NOISE_SCRUBBER_RULES_VERSION).toBe(2);
    const reopens = (v: number) => shouldReopenNoiseOutcome(`noise_scrubbed_windows=1;nsv=${v}; extractor_version=2`, 'on');
    expect([0, 1, 2, 3, 10, 21].map(reopens)).toEqual([true, false, false, true, true, true]);
  });

  test('write-promise-signals unwraps <command-args> user text while dropping empty args and wrapper tags', () => {
    expect(stripNonProseForSignals(slash('note', SAID))).toContain(SAID);
    expect(stripNonProseForSignals(slash('note', SAID))).not.toContain('command-name');
    expect(stripNonProseForSignals(slash('clear', '')).trim()).toBe('');
  });

  test('sibling control: parseTranscript still keeps slash commands off genuineUserTurnIndexes (Stop-hook writeback)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-slash-control-'));
    try {
      const jsonl = join(dir, 'session.jsonl');
      writeFileSync(
        jsonl,
        JSON.stringify({ type: 'user', sessionId: 's-ctrl', message: { role: 'user', content: slash('note', SAID) } }) + '\n',
      );
      const parsed = parseTranscript(jsonl);
      expect(parsed.turns.length).toBe(1);
      expect(parsed.genuineUserTurnIndexes).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

for (const kind of testBackends()) {
  describe(`slash command <command-args> fact extraction (${kind})`, () => {
    let engine: PGLiteEngine | PostgresEngine;
    let admin: ReturnType<typeof postgres> | undefined;
    let dbName = '';
    let dir: string;
    let sent: string[];

    beforeAll(async () => {
      if (kind === 'pglite') {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        return;
      }
      assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
      admin = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false });
      dbName = `gbrain_test_slash_args_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      await admin.unsafe(`CREATE DATABASE ${dbName}`);
      const u = new URL(process.env.DATABASE_URL!);
      u.pathname = `/${dbName}`;
      engine = new PostgresEngine();
      await engine.connect({ database_url: u.toString(), poolSize: 4 });
      await engine.initSchema();
    }, 300_000);

    afterAll(async () => {
      await engine.disconnect().catch(() => {});
      if (admin && dbName) {
        await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
        await admin.end();
      }
    });

    beforeEach(async () => {
      await engine.executeRaw('DELETE FROM facts');
      dir = mkdtempSync(join(tmpdir(), 'gbrain-slash-corpus-'));
      await engine.setConfig('dream.synthesize.session_corpus_dir', dir);
      sent = [];
      __setChatTransportForTests(async (request): Promise<ChatResult> => {
        const text = String(request.messages[0]?.content ?? '');
        sent.push(text);
        const facts = text.includes(SAID)
          ? [{ fact: SAID, kind: 'event', entity: null, confidence: 0.9, notability: 'high' }]
          : [];
        return {
          text: JSON.stringify({ facts }),
          blocks: [],
          stopReason: 'end',
          model: 'anthropic:test-stub',
          providerId: 'anthropic',
          usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
        };
      });
    });

    afterEach(() => {
      __setChatTransportForTests(null);
      rmSync(dir, { recursive: true, force: true });
    });

    function writeCorpus(userText: string): void {
      const jsonl = join(dir, 'session.jsonl');
      const rec = (type: 'user' | 'assistant', text: string, extra = {}) =>
        JSON.stringify({ type, sessionId: 's1', message: { role: type, content: text }, ...extra });
      writeFileSync(
        jsonl,
        [
          rec('user', userText),
          rec('user', `Save what the user says.\n\nARGUMENTS: ${SAID}`, { isMeta: true }),
          rec('assistant', 'I will check the schedule next.'),
        ].join('\n') + '\n',
      );
      writeFileSync(join(dir, 's1.txt'), toCorpusText(parseTranscript(jsonl).turns));
    }

    const sweep = () =>
      runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, budgetMs: 60_000, batchLimit: 20 });
    const countFacts = async () =>
      (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE expired_at IS NULL AND fact = $1', [SAID]))
        .length;

    test('control: plain message sentence is saved by sweep', async () => {
      writeCorpus(SAID);
      await sweep();
      expect(await countFacts()).toBe(1);
    }, 60_000);

    test('session corpus sweep extracts facts typed inside /note <command-args>', async () => {
      writeCorpus(slash('note', SAID));
      await sweep();
      await sweep();
      expect(await countFacts()).toBe(1);
    }, 60_000);

    test('session corpus sweep still drops /clear with empty <command-args> without sending harness tags', async () => {
      writeCorpus(slash('clear', ''));
      await sweep();
      expect(await countFacts()).toBe(0);
      expect(sent.filter((t) => t.includes('command-name'))).toEqual([]);
    }, 60_000);

    test('archived conversation extraction delivers /note <command-args> text to extractor', async () => {
      const part = renderSessionParts(
        {
          session: {
            meta: { harness: 'claude-code', sessionId: 'archive-slash-1' },
            messages: [
              { role: 'user', text: slash('note', SAID), timestamp: '2026-08-03T10:00:00.000Z' },
              { role: 'assistant', text: 'I will check the schedule next.', timestamp: '2026-08-03T10:00:05.000Z' },
            ],
          },
          redactionCount: 0,
          imperativesFlagged: 0,
        } as never,
        { sourcePath: '' } as never,
      ).parts[0]!;
      await importFromContent(engine, part.slug, part.content, {
        noEmbed: true,
        sourceId: 'default',
        ingested_via: 'cli:transcripts-ingest',
        source_kind: 'transcript:claude-code',
      } as never);
      const seen: string[] = [];
      await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: part.slug,
        noEmbed: true,
        extractor: async (input: { turnText: string }) => {
          seen.push(input.turnText);
          return [];
        },
      } as never);
      expect(seen.join('\n')).toContain(SAID);
    }, 60_000);

    for (const segmented of [false, true]) {
      test(`a ${segmented ? 'segmented' : 'whole'} page read under rules version 1 is counted by doctor and read again only with --force`, async () => {
        const slug = `conversations/slash-v1-${segmented ? 'segmented' : 'whole'}`;
        await engine.setConfig('pages.segmented_storage', segmented ? 'on' : 'off');
        const filler = 'Status note for project beta. '.repeat(205);
        const old = segmented ? Array.from({ length: 175 }, (_, i) => `**Alice Example** (${1 + Math.floor(i / 60)}:${String(i % 60).padStart(2, '0')} AM): turn ${i} ${filler}`) : [];
        const body = (more: string[] = []) => ['---', 'type: conversation', 'title: Slash text', 'date: 2026-08-01', '---', ...old,
          `**Alice Example** (8:00 PM): ${slash('note', SAID)}`, '**Assistant** (8:01 PM): I will check the schedule next.', ...more].join('\n');
        const put = (content: string) => importFromContent(engine, slug, content, { noEmbed: true, sourceId: 'default' });
        const run = async (opts: { force?: boolean; slugs?: string[] } = {}) => {
          const seen: string[] = [];
          const result = await runExtractConversationFactsCore(engine, { sourceId: 'default', ...(opts.slugs ? opts : { slug, ...opts }), noEmbed: true,
            extractor: async (input: { turnText: string }) => { seen.push(input.turnText); return []; } } as never);
          return { calls: seen.length, said: seen.some(text => text.includes(SAID)), completed: result.pages_skipped_completed };
        };
        const doctor = () => conversationOutcomesStaleCheck(engine, ['default']);
        await put(body());
        const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
        expect(isSegmentedPage(page)).toBe(segmented);
        const first = await run();
        expect(first.said).toBe(true);
        expect((await doctor()).status).toBe('ok');

        await engine.executeRaw("UPDATE facts SET context = 'noise_scrubbed_windows=1;nsv=1; extractor_version=' || substring(context from 'extractor_version=([0-9]+)') WHERE source_markdown_slug = $1", [slug]);
        const row = (await engine.readSegmentDerivations(page.id, { kind: 'conversation_facts' })).at(-1);
        expect(!!row).toBe(segmented);
        if (row) {
          const windows = (row.output as { windows: Array<Record<string, unknown>> }).windows;
          windows.at(-1)!.noise_scrubbed = true;
          windows.at(-1)!.noise_scrubber_v = 1;
          await engine.upsertSegmentDerivations([row as never]);
        }

        expect(await run()).toEqual({ calls: 0, said: false, completed: 1 });
        const check = await doctor();
        expect(check.status).toBe('warn');
        expect(check.message).toStartWith('1 archived conversation page(s) were read before gbrain kept the text typed after a slash command');
        expect(check.message).toContain(`gbrain extract-conversation-facts --source-id default --slugs ${slug} --force --max-cost-usd 5 `);

        if (segmented) {
          await put(body(['**Alice Example** (11:00 PM): One more line about the plan.', '**Assistant** (11:01 PM): Noted.']));
          const appended = await run();
          expect(appended.calls).toBeGreaterThan(0);
          expect(appended.calls).toBeLessThan(first.calls);
          expect(appended.said).toBe(false);
          expect((await doctor()).details).toMatchObject({ slash_text_pages: 1 });
        }

        expect(await run({ slugs: [slug], force: true })).toMatchObject({ calls: 1, said: true });
        expect((await doctor()).status).toBe('ok');
        expect((await run()).calls).toBe(0);
      }, 180_000);
    }
  });
}
