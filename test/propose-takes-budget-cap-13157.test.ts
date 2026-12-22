/**
 * #13157: cycle.propose_takes.budget_usd must price actual prompt/output tokens
 * and truncation retries, skip single pages pricier than the entire cap without
 * starving later pages, and hold persistently truncated or unparseable pages
 * via A-25 instead of re-billing them on every default-ON gbrain dream run.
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
import { canonicalLookup } from '../src/core/model-pricing.ts';
import { runCycle } from '../src/core/cycle.ts';
import { loadFailureLedger, retryFailedProposals } from '../src/core/cycle/propose-takes-failures.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const MODEL = 'anthropic:claude-sonnet-5-5';
const RATES = canonicalLookup(MODEL)!;
const VALID_TAKE_JSON = JSON.stringify([
  { claim_text: 'Acme Example closes its enterprise pilot before Q3', kind: 'bet', holder: 'brain', weight: 0.75 },
]);

interface BilledCall {
  slug: string;
  inputTokens: number;
  outputTokens: number;
  maxTokens: number;
  usd: number;
}

type StubReply = {
  text: string;
  model?: string;
  stopReason?: ChatResult['stopReason'];
  inputTokens?: number;
  outputTokens?: number;
  unknownUsage?: boolean;
  omitInput?: boolean;
  omitOutput?: boolean;
  /** Emit 0 for input/output without setting unknown_usage (mimics AI SDK nullish coercion). */
  zeroInputNoFlag?: boolean;
  zeroOutputNoFlag?: boolean;
};

const homes: string[] = [];

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-propose-budget-13157-'));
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

