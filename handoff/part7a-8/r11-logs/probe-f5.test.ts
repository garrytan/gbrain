import { describe, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { operations } from '../../src/core/operations.ts';
const { parityTest } = parityArms(testBackends());
const BODY = 'Alice and Bob reviewed the launch plan and agreed on the next steps for the beta release. '.repeat(3);
const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const ctxFor = (engine: BrainEngine) => ({ engine, sourceId: 'default', remote: false as const,
  config: { engine: engine.kind, embedding_disabled: true }, dryRun: false, logger: { info() {}, warn() {}, error() {}, debug() {} } });
const cli = (engine: BrainEngine, params: Record<string, unknown>) =>
  operations.find(o => o.name === 'chronicle_backfill')!.handler(ctxFor(engine) as never, params) as Promise<Record<string, unknown>>;
describe('probe f5', () => {
  parityTest('dry-run next_command then --yes', { methods: ['readChronicleBackfillBatch', 'putPage'], timeout: 120_000 }, async (engine) => {
    await engine.putPage('cal/standup-example', { type: 'calendar-event' as never, title: 'x', compiled_truth: BODY, timeline: '', frontmatter: { start: `${yesterday}T09:00:00Z` } });
    const dry = await cli(engine, { dry_run: true });
    let yes: unknown;
    try { yes = await cli(engine, { yes: true }); } catch (e) { yes = { threw: (e as {code?:string}).code, msg: String((e as Error).message).slice(0, 200), stack: String((e as Error).stack).split('\n').filter(l => l.includes('/src/')).slice(0, 4) }; }
    console.log(`PROBE ${engine.kind}`, JSON.stringify({ next: dry.next_command, ask: dry.ask_user, msg: dry.message, yes }));
    expect(true).toBe(true);
    return { next: dry.next_command };
  });
});
