import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { runBrainstormCommand, runLsdCommand } from '../../src/commands/brainstorm.ts';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { listRuns, loadCheckpoint } from '../../src/core/brainstorm/checkpoint.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { emptyHome, withEnv } from '../helpers/with-env.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('embedding_disabled', 'true');
  for (let i = 0; i < 120; i++) {
    const slug = `bank/entry-${i}`;
    await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'Far page', timeline: '' });
  }
}, 60_000);
afterAll(async () => { await engine.disconnect(); });
afterEach(() => {
  __setChatTransportForTests(null);
  resetGateway();
});

for (const [label, run] of [['brainstorm', runBrainstormCommand], ['lsd', runLsdCommand]] as const) {
  test(`${label} resumes the paid crosses after a failed judge on a large bank`, async () => {
    const home = emptyHome();
    const log = spyOn(console, 'log').mockImplementation(() => {});
    const exit = spyOn(process, 'exit').mockImplementation(code => { throw new Error(`exit ${code}`); });
    const random = spyOn(Math, 'random').mockReturnValue(0);
    let savedSlug: string | undefined;
    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        const model = 'anthropic:claude-sonnet-4-6';
        configureGateway({ chat_model: model, env: {} });
        let crossCalls = 0;
        let judgeCalls = 0;
        __setChatTransportForTests(async opts => {
          const prompt = String(opts.messages[0]?.content);
          let text: string;
          if (/\(close=.* × far=.*\)/.test(prompt)) {
            judgeCalls++;
            const ideas = Array.from(prompt.matchAll(/## Idea (\S+)/g), ([, id]) => ({
              id, scores: { originality: 4, resistance: 4, thesis_density: 4, concrete_grounding: 4, cognitive_load: 4 },
              note: 'scored',
            }));
            text = judgeCalls === 1 ? 'invalid judge response' : JSON.stringify({ ideas });
          } else {
            crossCalls++;
            text = `1. banked idea ${crossCalls}\n2. another idea ${crossCalls}`;
          }
          return { text, blocks: [{ type: 'text', text }], stopReason: 'end', model, providerId: 'stub',
            usage: { input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_creation_tokens: 0 } };
        });
        const question = 'How could a reservoir work?';
        const flags = ['--yes', '--max-usd', '100'];
        // Exercise the corpus fallback as well as the prefix shuffle.
        if (label === 'lsd') flags.push('--save', '--max-far-set', '1');
        await run(engine, [question, ...flags]);
        expect(crossCalls).toBeGreaterThan(0);
        const paid = crossCalls;
        const runs = listRuns();
        expect(runs).toHaveLength(1);
        const checkpoint = loadCheckpoint(runs[0]!.run_id)!;
        savedSlug = checkpoint.idea_slug;
        expect(savedSlug).toBeDefined();
        expect((await engine.getPage(savedSlug!))?.compiled_truth).toContain('unscored — judge failed');
        const banked = checkpoint.completed_crosses.flatMap(cross => cross.ideas.map(idea => idea.text));
        expect(banked.length).toBeGreaterThan(0);
        random.mockReturnValue(0.999999);
        const args = ['--resume', runs[0]!.run_id, ...flags];
        const mismatch = await run(engine, ['Different question', ...args]).then(() => undefined, err => String(err));
        expect(mismatch).toContain('does not match inputs');
        if (label === 'brainstorm') args.unshift(question);
        const error = await run(engine, args).then(() => undefined, err => String(err));
        expect(error).toBeUndefined();
        const scored = (await engine.getPage(savedSlug!))?.compiled_truth;
        expect(scored).toContain('Judge note: scored');
        for (const idea of banked) expect(scored).toContain(idea);
        expect(judgeCalls).toBe(2);
        expect(crossCalls).toBe(paid);
        expect(listRuns()).toHaveLength(0);
      });
    } finally {
      random.mockRestore();
      exit.mockRestore();
      log.mockRestore();
      if (savedSlug) await engine.deletePage(savedSlug);
      rmSync(home, { recursive: true, force: true });
    }
  });
}