function attachMeteredStub(
  handler: (slug: string, opts: ChatOpts, callIndex: number) => StubReply,
): { calls: BilledCall[]; totalUsd: (slug?: string) => number; countFor: (slug?: string) => number } {
  const calls: BilledCall[] = [];
  __setChatTransportForTests(async (opts) => {
    const prompt = opts.messages.map((m) => String(m.content)).join('');
    const slug = /slug-marker: (\S+)/.exec(prompt)?.[1] ?? 'unknown';
    const reply = handler(slug, opts, calls.length);
    const inputTokens = reply.inputTokens ?? Math.ceil(prompt.length / 4);
    const outputTokens =
      reply.stopReason === 'length'
        ? (opts.maxTokens ?? 2048)
        : (reply.outputTokens ?? Math.max(1, Math.ceil(reply.text.length / 4)));
    const servedModel = reply.model ?? MODEL;
    const rates = canonicalLookup(servedModel) ?? RATES;
    const usd = (inputTokens * rates.input + outputTokens * rates.output) / 1_000_000;
    calls.push({ slug, inputTokens, outputTokens, maxTokens: opts.maxTokens ?? 0, usd });
    return {
      text: reply.text,
      blocks: [{ type: 'text', text: reply.text }],
      stopReason: reply.stopReason ?? 'end',
      model: servedModel,
      providerId: 'anthropic',
      usage: {
        input_tokens: reply.omitInput || reply.zeroInputNoFlag ? 0 : inputTokens,
        output_tokens: reply.omitOutput || reply.zeroOutputNoFlag ? 0 : outputTokens,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        ...(reply.unknownUsage || reply.omitInput || reply.omitOutput ? { unknown_usage: true } : {}),
      },
    } as ChatResult;
  });
  return {
    calls,
    totalUsd: (slug?: string) => {
      const subset = slug === undefined ? calls : calls.filter((c) => c.slug === slug);
      return Number(subset.reduce((sum, c) => sum + c.usd, 0).toFixed(6));
    },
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
  describe(`#13157 propose_takes budget cap and retry quarantine (${backend})`, () => {
    async function withBrain(fn: (engine: BrainEngine, home: string) => Promise<void>): Promise<void> {
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      const home = makeHome();
      try {
        await fn(engine, home);
      } finally {
        await close();
      }
    }

    test('large prompts honor cycle.propose_takes.budget_usd instead of undercharging at 1500/500 tokens', () =>
      withBrain(async (engine, home) => {
        const stub = attachMeteredStub(() => ({ text: '[]' }));
        await engine.setConfig('cycle.propose_takes.budget_usd', '0.50');
        for (let i = 0; i < 40; i++) {
          await seedPage(engine, `notes/large-${String(i).padStart(2, '0')}`, fillerText(200_000), i);
        }

        const phase = await runProposeTakesDream(engine, home);
        expect(stub.countFor()).toBeGreaterThan(0);
        expect(stub.countFor()).toBeLessThan(10);
        expect(stub.totalUsd()).toBeLessThanOrEqual(0.5);
        expect(phase.details.budget_exhausted).toBe(true);
      }), 120_000);

    test('truncation retries at retry_max_tokens are metered against cycle.propose_takes.budget_usd', () =>
      withBrain(async (engine, home) => {
        const stub = attachMeteredStub((_slug, opts) =>
          (opts.maxTokens ?? 2048) <= 2048
            ? { text: '[{"claim_text":"Acme', stopReason: 'length' }
            : { text: '[]', outputTokens: 4000 },
        );
        await engine.setConfig('cycle.propose_takes.budget_usd', '0.50');
        for (let i = 0; i < 60; i++) {
          await seedPage(engine, `notes/retry-${String(i).padStart(2, '0')}`, fillerText(6_000), i);
        }

        const phase = await runProposeTakesDream(engine, home);
        expect(stub.countFor()).toBeGreaterThan(0);
        expect(stub.totalUsd()).toBeLessThanOrEqual(0.5);
        expect(phase.details.budget_exhausted).toBe(true);
      }), 120_000);

    test('actual provider token overage above heuristic estimate reconciles upward so cumulative spend stays bounded', () =>
      withBrain(async (engine, home) => {
        // Provider tokenizes this page 4x denser than char/4 (e.g. symbols/punctuation/JSON).
        const stub = attachMeteredStub(() => ({ text: '[]', inputTokens: 60_000, outputTokens: 10 }));
        await engine.setConfig('cycle.propose_takes.budget_usd', '0.50');
        for (let i = 0; i < 12; i++) {
          await seedPage(engine, `notes/dense-tok-${String(i).padStart(2, '0')}`, fillerText(60_000), i);
        }

        const phase = await runProposeTakesDream(engine, home);
        expect(stub.countFor()).toBeGreaterThan(0);
        expect(stub.countFor()).toBeLessThanOrEqual(4);
        expect(stub.totalUsd()).toBeLessThanOrEqual(0.5);
        expect(phase.details.budget_exhausted).toBe(true);
      }), 120_000);

    test('a single page pricier than the entire cap is skipped with a warning and does not starve smaller pages', () =>
      withBrain(async (engine, home) => {
        const stub = attachMeteredStub(() => ({ text: '[]' }));
        await engine.setConfig('cycle.propose_takes.budget_usd', '0.05');
        await seedPage(engine, 'notes/huge', fillerText(200_000), 0); // newest -> listed first
        for (let i = 0; i < 3; i++) {
          await seedPage(engine, `notes/small-${i}`, fillerText(400), i + 1);
        }

        const phase = await runProposeTakesDream(engine, home);
        expect(stub.countFor('notes/huge')).toBe(0);
        expect(stub.countFor()).toBeGreaterThanOrEqual(2);
        expect(stub.totalUsd()).toBeLessThanOrEqual(0.05);
        expect(phase.details.budget_exhausted).toBe(true);
        expect((phase.details.warnings as string[]).some((w) => w.includes('notes/huge'))).toBe(true);
      }), 120_000);

    test('a page truncated at both caps is held after 3 counted runs and stops re-billing', () =>
      withBrain(async (engine, home) => {
        const stub = attachMeteredStub((slug) =>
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
        const stub = attachMeteredStub((slug) =>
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

    test('a truncated page whose retry can never fit budget_usd is held after 3 counted runs', () =>
      withBrain(async (engine, home) => {
        const stub = attachMeteredStub((slug) =>
          slug === 'notes/retry-over-cap'
            ? { text: '[{"claim_text":"Acme Ex', stopReason: 'length' }
            : { text: VALID_TAKE_JSON },
        );
        await engine.setConfig('cycle.propose_takes.budget_usd', '0.055');
        await seedPage(engine, 'notes/healthy', fillerText(400), 1);
        await seedPage(engine, 'notes/retry-over-cap', fillerText(6_000), 0);

        for (let run = 0; run < 8; run++) {
          await runProposeTakesDream(engine, home);
        }
        expect(stub.countFor('notes/healthy')).toBe(1);
        expect(stub.countFor('notes/retry-over-cap')).toBe(3); // base call only x 3 runs, retry refused, then held
        expect(stub.totalUsd('notes/retry-over-cap')).toBeLessThanOrEqual(0.08);
      }), 120_000);

    test('a retry deferred only by remaining mid-run budget stops cleanly without polluting failure ledger or resetting prior hold attempts', () =>
      withBrain(async (engine, home) => {
        let mode: 'seed_prior' | 'defer_midrun' | 'recover' = 'seed_prior';
        const stub = attachMeteredStub((slug, opts) => {
          if (slug === 'notes/first-big') {
            return { text: VALID_TAKE_JSON, inputTokens: 30_000, outputTokens: 20 };
          }
          if (slug === 'notes/always-ok' || slug === 'notes/tiny-trailing') {
            return { text: VALID_TAKE_JSON };
          }
          if (mode !== 'recover') return { text: '[{"claim_text":"Acme', stopReason: 'length' };
          return (opts.maxTokens ?? 2048) <= 2048
            ? { text: '[{"claim_text":"Acme', stopReason: 'length' }
            : { text: VALID_TAKE_JSON };
        });

        // Run 1: record 1 counted output_truncated attempt on notes/prior-cut alongside a healthy page.
        await seedPage(engine, 'notes/always-ok', fillerText(1_000), 3);
        await seedPage(engine, 'notes/prior-cut', fillerText(6_000), 2);
        const seedRun = await runProposeTakesDream(engine, home);
        expect(seedRun.details.llm_calls_succeeded).toBe(1);
        expect((await loadFailureLedger(engine, 'default')).pages['notes/prior-cut']?.attempts).toBe(1);

        // Run 2 ($0.10 cap): first-big (~$0.065) succeeds; second-retryable base (~$0.024) fits remaining ~$0.035,
        // truncates, and retry is deferred -> must break immediately without recording second-retryable in the
        // failure ledger, without billing tiny-trailing behind it, and without resetting prior-cut's attempts.
        mode = 'defer_midrun';
        await engine.setConfig('cycle.propose_takes.budget_usd', '0.10');
        await seedPage(engine, 'notes/first-big', fillerText(30_000), 0); // newest -> runs first (~$0.060 actual, worst-case <= $0.10)
        await seedPage(engine, 'notes/second-retryable', fillerText(6_000), 1);
        await seedPage(engine, 'notes/tiny-trailing', fillerText(400), 4);

        const run2 = await runProposeTakesDream(engine, home);
        expect(run2.details.budget_exhausted).toBe(true);
        expect(run2.details.llm_calls_failed).toBe(0);
        expect(run2.details.failed_pages).toEqual([]);
        expect(stub.countFor('notes/tiny-trailing')).toBe(0);
        const ledgerAfterDefer = await loadFailureLedger(engine, 'default');
        expect(ledgerAfterDefer.pages['notes/second-retryable']).toBeUndefined();
        expect(ledgerAfterDefer.pages['notes/prior-cut']?.attempts).toBe(1);

        // Run 3: first-big is cached, second-retryable was never demoted, and both second-retryable + tiny-trailing succeed.
        mode = 'recover';
        await engine.setConfig('cycle.propose_takes.budget_usd', '0.15');
        const run3 = await runProposeTakesDream(engine, home);
        expect(run3.details.proposals_inserted).toBeGreaterThanOrEqual(2);
        expect(stub.countFor('notes/tiny-trailing')).toBe(1);
      }), 120_000);

    test('fallback to a pricier served model on base call prices the truncation retry at the pricier model', () =>
      withBrain(async (engine, home) => {
        // Primary model is Haiku ($1/$5 per 1M), but gateway serves Sonnet ($3/$15 per 1M).
        // Under a $0.05 cap, Haiku retry at 4096 tokens would estimate ~$0.022 (allowed), while
        // Sonnet retry estimates ~$0.068 (exceeds cap) -> must block retry instead of overshooting.
        configureGateway({ chat_model: 'anthropic:claude-haiku-4-5', env: { ANTHROPIC_API_KEY: 'sk-ant-test' } });
        const stub = attachMeteredStub(() => ({
          text: '[{"claim_text":"cut',
          stopReason: 'length',
          model: 'anthropic:claude-sonnet-5-5',
        }));
        await engine.setConfig('cycle.propose_takes.budget_usd', '0.05');
        await seedPage(engine, 'notes/fallback-cut', fillerText(4_000), 0);

        const phase = await runProposeTakesDream(engine, home);
        expect(phase.details.budget_exhausted).toBe(true);
        expect(stub.countFor('notes/fallback-cut')).toBe(1); // base call only; pricier retry blocked
      }), 120_000);

    test('post-response truncation/parse failure on a slug containing "unauthorized" does not trip global auth halt', () =>
      withBrain(async (engine, home) => {
        const stub = attachMeteredStub((slug) =>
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

    test('controls: normal unchanged/edited pages, zero budget, and systemic truncation breaker', () =>
      withBrain(async (engine, home) => {
        const stub = attachMeteredStub(() => ({ text: VALID_TAKE_JSON }));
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

        // Zero budget spends nothing.
        await engine.setConfig('cycle.propose_takes.budget_usd', '0');
        await seedPage(engine, 'notes/blocked-by-zero', fillerText(1_000), 0);
        const rZero = await runProposeTakesDream(engine, home);
        expect(stub.countFor('notes/blocked-by-zero')).toBe(0);
        expect(rZero.details.budget_exhausted).toBe(true);
      }), 120_000);

    test('dead extractor lane keeps halting after all pages are recorded and never mass-holds after a single success', () =>
      withBrain(async (engine, home) => {
        const stub = attachMeteredStub((slug) =>
          slug === 'notes/one-healthy'
            ? { text: VALID_TAKE_JSON }
            : { text: '[{"claim_text":"cut', stopReason: 'length' },
        );
        for (let i = 0; i < 12; i++) {
          await seedPage(engine, `notes/all-cut-${i}`, fillerText(2_000), i + 1);
        }
        // 6 runs exceed ceil(12 / 5) = 3 so every failing page is already in the failure ledger
        // by run 4. Every run MUST still halt at 5 pages (10 calls) with status=fail and 0 tombstones.
        for (let run = 0; run < 6; run++) {
          const callsBefore = stub.calls.length;
          const phase = await runProposeTakesDream(engine, home);
          expect(phase.status).toBe('fail');
          expect(phase.details.aborted_failure_streak).toBe(true);
          expect(phase.details.systemic).toMatchObject({ code: 'item_failures_systemic' });
          expect(phase.details.failure_tombstones_written).toBe(0);
          expect(stub.calls.length - callsBefore).toBe(10);
        }

        // Seed 1 healthy page on run 7: that single success MUST NOT let subsequent failing runs
        // tombstone the 12 broken pages into held status.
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
        const stub = attachMeteredStub((slug) =>
          slug.startsWith('notes/dense-')
            ? { text: '[{"claim_text":"cut', stopReason: 'length' }
            : { text: VALID_TAKE_JSON },
        );
        // 15 healthy pages + 5 dense truncating pages: Run 1 is healthy (25% failure rate -> counted,
        // attempts=1 for all 5 dense pages). Runs 2-3 have 0 fresh healthy pages (all 15 are cache hits):
        // because prior.attempts > 0, the 5 dense pages advance 1 -> 2 -> 3 and are held without tripping
        // aborted_failure_streak or item_failures_systemic. Run 4+ makes zero LLM calls.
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
        const stub = attachMeteredStub((slug) => {
          if (slug === 'notes/one-healthy') return { text: VALID_TAKE_JSON };
          const idx = Number(slug.split('-').pop());
          return idx % 2 === 0
            ? { text: '[{"claim_text":"cut', stopReason: 'length' }
            : { text: 'Here are the extracted takes in prose without any JSON array.' };
        });
        for (let i = 0; i < 12; i++) {
          await seedPage(engine, `notes/mixed-bad-${i}`, fillerText(2_000), i + 1);
        }
        // Runs 1-4 record all 12 broken pages with alternating output_truncated / malformed codes.
        for (let run = 0; run < 4; run++) {
          const phase = await runProposeTakesDream(engine, home);
          expect(phase.status).toBe('fail');
          expect(phase.details.aborted_failure_streak).toBe(true);
          expect(phase.details.systemic).toMatchObject({ code: 'item_failures_systemic' });
          expect(phase.details.failure_tombstones_written).toBe(0);
        }

        // Run 5: one healthy page succeeds alongside 6 output_truncated + 6 malformed (12/13 failed).
        // The combined breaker MUST still treat this as systemic so attempts stay at 0.
        await seedPage(engine, 'notes/one-healthy', fillerText(1_000), 0);
        const run5 = await runProposeTakesDream(engine, home);
        expect(run5.details.llm_calls_succeeded).toBe(1);
        expect(run5.details.systemic).toMatchObject({ code: 'item_failures_systemic' });
        expect(run5.details.failure_tombstones_written).toBe(0);

        // Runs 6-8: with the single healthy page cached, every run MUST keep halting with status=fail
        // and write zero failure tombstones.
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
        const stub = attachMeteredStub((slug) => {
          if (slug.startsWith('notes/cut-')) return { text: '[{"claim_text":"cut', stopReason: 'length' };
          if (slug.startsWith('notes/prose-')) return { text: 'No JSON array here, prose only.' };
          return { text: VALID_TAKE_JSON };
        });
        // 12 healthy pages + 2 output_truncated + 2 malformed (4/16 = 25% failure): healthy run counts all 4
        // bad pages without tripping item_failures_systemic, and Runs 2-3 advance them to hold.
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

    test('partial usage on pricier fallback preserves served model and blocks over-cap retry', () =>
      withBrain(async (engine, home) => {
        // Primary is cheap Haiku 4.5 ($1/$5); fallback answers on Sonnet 5.5 ($2/$10) with
        // unknown_usage:true (omitting input_tokens while reporting output_tokens). On a $0.05 cap,
        // the base 2048-token call costs >$0.02 and a 4096-token Sonnet retry (~$0.04+) must be denied.
        resetGateway();
        configureGateway({
          chat_model: 'anthropic:claude-haiku-4-5',
          env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
        });
        await engine.setConfig('cycle.propose_takes.budget_usd', '0.05');
        await seedPage(engine, 'notes/partial-retry', fillerText(4_000), 1);

        const stub = attachMeteredStub(() => ({
          text: '[{"claim_text":"cut off',
          model: 'anthropic:claude-sonnet-5-5',
          stopReason: 'length',
          omitInput: true,
          unknownUsage: true,
        }));

        const phase = await runProposeTakesDream(engine, home);
        expect(phase.details.budget_exhausted).toBe(true);
        expect(stub.countFor('notes/partial-retry')).toBe(1);
        expect(stub.totalUsd()).toBeLessThanOrEqual(0.05);
      }), 120_000);

    test('partial usage on 100x pricier fallback enforces default $5 cap across pages', () =>
      withBrain(async (engine, home) => {
        // Primary is cheap Haiku 5.5 ($0.10/$0.50); every page falls back to Fable 5.1 ($10/$50, 100x)
        // with partial usage (alternating omitted input_tokens and omitted output_tokens).
        // 50 x 20k-char pages cost ~$0.158/page on Fable (~$7.92 total). Without partial-usage
        // reconciliation, the meter only sees ~$0.079 on Haiku and runs all 50 pages; with the fix,
        // it reconciles every page at Fable 5.1 and stops right at the $5.00 cap.
        resetGateway();
        configureGateway({
          chat_model: 'anthropic:claude-haiku-5-5',
          env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
        });
        await engine.setConfig('cycle.propose_takes.budget_usd', '5');
        for (let i = 0; i < 50; i++) {
          await seedPage(engine, `notes/fable-partial-${String(i).padStart(2, '0')}`, fillerText(20_000), i);
        }

        const stub = attachMeteredStub((_slug, _opts, idx) => ({
          text: VALID_TAKE_JSON,
          model: 'anthropic:claude-fable-5-1',
          outputTokens: 2048,
          omitInput: idx % 2 === 0,
          omitOutput: idx % 2 === 1,
          unknownUsage: true,
        }));

        const phase = await runProposeTakesDream(engine, home);
        expect(phase.details.budget_exhausted).toBe(true);
        expect(stub.calls.length).toBeLessThan(50);
        // Bounded to at most one admitted page past the $5 cap (~$5.16), never 100x.
        expect(stub.totalUsd()).toBeLessThanOrEqual(5.25);
      }), 120_000);

    test('zero input or output count without unknown_usage flag is treated as unknown when text is non-empty, while real empty replies stay 0', () =>
      withBrain(async (engine, home) => {
        // 1) Coerced input_tokens:0 without unknown_usage on 200k-char pages (Haiku 5.5 -> Fable 5.1, $5 cap).
        // Without the impossible-zero guard, meter charges only output ($0.1024/page) and spends ~$29.81 (6x cap).
        resetGateway();
        configureGateway({
          chat_model: 'anthropic:claude-haiku-5-5',
          env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
        });
        await engine.setConfig('cycle.propose_takes.budget_usd', '5');
        for (let i = 0; i < 30; i++) {
          await seedPage(engine, `notes/zero-in-${String(i).padStart(2, '0')}`, fillerText(200_000), i);
        }
        const stubIn = attachMeteredStub(() => ({
          text: VALID_TAKE_JSON,
          model: 'anthropic:claude-fable-5-1',
          outputTokens: 2048,
          zeroInputNoFlag: true,
        }));
        const phaseIn = await runProposeTakesDream(engine, home);
        expect(phaseIn.details.budget_exhausted).toBe(true);
        expect(stubIn.calls.length).toBeLessThanOrEqual(10);
        expect(stubIn.totalUsd()).toBeLessThanOrEqual(5.6);

        // 2) Coerced output_tokens:0 without unknown_usage on non-empty replies (2k-char pages, Haiku 5.5 -> Fable 5.1, $5 cap).
        // Without the guard, meter charges only input (~$0.011/page) and runs all 80 pages (~$9.07 real spend).
        const { engine: eng2, close: close2 } = await isolatedSharedSkillsEngine(databaseUrl);
        const home2 = makeHome();
        try {
          await eng2.setConfig('cycle.propose_takes.budget_usd', '5');
          for (let i = 0; i < 80; i++) {
            await seedPage(eng2, `notes/zero-out-${String(i).padStart(2, '0')}`, fillerText(2_000), i);
          }
          const stubOut = attachMeteredStub(() => ({
            text: VALID_TAKE_JSON,
            model: 'anthropic:claude-fable-5-1',
            outputTokens: 2048,
            zeroOutputNoFlag: true,
          }));
          const phaseOut = await runProposeTakesDream(eng2, home2);
          expect(phaseOut.details.budget_exhausted).toBe(true);
          expect(stubOut.calls.length).toBeLessThan(80);
          expect(stubOut.totalUsd()).toBeLessThanOrEqual(5.25);
        } finally {
          await close2();
        }

        // 3) Control: a real empty reply (no text/blocks, stopReason 'end', output_tokens: 0) keeps outputTokens === 0.
        const { defaultExtractor } = await import('../src/core/cycle/propose-takes.ts');
        const seenUsage: Array<{ inputTokens: number; outputTokens: number; unknownInput?: boolean; unknownOutput?: boolean }> = [];
        __setChatTransportForTests(async () => ({
          text: '',
          blocks: [],
          stopReason: 'end',
          model: 'anthropic:claude-fable-5-1',
          providerId: 'anthropic',
          usage: { input_tokens: 1200, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
        } as ChatResult));
        await expect(defaultExtractor({
          pagePath: 'notes/empty-reply',
          pageBody: 'Acme Example short note.',
          existingTakes: [],
          onUsage: (u) => seenUsage.push(u),
        })).rejects.toThrow();
        expect(seenUsage).toHaveLength(1);
        expect(seenUsage[0]!.inputTokens).toBe(1200);
        expect(seenUsage[0]!.outputTokens).toBe(0);
        expect(seenUsage[0]!.unknownInput).toBeUndefined();
        expect(seenUsage[0]!.unknownOutput).toBeUndefined();
      }), 120_000);

    test('dense text last call cannot overshoot cycle.propose_takes.budget_usd (#13157)', () =>
      withBrain(async (engine, home) => {
        // Dense punctuation/symbol text tokenizing at ~1 token/byte (4x denser than char/4).
        // Under a $0.50 cap with 50KB dense pages (~$0.16 each), char/4 reserves ~$0.07 and
        // allows a 4th call at $0.48 remaining that pushes actual spend to ~$0.64 (> $0.50).
        const denseBody = '{[("a":1,"b":2,"c":3)]}!@#%^&*'.repeat(1_600);
        const stub = attachMeteredStub((_slug, opts) => {
          const prompt = opts.messages.map((m) => String(m.content)).join('');
          return { text: '[]', inputTokens: Buffer.byteLength(prompt, 'utf8'), outputTokens: 20 };
        });
        await engine.setConfig('cycle.propose_takes.budget_usd', '0.50');
        for (let i = 0; i < 6; i++) {
          await seedPage(engine, `notes/dense-last-${String(i).padStart(2, '0')}`, denseBody, i);
        }

        const phase = await runProposeTakesDream(engine, home);
        expect(stub.countFor()).toBeGreaterThan(0);
        expect(stub.totalUsd()).toBeLessThanOrEqual(0.5);
        expect(phase.details.budget_exhausted).toBe(true);
      }), 120_000);

    test('refused fallback call usage (reported or missing) is charged against cycle.propose_takes.budget_usd (#13157)', () =>
      withBrain(async (engine, home) => {
        configureGateway({
          chat_model: MODEL,
          chat_fallback_chain: ['anthropic:claude-sonnet-4-5'],
          chat_fallback_on_refusal: true,
          env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
        });
        const stub = attachMeteredStub((_slug, opts, callIndex) => {
          const isPrimary = opts.model === MODEL;
          if (isPrimary) {
            return callIndex === 0
              ? { text: '', stopReason: 'refusal', model: MODEL, inputTokens: 40_000, outputTokens: 500 }
              : { text: '', stopReason: 'refusal', model: MODEL, unknownUsage: true, inputTokens: 40_000, outputTokens: 500 };
          }
          return { text: '[]', model: 'anthropic:claude-sonnet-4-5', inputTokens: 40_000, outputTokens: 20 };
        });
        await engine.setConfig('cycle.propose_takes.budget_usd', '0.65');
        for (let i = 0; i < 6; i++) {
          await seedPage(engine, `notes/refusal-fb-${String(i).padStart(2, '0')}`, fillerText(40_000), i);
        }

        const phase = await runProposeTakesDream(engine, home);
        expect(stub.countFor()).toBeGreaterThanOrEqual(2);
        expect(stub.totalUsd()).toBeLessThanOrEqual(0.65);
        expect(phase.details.budget_exhausted).toBe(true);
      }), 120_000);

    test('refusal fallback reservation multiplies attempts for unpriced and pricing.overrides models (#13157)', () =>
      withBrain(async (engine, home) => {
        // Unpriced fallback model (uses Sonnet fallback rate $3/$15) with chat_fallback_on_refusal=true:
        // two sent calls on a ~22KB page cost ~$0.14 actual, so under a $0.12 cap the pre-call
        // reservation must account for both attempts and refuse before sending either call.
        configureGateway({
          chat_model: MODEL,
          chat_fallback_chain: ['anthropic:claude-sonnet-4-5'],
          chat_fallback_on_refusal: true,
          env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
        });
        const stub = attachMeteredStub((_slug, opts) =>
          opts.model === MODEL
            ? { text: '', stopReason: 'refusal', model: MODEL, inputTokens: 20_000, outputTokens: 2_000 }
            : { text: '[]', model: 'anthropic:claude-sonnet-4-5', inputTokens: 20_000, outputTokens: 2_000 },
        );
        await engine.setConfig('cycle.propose_takes.budget_usd', '0.12');
        await seedPage(engine, 'notes/unpriced-fb-tight', fillerText(18_000), 0);

        const phase = await runProposeTakesDream(engine, home);
        expect(stub.countFor()).toBe(0);
        expect(stub.totalUsd()).toBeLessThanOrEqual(0.12);
        expect(phase.details.budget_exhausted).toBe(true);
      }), 120_000);

    test('truncation retry with a fallback chain reserves conservative byte tokens when fallback tokenizes denser (#13157)', () =>
      withBrain(async (engine, home) => {
        // Primary reports 10,000 input tokens on a 35KB page (~$0.04 base cost) and truncates;
        // fallback serves the retry and tokenizes at 1 token/byte (37,000 tokens -> ~$0.12 retry).
        // Under a $0.14 cap, reserving retry at the primary's 10,000 tokens would admit it and
        // push actual spend to ~$0.16 (> $0.14). Conservative retry sizing blocks it before calling.
        configureGateway({
          chat_model: MODEL,
          chat_fallback_chain: ['anthropic:claude-sonnet-4-6'],
          chat_fallback_on_refusal: false,
          env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
        });
        const stub = attachMeteredStub((_slug, opts) => {
          const prompt = opts.messages.map((m) => String(m.content)).join('');
          if ((opts.maxTokens ?? 2048) <= 2048) {
            return { text: '[{"claim_text":"Acme', stopReason: 'length', model: MODEL, inputTokens: 10_000, outputTokens: 2048 };
          }
          return { text: '[]', model: 'anthropic:claude-sonnet-4-6', inputTokens: Buffer.byteLength(prompt, 'utf8'), outputTokens: 4096 };
        });
        await engine.setConfig('cycle.propose_takes.budget_usd', '0.14');
        await seedPage(engine, 'notes/retry-denser-fb', fillerText(30_000), 0);

        const phase = await runProposeTakesDream(engine, home);
        expect(stub.countFor()).toBe(1); // base ran, over-cap retry refused before calling
        expect(stub.totalUsd()).toBeLessThanOrEqual(0.14);
        expect(phase.details.budget_exhausted).toBe(true);
      }), 120_000);
  });
}
