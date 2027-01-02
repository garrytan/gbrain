/**
 * #12514: an embedding provider that accepts requests and never answers made every file of an import or sync wait out
 * the whole retry ladder (about 6.5 minutes). The run now stops calling it after two requests in a row ran out their
 * deadline, and queues the chunks for `gbrain embed --stale` at once.
 * #12513: a spent account answers 429 like a rate limit; it is no longer retried. A real rate limit still is, including
 * Google's per-minute limit, which is worded as an exceeded quota.
 *
 * Serial: the embed transport seam and the gateway configuration are process-wide.
 */
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run as embedCommand } from '../src/cli/commands/embed.ts';
import { run as importCommand } from '../src/cli/commands/import.ts';
import type { CliDispatchContext } from '../src/cli/command-table.ts';
import { _resetEmbedQuarantineForTest, runEmbedCore } from '../src/commands/embed.ts';
import { performSync, runSync } from '../src/commands/sync.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { EmbedRunBreaker, withEmbedRunBreaker } from '../src/core/embed-run-breaker.ts';
import { _setRateLimitFloorsForTests, embedBatchWithBackoff } from '../src/core/embed-retry.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { makeEmbedBackfillHandler } from '../src/core/minions/handlers/embed-backfill.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const timeout = () => new DOMException('The operation timed out.', 'TimeoutError');
const refused429 = (message: string, error: Record<string, unknown>) => Object.assign(new Error(message), {
  name: 'AI_APICallError', statusCode: 429, responseHeaders: { 'retry-after': '0' }, responseBody: JSON.stringify({ error: { message, ...error } }),
});
const OUT_OF_QUOTA = 'You exceeded your current quota, please check your plan and billing details.';
const outOfQuota = () => refused429(OUT_OF_QUOTA, { type: 'insufficient_quota', code: 'insufficient_quota' });
const googleQuota = (quotaId: string) => refused429(
  `${OUT_OF_QUOTA}\n* Quota exceeded for metric: generativelanguage.googleapis.com/embed_content_free_tier_requests, limit: 100\nPlease retry in 0.01s.`,
  { code: 429, status: 'RESOURCE_EXHAUSTED', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId }] }] });

let calls = 0;
let answer: (call: number) => unknown;
const vectors = (values: string[]) => ({ embeddings: values.map((_, i) => Array.from({ length: 1536 }, (_, d) => (d === i ? 1 : 0.01))), usage: { tokens: 1 } });

beforeAll(() => {
  configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'test-openai-key' } });
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    const error = answer(++calls);
    if (error) throw error;
    return vectors(values);
  }) as never);
});
afterEach(() => { setSystemTime(); calls = 0; _setRateLimitFloorsForTests(null); });
afterAll(() => { __setEmbedTransportForTests(null); resetGateway(); });

describe('a 429 no wait can fix', () => {
  const attempts = async (error: () => unknown) => {
    _setRateLimitFloorsForTests([1]);
    answer = error;
    await expect(embedBatchWithBackoff(['a chunk'])).rejects.toThrow();
    return calls;
  };
  test('an account out of quota is asked once', async () => { expect(await attempts(outOfQuota)).toBe(1); }, 15_000);
  test('a spent daily quota is asked once', async () => { expect(await attempts(() => googleQuota('EmbedContentRequestsPerDayPerProjectPerModel-FreeTier'))).toBe(1); }, 15_000);
  test('a per-minute limit worded as a quota keeps the rate-limit retries', async () => {
    expect(await attempts(() => googleQuota('EmbedContentRequestsPerMinutePerProjectPerModel-FreeTier'))).toBe(6);
  }, 15_000);
  test('a plain rate limit keeps its retries', async () => { expect(await attempts(() => refused429('Rate limit reached', { type: 'tokens' }))).toBe(6); }, 15_000);
});

