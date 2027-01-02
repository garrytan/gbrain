import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBookMirrorCmd } from '../src/commands/book-mirror.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'book-mirror-model-'));
  writeFileSync(join(dir, '01.txt'), 'First chapter.');
  writeFileSync(join(dir, '02.txt'), 'Second chapter.');
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(dir, { recursive: true, force: true });
});

for (const [slug, modelArgs, expected] of [
  ['default-model', [], 'anthropic:claude-opus-5-5'],
  ['bare-model', ['--model', 'claude-sonnet-5-5'], 'anthropic:claude-sonnet-5-5'],
  ['qualified-model', ['--model', 'openai:gpt-4o-mini'], 'openai:gpt-4o-mini'],
] as const) {
  test(`book-mirror queues both chapters with the requested provider and model (${slug})`, async () => {
    const args = ['--chapters-dir', dir, '--slug', slug, ...modelArgs, '--yes', '--no-follow'];
    const stdout = spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      const outcome = await withEnv({ GBRAIN_HOME: dir, GBRAIN_INTERACTIVE: undefined }, () =>
        runBookMirrorCmd(engine, args).then(() => 'submitted', (error: Error) => error.message));
      expect(outcome).toBe('submitted');

      const { child_ids } = JSON.parse(String(stdout.mock.calls.at(-1)?.[0])) as { child_ids: number[] };
      const queue = new MinionQueue(engine);
      const jobs = await Promise.all(child_ids.map(id => queue.getJob(id)));
      expect(jobs.map(job => job?.data?.model)).toEqual([expected, expected]);
    } finally {
      stdout.mockRestore();
    }
  });
}
