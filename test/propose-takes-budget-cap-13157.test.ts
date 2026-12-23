/**
 * #13157: hold persistently truncated or unparseable pages in propose_takes
 * after 3 counted runs via A-25 instead of re-billing them on every dream run,
 * while keeping the 5-page failure-streak halt and systemic breaker active on
 * dead extractor lanes (single-code or mixed output_truncated / malformed).
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import {
  __setChatTransportForTests,
  configureGateway,
  resetGateway,
  type ChatOpts,
  type ChatResult,
} from '../src/core/ai/gateway.ts';
import { runCycle } from '../src/core/cycle.ts';
import { retryFailedProposals } from '../src/core/cycle/propose-takes-failures.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const MODEL = 'anthropic:claude-sonnet-5-5';
const VALID_TAKE_JSON = JSON.stringify([
  { claim_text: 'Acme Example closes its enterprise pilot before Q3', kind: 'bet', holder: 'brain', weight: 0.75 },
]);

interface RecordedCall {
  slug: string;
  maxTokens: number;
}

type StubReply = {
  text: string;
  model?: string;
  stopReason?: ChatResult['stopReason'];
};

const homes: string[] = [];

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-propose-hold-13157-'));
  homes.push(dir);
  return dir;
}

function fillerText(chars: number): string {
  const sentence = 'Acme Example expands its regional deployment and revises quarterly revenue guidance. ';
  return sentence.repeat(Math.ceil(chars / sentence.length)).slice(0, chars);
}

async function seedPage(engine: BrainEngine, slug: string, body: string, ageMinutes = 0): Promise<void> {
  await engine.putPage(
    slug,
    { title: slug, type: 'note' as never, compiled_truth: `slug-marker: ${slug}\n${body}`, frontmatter: {}, timeline: '' },
    { sourceId: 'default' },
  );
  if (ageMinutes > 0) {
    await engine.executeRaw(
      `UPDATE pages SET updated_at = now() - ($1::int * interval '1 minute') WHERE source_id = 'default' AND slug = $2`,
      [ageMinutes, slug],
    );
  }
}

function attachStub(
  handler: (slug: string, opts: ChatOpts, callIndex: number) => StubReply,
): { calls: RecordedCall[]; countFor: (slug?: string) => number } {
  const calls: RecordedCall[] = [];
  __setChatTransportForTests(async (opts) => {
    const prompt = opts.messages.map((m) => String(m.content)).join('');
    const slug = /slug-marker: (\S+)/.exec(prompt)?.[1] ?? 'unknown';
    const reply = handler(slug, opts, calls.length);
    const inputTokens = Math.ceil(prompt.length / 4);
    const outputTokens =
      reply.stopReason === 'length'
        ? (opts.maxTokens ?? 2048)
        : Math.max(1, Math.ceil(reply.text.length / 4));
    calls.push({ slug, maxTokens: opts.maxTokens ?? 0 });
    return {
      text: reply.text,
      blocks: [{ type: 'text', text: reply.text }],
      stopReason: reply.stopReason ?? 'end',
      model: reply.model ?? MODEL,
      providerId: 'anthropic',
      usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
      },
    } as ChatResult;
  });
  return {
    calls,
    countFor: (slug?: string) => (slug === undefined ? calls.length : calls.filter((c) => c.slug === slug).length),
  };
}

async function runProposeTakesDream(engine: BrainEngine, home: string): Promise<{
  status: string;
  summary: string;
  details: Record<string, unknown>;
}> {
  const report = await withEnv(
    { GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined },
    () => runCycle(engine, { brainDir: null, phases: ['propose_takes'] }),
  );
  const phase = report.phases.find((p) => p.phase === 'propose_takes');
  if (!phase) throw new Error('propose_takes phase missing from cycle report');
  return phase as unknown as { status: string; summary: string; details: Record<string, unknown> };
}

beforeEach(() => {
  resetGateway();
  __setChatTransportForTests(null);
  configureGateway({ chat_model: MODEL, env: { ANTHROPIC_API_KEY: 'sk-ant-test' } });
});

afterAll(() => {
  __setChatTransportForTests(null);
  configureGateway({
    embedding_model: 'openai:text-embedding-3-large',
    embedding_dimensions: 1536,
    env: { ...process.env },
  });
  resetGateway();
  for (const dir of homes) rmSync(dir, { recursive: true, force: true });
});

const arms = testBackends().map((backend) => ({
  backend,
  databaseUrl: backend === 'pglite' ? undefined : requirePostgresTestDatabase(),
}));

for (const { backend, databaseUrl } of arms) {
  describe(`#13157 propose_takes 3-run failure hold (${backend})`, () => {
    async function withBrain(fn: (engine: BrainEngine, home: string) => Promise<void>): Promise<void> {
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      const home = makeHome();
      try {
        await fn(engine, home);
      } finally {
        await close();
      }
    }

    test('a page truncated at both caps is held after 3 counted runs and stops re-billing', () =>
      withBrain(async (engine, home) => {
        const stub = attachStub((slug) =>
          slug === 'notes/always-cut'
            ? { text: '[{"claim_text":"Acme Ex', stopReason: 'length' }
            : { text: VALID_TAKE_JSON },
        );
        await seedPage(engine, 'notes/healthy', fillerText(2_000), 1);
        await seedPage(engine, 'notes/always-cut', fillerText(6_000), 0);

        for (let run = 0; run < 8; run++) {
          await runProposeTakesDream(engine, home);
        }
        expect(stub.countFor('notes/healthy')).toBe(1);
        expect(stub.countFor('notes/always-cut')).toBe(6); // 2 calls x 3 counted runs, then held

        const heldRows = await engine.executeRaw<{ claim_text: string }>(
          `SELECT claim_text FROM take_proposals WHERE source_id = 'default' AND page_slug = 'notes/always-cut'`,
        );
        expect(heldRows.map((r) => r.claim_text)).toEqual(['(extraction failed: output_truncated)']);

        // Releasing with --retry-failed lets a subsequent run re-extract it.
        const released = await retryFailedProposals(engine, 'default', 'notes/always-cut');
        expect(released.released).toEqual(['notes/always-cut']);
      }), 120_000);

    test('a page with an unparseable prose-only reply is held after 3 counted runs and stops re-billing', () =>
      withBrain(async (engine, home) => {
        const stub = attachStub((slug) =>
          slug === 'notes/prose-only'
            ? { text: 'There are no structured claims to output for this document.' }
            : { text: VALID_TAKE_JSON },
        );
        await seedPage(engine, 'notes/healthy', fillerText(2_000), 1);
        await seedPage(engine, 'notes/prose-only', fillerText(20_000), 0);

        for (let run = 0; run < 8; run++) {
          await runProposeTakesDream(engine, home);
        }
        expect(stub.countFor('notes/healthy')).toBe(1);
        expect(stub.countFor('notes/prose-only')).toBe(3); // 1 call x 3 counted runs, then held

        const heldRows = await engine.executeRaw<{ claim_text: string }>(
          `SELECT claim_text FROM take_proposals WHERE source_id = 'default' AND page_slug = 'notes/prose-only'`,
        );
        expect(heldRows.map((r) => r.claim_text)).toEqual(['(extraction failed: malformed)']);
      }), 120_000);

    test('post-response truncation/parse failure on a slug containing "unauthorized" does not trip global auth halt', () =>
      withBrain(async (engine, home) => {
        const stub = attachStub((slug) =>
          slug === 'incidents/unauthorized-access'
            ? { text: 'Not JSON prose only.' }
            : { text: VALID_TAKE_JSON },
        );
        await seedPage(engine, 'incidents/unauthorized-access', fillerText(2_000), 0);
        await seedPage(engine, 'notes/after-unauthorized', fillerText(2_000), 1);

        const phase = await runProposeTakesDream(engine, home);
        expect(phase.details.aborted_global_error).toBeUndefined();
        expect(phase.details.proposals_inserted).toBe(1);
        expect(stub.countFor('notes/after-unauthorized')).toBe(1);
      }), 120_000);

    test('controls: normal unchanged and edited pages re-extract cleanly', () =>
      withBrain(async (engine, home) => {
        const stub = attachStub(() => ({ text: VALID_TAKE_JSON }));
        await seedPage(engine, 'notes/normal', fillerText(4_000), 0);

        const r1 = await runProposeTakesDream(engine, home);
        expect(r1.status).toBe('ok');
        expect(r1.details.proposals_inserted).toBe(1);
        await runProposeTakesDream(engine, home);
        expect(stub.countFor('notes/normal')).toBe(1);

        await seedPage(engine, 'notes/normal', `${fillerText(4_000)}\nNew paragraph with a fresh take.`, 0);
        await runProposeTakesDream(engine, home);
        await runProposeTakesDream(engine, home);
        expect(stub.countFor('notes/normal')).toBe(2);
      }), 120_000);

    test('dead extractor lane keeps halting after all pages are recorded and never mass-holds after a single success', () =>
      withBrain(async (engine, home) => {
        const stub = attachStub((slug) =>
          slug === 'notes/one-healthy'
            ? { text: VALID_TAKE_JSON }
            : { text: '[{"claim_text":"cut', stopReason: 'length' },
        );
        for (let i = 0; i < 12; i++) {
          await seedPage(engine, `notes/all-cut-${i}`, fillerText(2_000), i + 1);
        }
        for (let run = 0; run < 6; run++) {
          const callsBefore = stub.calls.length;
          const phase = await runProposeTakesDream(engine, home);
          expect(phase.status).toBe('fail');
          expect(phase.details.aborted_failure_streak).toBe(true);
          expect(phase.details.systemic).toMatchObject({ code: 'item_failures_systemic' });
          expect(phase.details.failure_tombstones_written).toBe(0);
          expect(stub.calls.length - callsBefore).toBe(10);
        }

        await seedPage(engine, 'notes/one-healthy', fillerText(1_000), 0);
        const run7 = await runProposeTakesDream(engine, home);
        expect(run7.details.llm_calls_succeeded).toBe(1);
        expect(run7.details.systemic).toMatchObject({ code: 'item_failures_systemic' });
        expect(run7.details.failure_tombstones_written).toBe(0);

        for (let run = 0; run < 3; run++) {
          const callsBefore = stub.calls.length;
          const phase = await runProposeTakesDream(engine, home);
          expect(phase.status).toBe('fail');
          expect(phase.details.aborted_failure_streak).toBe(true);
          expect(phase.details.systemic).toMatchObject({ code: 'item_failures_systemic' });
          expect(phase.details.failure_tombstones_written).toBe(0);
          expect(stub.calls.length - callsBefore).toBe(10);
        }
        const heldRows = await engine.executeRaw<{ page_slug: string }>(
          `SELECT page_slug FROM take_proposals WHERE status = 'rejected'`,
        );
        expect(heldRows).toEqual([]);
      }), 120_000);

    test('5+ genuinely truncating pages alongside healthy pages still reach hold after healthy pages are cached', () =>
      withBrain(async (engine, home) => {
        const stub = attachStub((slug) =>
          slug.startsWith('notes/dense-')
            ? { text: '[{"claim_text":"cut', stopReason: 'length' }
            : { text: VALID_TAKE_JSON },
        );
        for (let i = 0; i < 15; i++) {
          await seedPage(engine, `notes/ok-${i}`, fillerText(800), i);
        }
        for (let i = 0; i < 5; i++) {
          await seedPage(engine, `notes/dense-${i}`, fillerText(2_000), 20 + i);
        }

        const run1 = await runProposeTakesDream(engine, home);
        expect(run1.details.llm_calls_succeeded).toBe(15);
        expect(run1.details.systemic).toBeUndefined();

        const run2 = await runProposeTakesDream(engine, home);
        expect(run2.details.aborted_failure_streak).toBeFalsy();
        expect(run2.details.systemic).toBeUndefined();

        const run3 = await runProposeTakesDream(engine, home);
        expect(run3.details.aborted_failure_streak).toBeFalsy();
        expect(run3.details.systemic).toBeUndefined();
        expect(run3.details.failure_tombstones_written).toBe(5);

        const callsBeforeRun4 = stub.calls.length;
        const run4 = await runProposeTakesDream(engine, home);
        expect(run4.status).toBe('ok');
        expect(stub.calls.length - callsBeforeRun4).toBe(0);
      }), 120_000);

    test('mixed output_truncated and malformed dead extractor lane keeps halting after one success and holds no pages', () =>
      withBrain(async (engine, home) => {
        const stub = attachStub((slug) => {
          if (slug === 'notes/one-healthy') return { text: VALID_TAKE_JSON };
          const idx = Number(slug.split('-').pop());
          return idx % 2 === 0
            ? { text: '[{"claim_text":"cut', stopReason: 'length' }
            : { text: 'Here are the extracted takes in prose without any JSON array.' };
        });
        for (let i = 0; i < 12; i++) {
          await seedPage(engine, `notes/mixed-bad-${i}`, fillerText(2_000), i + 1);
        }
        for (let run = 0; run < 4; run++) {
          const phase = await runProposeTakesDream(engine, home);
          expect(phase.status).toBe('fail');
          expect(phase.details.aborted_failure_streak).toBe(true);
          expect(phase.details.systemic).toMatchObject({ code: 'item_failures_systemic' });
          expect(phase.details.failure_tombstones_written).toBe(0);
        }

        await seedPage(engine, 'notes/one-healthy', fillerText(1_000), 0);
        const run5 = await runProposeTakesDream(engine, home);
        expect(run5.details.llm_calls_succeeded).toBe(1);
        expect(run5.details.systemic).toMatchObject({ code: 'item_failures_systemic' });
        expect(run5.details.failure_tombstones_written).toBe(0);

        for (let run = 0; run < 3; run++) {
          const phase = await runProposeTakesDream(engine, home);
          expect(phase.status).toBe('fail');
          expect(phase.details.aborted_failure_streak).toBe(true);
          expect(phase.details.systemic).toMatchObject({ code: 'item_failures_systemic' });
          expect(phase.details.failure_tombstones_written).toBe(0);
        }
        const heldRows = await engine.executeRaw<{ page_slug: string }>(
          `SELECT page_slug FROM take_proposals WHERE status = 'rejected'`,
        );
        expect(heldRows).toEqual([]);
        expect(stub.calls.length).toBeGreaterThan(0);
      }), 120_000);

    test('a few mixed output_truncated and malformed pages among many healthy pages do not trip breaker and reach hold', () =>
      withBrain(async (engine, home) => {
        const stub = attachStub((slug) => {
          if (slug.startsWith('notes/cut-')) return { text: '[{"claim_text":"cut', stopReason: 'length' };
          if (slug.startsWith('notes/prose-')) return { text: 'No JSON array here, prose only.' };
          return { text: VALID_TAKE_JSON };
        });
        for (let i = 0; i < 12; i++) {
          await seedPage(engine, `notes/healthy-${i}`, fillerText(800), i);
        }
        for (let i = 0; i < 2; i++) {
          await seedPage(engine, `notes/cut-${i}`, fillerText(2_000), 20 + i);
          await seedPage(engine, `notes/prose-${i}`, fillerText(2_000), 30 + i);
        }

        const run1 = await runProposeTakesDream(engine, home);
        expect(run1.details.llm_calls_succeeded).toBe(12);
        expect(run1.details.systemic).toBeUndefined();
        expect(run1.details.aborted_failure_streak).toBeFalsy();
        expect(run1.details.failure_tombstones_written).toBe(0);

        const run2 = await runProposeTakesDream(engine, home);
        expect(run2.details.cache_hits).toBe(12);
        expect(run2.details.systemic).toBeUndefined();
        expect(run2.details.aborted_failure_streak).toBeFalsy();

        const run3 = await runProposeTakesDream(engine, home);
        expect(run3.details.systemic).toBeUndefined();
        expect(run3.details.aborted_failure_streak).toBeFalsy();
        expect(run3.details.failure_tombstones_written).toBe(4);

        const callsBeforeRun4 = stub.calls.length;
        const run4 = await runProposeTakesDream(engine, home);
        expect(run4.status).toBe('ok');
        expect(stub.calls.length - callsBeforeRun4).toBe(0);
      }), 120_000);
  });
}
