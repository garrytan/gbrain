/**
 * Reader and judge replies are cached per upstream (eval/runner/memory-qa/qa-cache.ts), so a reply a stub or keyless
 * upstream wrote can never answer a later run on the providers' real hosts as cached. Keyless: the only provider is a
 * stub on loopback, and the paid side is checked by path, never called.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHAT_UPSTREAM_ENV, chatUpstream, qaCacheRoot, runnerQaCacheRoot } from '../../eval/runner/memory-qa/qa-cache.ts';
import { ChatClient, chatCacheKey } from '../../eval/runner/memory-qa/qa-v2.ts';
import { qaCacheRoot as q1QaCacheRoot } from '../../eval/runner/q1/cell.ts';

const tmp = mkdtempSync(join(tmpdir(), 'qa-cache-upstream-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('qa cache split by upstream', () => {
  test('paid only when no chat base URL is overridden; keyless for a keyless upstream; otherwise a folder per upstream, so a run through an unidentified --provider-proxy never reads or writes paid/', () => {
    const root = { GBRAIN_EVALS_QA_CACHE: '/c' };
    expect(runnerQaCacheRoot(root)).toBe('/c/paid');
    expect(runnerQaCacheRoot({ ...root, SHOOTOUT_KEYLESS_UPSTREAM: 'http://127.0.0.1:1' })).toBe('/c/keyless');
    const stub = runnerQaCacheRoot({ ...root, OPENAI_BASE_URL: 'http://127.0.0.1:9/v1' });
    expect(stub).toMatch(/^\/c\/upstream-[0-9a-f]{16}$/);
    expect(runnerQaCacheRoot({ ...root, OPENAI_BASE_URL: 'http://127.0.0.1:9/v1/' })).toBe(stub);
    expect(runnerQaCacheRoot({ ...root, OPENAI_BASE_URL: 'http://127.0.0.1:10/v1' })).not.toBe(stub);
    expect(runnerQaCacheRoot({ ...root, PARTICLE_BASE_URL: 'http://127.0.0.1:9/v1' })).toMatch(/upstream-/);
    expect(CHAT_UPSTREAM_ENV).toEqual(expect.arrayContaining(['ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL', 'PARTICLE_BASE_URL']));
    expect(chatUpstream({ OPENAI_BASE_URL: '' })).toBe('paid');
    const proxied = { ...root, OPENAI_BASE_URL: 'http://127.0.0.1:4001/harness/openai/v1', ANTHROPIC_BASE_URL: 'http://127.0.0.1:4001/harness/anthropic' };
    expect(runnerQaCacheRoot(proxied)).not.toBe('/c/paid');
    expect(runnerQaCacheRoot({ ...proxied, SHOOTOUT_KEYLESS_UPSTREAM: 'http://127.0.0.1:9' })).toBe('/c/keyless');
  });

  test('q1 cells keep their folders: own --out for custody, CS1 or a keyless upstream, else keyless/ or paid/ under the shared root', () => {
    const env = { GBRAIN_EVALS_QA_CACHE: '/c' };
    expect(q1QaCacheRoot({ block: 'BG1' }, '/o', env, false, false)).toBe(qaCacheRoot(env, 'paid'));
    expect(q1QaCacheRoot({ block: 'BG1' }, '/o', env, false, true)).toBe(qaCacheRoot(env, 'keyless'));
    expect(q1QaCacheRoot({ block: 'BG1' }, '/o', env, true, false)).toBe('/o/cache/qa');
  });

  test('a reply a stub upstream wrote is cached under that upstream and never in the paid folder', async () => {
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json({ model: 'gpt-6.2-sol', choices: [{ message: { content: 'stub reply' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) });
    const saved = { url: process.env.OPENAI_BASE_URL, cache: process.env.GBRAIN_EVALS_QA_CACHE, key: process.env.OPENAI_API_KEY };
    try {
      Object.assign(process.env, { OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1`, GBRAIN_EVALS_QA_CACHE: tmp, OPENAI_API_KEY: 'keyless-test' });
      const root = runnerQaCacheRoot();
      const opts = { maxTokens: 64, replicate: 0 };
      const r = await new ChatClient(root, () => 0).chat('openai:gpt-6.2-sol', 'Q?', opts);
      expect(r).toMatchObject({ text: 'stub reply', cached: false });
      const key = `${chatCacheKey('openai:gpt-6.2-sol', 'Q?', opts)}.json`;
      expect(JSON.parse(readFileSync(join(root, key), 'utf8')).text).toBe('stub reply');
      const paid = qaCacheRoot({ GBRAIN_EVALS_QA_CACHE: tmp }, 'paid');
      expect(existsSync(join(paid, key))).toBe(false);
      expect(readdirSync(tmp).filter(f => f.endsWith('.json'))).toEqual([]);
    } finally {
      server.stop(true);
      for (const [k, v] of [['OPENAI_BASE_URL', saved.url], ['GBRAIN_EVALS_QA_CACHE', saved.cache], ['OPENAI_API_KEY', saved.key]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  test('the memory-qa-family runners build their chat cache through runnerQaCacheRoot, never the bare shared root (lifecycle-lite.ts is byte-frozen by its preregistration)', () => {
    for (const f of ['memory-qa/run.ts', 'memory-qa/run-systems.ts', 'judge-repeat.ts', 'feedback-think-replay.ts', 'p8-quote-grounding.ts']) {
      const src = readFileSync(new URL(`../../eval/runner/${f}`, import.meta.url), 'utf8');
      expect(src).toContain('runnerQaCacheRoot(');
      expect(src).not.toContain("join(homedir(), '.cache', 'gbrain-evals', 'qa-cache')");
    }
    const systems = readFileSync(new URL('../../eval/runner/memory-qa/run-systems.ts', import.meta.url), 'utf8');
    expect(systems.indexOf('runnerQaCacheRoot()')).toBeGreaterThan(systems.indexOf('process.env.OPENAI_BASE_URL = `${a.providerProxy}'));
  });
});