describe('EmbedRunBreaker', () => {
  test('one expired request is a blip; an answer, error status included, resets the count', () => {
    const breaker = new EmbedRunBreaker();
    expect(breaker.settled(timeout())).toBe(false);
    expect(breaker.settled(outOfQuota())).toBe(false);
    expect(breaker.settled(timeout())).toBe(false);
    breaker.settled();
    expect(breaker.settled(timeout())).toBe(false);
    expect(() => breaker.admit()).not.toThrow();
    expect(breaker.settled(timeout())).toBe(true);
    expect(() => breaker.admit()).toThrow('did not answer the last 2 requests');
  });

  test('once open it lets one request through per interval, and an answer closes it', () => {
    const start = Date.now();
    const at = (ms: number) => { setSystemTime(new Date(start + ms)); };
    at(0);
    const breaker = new EmbedRunBreaker();
    breaker.settled(timeout());
    breaker.settled(new Error('wrapped', { cause: timeout() }));
    expect(() => breaker.admit()).toThrow();
    at(5 * 60_000 - 1);
    expect(() => breaker.admit()).toThrow();
    at(5 * 60_000);
    expect(() => breaker.admit()).not.toThrow();
    expect(() => breaker.admit()).toThrow();
    breaker.settled();
    expect(() => breaker.admit()).not.toThrow();
    expect(() => breaker.admit()).not.toThrow();
  });

  test('an answer inside a batch of several requests resets the count', async () => {
    const severalRequests = Array.from({ length: 200 }, () => 'word '.repeat(1600));
    answer = call => call === 2 || call === 4 ? timeout() : undefined;
    expect(await withEmbedRunBreaker(() => embedBatchWithBackoff(severalRequests))).toHaveLength(200);
    expect(calls).toBeGreaterThan(4);
  }, 60_000);

  test('an answer to one half of a batch the provider made us split resets the count', async () => {
    const tooLong = Object.assign(new Error("Invalid 'input': maximum request size is 300000 tokens per request."), { name: 'AI_APICallError', statusCode: 400 });
    answer = call => call === 1 || call === 4 ? timeout() : call === 2 ? tooLong : undefined;
    expect(await withEmbedRunBreaker(() => embedBatchWithBackoff(Array.from({ length: 8 }, (_, i) => `chunk ${i}`)))).toHaveLength(8);
    expect(calls).toBeGreaterThan(4);
  }, 60_000);

  test('outside an import or sync a timeout keeps every retry', async () => {
    answer = call => call <= 3 ? timeout() : undefined;
    expect(await embedBatchWithBackoff(['a chunk'])).toHaveLength(1);
    expect(calls).toBe(4);
  }, 30_000);
});

