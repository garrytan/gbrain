/**
 * #13157: a propose_takes reply that was cut off or can't be read was paid for,
 * so its page is held at once and not paid for again until the page or the
 * model changes, also when it fails alone, when every page fails, or when the
 * run is stopped later. The 5-page failure-streak halt stays.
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
import { listFailedProposals, retryFailedProposals } from '../src/core/cycle/propose-takes-failures.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const MODEL = 'anthropic:claude-sonnet-5-5';
const OTHER_MODEL = 'anthropic:claude-opus-5-6';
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
  describe(`#13157 propose_takes holds a page whose paid reply can't be used (${backend})`, () => {
    async function withBrain(fn: (engine: BrainEngine, home: string) => Promise<void>): Promise<void> {
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      const home = makeHome();
      try {
        await fn(engine, home);
      } finally {
        await close();
      }
    }

    test('a page truncated at both caps is held and stops re-billing', () =>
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
        expect(stub.countFor('notes/always-cut')).toBe(2); // the call and its one retry at the larger cap

        const heldRows = await engine.executeRaw<{ claim_text: string }>(
          `SELECT claim_text FROM take_proposals WHERE source_id = 'default' AND page_slug = 'notes/always-cut'`,
        );
        expect(heldRows.map((r) => r.claim_text)).toEqual(['(extraction failed: output_truncated)']);

        // Releasing with --retry-failed lets a subsequent run re-extract it.
        const released = await retryFailedProposals(engine, 'default', 'notes/always-cut');
        expect(released.released).toEqual(['notes/always-cut']);
        await runProposeTakesDream(engine, home);
        await runProposeTakesDream(engine, home);
        expect(stub.countFor('notes/always-cut')).toBe(4);
      }), 120_000);

    test('a page with an unparseable prose-only reply is held and stops re-billing', () =>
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
        expect(stub.countFor('notes/prose-only')).toBe(1);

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

    for (const [name, reply, code, calls] of [
      ['cut off', { text: '[{"claim_text":"cut', stopReason: 'length' }, 'output_truncated', 2],
      ['prose only', { text: 'No JSON array here, prose only.' }, 'malformed', 1],
    ] as Array<[string, StubReply, string, number]>) {
      test(`a page that fails alone (${name}) is paid for once, and again only after its text or the model changes`, () =>
        withBrain(async (engine, home) => {
          const slug = 'notes/alone';
          const stub = attachStub(() => reply);
          const held = () => engine.executeRaw<{ claim_text: string; model_id: string }>(
            `SELECT claim_text, model_id FROM take_proposals WHERE page_slug = $1`, [slug]);
          await seedPage(engine, slug, fillerText(2_000));

          const first = await runProposeTakesDream(engine, home);
          expect(first.status).toBe('warn');
          expect(first.details.failure_tombstones_written).toBe(1);
          for (let run = 0; run < 4; run++) {
            const phase = await runProposeTakesDream(engine, home);
            expect({ status: phase.status, cached: phase.details.cache_hits }).toEqual({ status: 'ok', cached: 1 });
          }
          expect(stub.countFor(slug)).toBe(calls);

          await seedPage(engine, slug, `${fillerText(2_000)}\nA new paragraph.`);
          for (let run = 0; run < 3; run++) await runProposeTakesDream(engine, home);
          expect(stub.countFor(slug)).toBe(calls * 2);
          expect(await held()).toEqual([{ claim_text: `(extraction failed: ${code})`, model_id: MODEL }]);

          configureGateway({ chat_model: OTHER_MODEL, env: { ANTHROPIC_API_KEY: 'sk-ant-test' } });
          for (let run = 0; run < 3; run++) await runProposeTakesDream(engine, home);
          expect(stub.countFor(slug)).toBe(calls * 3);
          expect(await held()).toEqual([{ claim_text: `(extraction failed: ${code})`, model_id: OTHER_MODEL }]);
        }), 120_000);
    }

    test('a new model that reads a held page saves its takes and clears the hold', () =>
      withBrain(async (engine, home) => {
        const stub = attachStub(() => ({ text: 'Prose only.' }));
        await seedPage(engine, 'notes/held', fillerText(2_000));
        await runProposeTakesDream(engine, home);
        expect(stub.calls.length).toBe(1);

        configureGateway({ chat_model: OTHER_MODEL, env: { ANTHROPIC_API_KEY: 'sk-ant-test' } });
        const healed = attachStub(() => ({ text: VALID_TAKE_JSON, model: OTHER_MODEL }));
        for (let run = 0; run < 3; run++) await runProposeTakesDream(engine, home);
        expect(healed.calls.length).toBe(1);
        const rows = await engine.executeRaw<{ status: string; model_id: string }>('SELECT status, model_id FROM take_proposals');
        expect(rows).toEqual([{ status: 'pending', model_id: OTHER_MODEL }]);
        expect(await listFailedProposals(engine, 'default')).toEqual([]);
      }), 120_000);

    test('a page held in a run that is stopped later is not paid for again', () =>
      withBrain(async (engine, home) => {
        const stub = attachStub((slug) => {
          if (slug === 'notes/cut') return { text: '[{"claim_text":"cut', stopReason: 'length' };
          throw Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
        });
        await seedPage(engine, 'notes/cut', fillerText(2_000), 0);
        await seedPage(engine, 'notes/next', fillerText(2_000), 1);
        for (let run = 0; run < 3; run++) await runProposeTakesDream(engine, home);
        expect(stub.countFor('notes/cut')).toBe(2);
      }), 120_000);

    test('when every reply is cut or unreadable, each run halts after 5 new pages and no page is paid for twice', () =>
      withBrain(async (engine, home) => {
        const stub = attachStub((slug) => {
          if (slug === 'notes/one-healthy') return { text: VALID_TAKE_JSON };
          return Number(slug.split('-').pop()) % 2 === 0
            ? { text: '[{"claim_text":"cut', stopReason: 'length' }
            : { text: 'Here are the extracted takes in prose without any JSON array.' };
        });
        for (let i = 0; i < 12; i++) await seedPage(engine, `notes/bad-${i}`, fillerText(2_000), i + 1);
        const held: unknown[] = [];
        for (let run = 0; run < 5; run++) {
          const phase = await runProposeTakesDream(engine, home);
          held.push([phase.status, phase.details.aborted_failure_streak === true, phase.details.failure_tombstones_written]);
        }
        expect(held).toEqual([['fail', true, 5], ['fail', true, 5], ['warn', false, 2], ['ok', false, 0], ['ok', false, 0]]);
        expect(stub.calls.length).toBe(18);

        await seedPage(engine, 'notes/one-healthy', fillerText(1_000), 0);
        const healthy = await runProposeTakesDream(engine, home);
        expect(healthy.details.proposals_inserted).toBe(1);
        expect(stub.calls.length).toBe(19);
        expect((await retryFailedProposals(engine, 'default')).released.length).toBe(12);
      }), 120_000);

    test('cut and unreadable pages among healthy ones are held in the same run, without a halt', () =>
      withBrain(async (engine, home) => {
        const stub = attachStub((slug) => {
          if (slug.startsWith('notes/cut-')) return { text: '[{"claim_text":"cut', stopReason: 'length' };
          if (slug.startsWith('notes/prose-')) return { text: 'No JSON array here, prose only.' };
          return { text: VALID_TAKE_JSON };
        });
        for (let i = 0; i < 4; i++) await seedPage(engine, `notes/healthy-${i}`, fillerText(800), i);
        for (let i = 0; i < 3; i++) {
          await seedPage(engine, `notes/cut-${i}`, fillerText(2_000), 20 + i);
          await seedPage(engine, `notes/prose-${i}`, fillerText(2_000), 30 + i);
        }
        const run1 = await runProposeTakesDream(engine, home);
        expect(run1.details).toMatchObject({ llm_calls_succeeded: 4, failure_tombstones_written: 6 });
        expect(run1.details.systemic).toBeUndefined();
        expect(run1.details.aborted_failure_streak).toBeFalsy();
        const before = stub.calls.length;
        expect((await runProposeTakesDream(engine, home)).status).toBe('ok');
        expect(stub.calls.length).toBe(before);
      }), 120_000);
  });
}
