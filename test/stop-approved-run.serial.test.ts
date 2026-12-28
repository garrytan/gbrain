/**
 * Ctrl-C stops an approved paid run that has no limit, and the run says what it has cost so far.
 *
 * 1. Protects: after Ctrl-C, `embed --stale` and `reindex` send the provider nothing more, and what was paid for before
 *    is saved. The cost so far is on stderr while the run is still going.
 * 2. Fails when a command keeps its workers going after SIGINT, or when an approved run without a limit is silent about
 *    its cost.
 * 3. cli-spawn's tests stop a command at a timeout; none counts the provider calls that follow.
 * 4. No new seam: the real command line against a local embedding server that answers slowly.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { importFromContent } from '../src/core/import-file.ts';
import { makeHeldBrain, withBrain, type HeldBrain } from './helpers/held-embedding-fixture.ts';

const CLI = resolve(import.meta.dir, '../src/cli.ts');
const PAGES = 60;
const ANSWER_MS = 700;

let brain: HeldBrain;
let calls = 0;
let server: ReturnType<typeof Bun.serve>;

beforeEach(async () => {
  calls = 0;
  server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      const body = await req.json() as { input: string | string[]; dimensions?: number };
      calls++;
      await Bun.sleep(ANSWER_MS);
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return Response.json({ object: 'list', model: 'fixture-embedder', usage: { prompt_tokens: 1_000_000, total_tokens: 1_000_000 },
        data: inputs.map((_, index) => ({ object: 'embedding', index, embedding: new Array(body.dimensions ?? 1024).fill(0.01) })) });
    },
  });
  brain = await makeHeldBrain('openai:text-embedding-3-large', { OPENAI_API_KEY: ['sk', 'stop', 'example'].join('-'), OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1` });
  await withBrain(brain, async engine => {
    for (let i = 0; i < PAGES; i++) await importFromContent(engine, `notes/n${i}`, `---\ntype: note\ntitle: Note ${i}\n---\n# Note ${i}\n\nA synthetic paragraph about topic ${i}.\n`, { noEmbed: true });
    await engine.executeRaw('UPDATE pages SET chunker_version = 1');
  });
}, 240_000);
afterEach(() => {
  server.stop(true);
  brain.cleanup();
});

for (const args of [['embed', '--stale', '--yes'], ['reindex', '--markdown', '--yes']]) {
  test(`Ctrl-C stops ${args.join(' ')}`, async () => {
    const env = Object.fromEntries(Object.entries({ ...process.env, ...brain.env, GBRAIN_HOME: brain.home, GBRAIN_EMBED_CONCURRENCY: '2' }).filter((e): e is [string, string] => e[1] !== undefined));
    const run = Bun.spawn([process.execPath, '--no-env-file', CLI, ...args], { env, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
    let text = '';
    const read = (async () => { for await (const part of run.stderr) text += Buffer.from(part).toString(); })();
    while (!text.includes('[spend]') && run.exitCode === null) await Bun.sleep(50);
    expect(text).toMatch(/\[spend\] [\w-]+: \$\d+\.\d+ so far\. Ctrl-C stops the run\./);
    const sentAt = Date.now();
    run.kill('SIGINT');
    await run.exited;
    const atExit = calls;
    await read;
    await Bun.sleep(ANSWER_MS * 3);
    expect({ laterCalls: calls - atExit, stopped: atExit < PAGES, quick: Date.now() - sentAt < 15_000 }).toEqual({ laterCalls: 0, stopped: true, quick: true });
    const kept = await withBrain(brain, async engine => (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM content_chunks WHERE embedding IS NOT NULL'))[0]!.n);
    expect(Number(kept)).toBeGreaterThan(0);
  }, 240_000);
}