for (const backend of testBackends()) {
  describe(`runs against a provider that never answers [${backend}]`, () => {
    let home: string, notes: string, brain: { engine: BrainEngine; close(): Promise<void> };
    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), 'gbrain-embed-breaker-'));
      brain = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined);
    }, 120_000);
    afterAll(async () => { await brain?.close(); rmSync(home, { recursive: true, force: true }); });

    const isolated = <T>(fn: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, fn);
    const write = (prefix: string) => {
      notes = mkdtempSync(join(home, 'notes-'));
      for (let i = 0; i < 3; i++) writeFileSync(join(notes, `${prefix}-${i}.md`), `---\ntype: note\ntitle: ${prefix} ${i}\n---\n\nA synthetic ${prefix} note, number ${i}.\n`);
    };
    const commit = () => {
      for (const args of [['init', '-q'], ['add', '-A'], ['commit', '-qm', 'notes']]) {
        execFileSync('git', ['-C', notes, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
      }
    };
    const chunks = async (prefix: string) => (await brain.engine.executeRaw<{ pages: number; queued: number; total: number }>(
      `SELECT count(DISTINCT p.id)::int AS pages, count(*)::int AS total, count(*) FILTER (WHERE c.embedding IS NULL)::int AS queued
         FROM pages p JOIN content_chunks c ON c.page_id = p.id WHERE p.slug LIKE $1`, [`${prefix}-%`]))[0]!;

    test('import saves every file after two requests and leaves the chunks for embed --stale', () => isolated(async () => {
      write('silent');
      answer = timeout;
      await importCommand(brain.engine, [notes]);
      expect(calls).toBe(2);
      expect(await chunks('silent')).toEqual({ pages: 3, total: 3, queued: 3 });
    }), 120_000);

    test('one lost request costs the import nothing: the retry embeds every file', () => isolated(async () => {
      write('blip');
      answer = call => call === 1 ? timeout() : undefined;
      await importCommand(brain.engine, [notes]);
      expect(calls).toBe(4);
      expect(await chunks('blip')).toEqual({ pages: 3, total: 3, queued: 0 });
    }), 120_000);

    test('import on a spent account asks once per file and saves every file', () => isolated(async () => {
      _setRateLimitFloorsForTests([1]);
      write('spent');
      answer = outOfQuota;
      await importCommand(brain.engine, [notes]);
      expect(calls).toBe(3);
      expect(await chunks('spent')).toEqual({ pages: 3, total: 3, queued: 3 });
    }), 120_000);

    test('embed --stale stops at a spent account, and embeds every page once it is paid', () => isolated(async () => {
      _setRateLimitFloorsForTests([1]);
      _resetEmbedQuarantineForTest();
      write('unpaid');
      await importCommand(brain.engine, [notes, '--no-embed']);
      const stale = () => withEnv({ GBRAIN_EMBED_CONCURRENCY: '1' }, () => runEmbedCore(brain.engine, { stale: true, quiet: true }));
      answer = outOfQuota;
      for (let pass = 1; pass <= 4; pass++) {
        expect((await stale()).failures).toBeGreaterThan(0);
        expect(calls).toBe(pass);
      }
      answer = () => undefined;
      expect((await stale()).failures).toBe(0);
      expect(await chunks('unpaid')).toEqual({ pages: 3, total: 3, queued: 0 });
    }), 120_000);

    test('gbrain embed --stale stops after two requests and embeds every page once the provider answers (#14823)', () => isolated(async () => {
      _resetEmbedQuarantineForTest();
      write('waiting');
      await importCommand(brain.engine, [notes, '--no-embed']);
      const dispatch = { SELECTED_CONFIG_BY_ENGINE: new Map() } as unknown as CliDispatchContext;
      const stale = async () => {
        _resetCliExitVerdictForTests();
        await withEnv({ GBRAIN_EMBED_CONCURRENCY: '1' }, () => embedCommand(brain.engine, ['--stale', '--yes'], dispatch));
        return currentExitCode();
      };
      try {
        answer = timeout;
        expect(await stale()).toBe(1);
        expect(calls).toBe(2);
        expect((await chunks('waiting')).queued).toBe(3);
        answer = () => undefined;
        expect(await stale()).toBe(0);
        expect((await chunks('waiting')).queued).toBe(0);
      } finally { _resetCliExitVerdictForTests(); process.exitCode = 0; }
    }), 240_000);

    test('the queued embed-backfill job stops after two requests, fails, and embeds every page once the provider answers (#14823)', () => isolated(async () => {
      _resetEmbedQuarantineForTest();
      write('queued');
      await importCommand(brain.engine, [notes, '--no-embed']);
      const drain = () => {
        const ctx = { id: 1, name: 'embed-backfill', data: { sourceId: 'default' }, attempts_made: 0, signal: new AbortController().signal, deadlineAtMs: null,
          shutdownSignal: new AbortController().signal, updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {}, isActive: async () => true, readInbox: async () => [] } as unknown as MinionJobContext;
        return withEnv({ GBRAIN_EMBED_CONCURRENCY: '1' }, () => makeEmbedBackfillHandler(brain.engine)(ctx));
      };
      answer = timeout;
      await expect(drain()).rejects.toThrow('incomplete');
      expect(calls).toBe(2);
      expect((await chunks('queued')).queued).toBe(3);
      answer = () => undefined;
      expect((await drain()).status).toBe('success');
      expect((await chunks('queued')).queued).toBe(0);
    }), 240_000);

    test('sync shares one breaker across its files', () => isolated(async () => {
      write('synced');
      commit();
      answer = timeout;
      await performSync(brain.engine, { repoPath: notes, sourceId: 'default', noPull: true, noExtract: true, concurrency: 1 });
      expect(calls).toBe(2);
      expect(await chunks('synced')).toEqual({ pages: 3, total: 3, queued: 3 });
    }), 120_000);

    test('sync --all shares one breaker across its sources', () => isolated(async () => {
      for (const id of ['first', 'second']) {
        write(id); commit();
        await brain.engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', [id, notes]);
      }
      answer = timeout;
      await runSync(brain.engine, ['--all', '--serial', '--no-pull', '--no-extract']);
      expect(calls).toBe(2);
      expect(await chunks('first')).toEqual({ pages: 3, total: 3, queued: 3 });
      expect(await chunks('second')).toEqual({ pages: 3, total: 3, queued: 3 });
    }), 120_000);
  });
}
