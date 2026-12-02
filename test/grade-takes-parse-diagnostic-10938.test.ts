import { describe, test, expect } from 'bun:test';
import { defaultJudge, runPhaseGradeTakes } from '../src/core/cycle/grade-takes.ts';
import type { Take } from '../src/core/engine.ts';

type ChatFn = NonNullable<Parameters<typeof defaultJudge>[1]>;

const take = {
  id: 1, page_id: 1, row_num: 1, claim: 'c', kind: 'bet', holder: 'h',
  weight: 0.5, since_date: '2023-01-01', active: true,
} as unknown as Take;

describe('grade_takes parse failure diagnostics (#10938)', () => {
  test('a reply cut at the token cap says so in the failure message', async () => {
    const chat: ChatFn = async () => ({
      text: '{"verdict":"corr',
      blocks: [],
      stopReason: 'length',
      usage: { input_tokens: 10, output_tokens: 600, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'test:stub',
      providerId: 'stub',
    });
    let message = '';
    try {
      await defaultJudge({ take, evidence: 'e' }, chat);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('parse failed');
    expect(message).toContain('stop_reason=length');
    expect(message).toContain('output_tokens=600');
  });
});

describe('grade_takes backs off a take whose judge reply is unparseable (#10938)', () => {
  test('the second cycle does not call the judge again', async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const engine = {
      kind: 'pglite',
      async listTakes() { return [{ ...take, id: 7, page_id: 107, page_slug: 'p', since_date: '2023-01-01' }]; },
      async executeRaw(sql: string) {
        if (sql.includes('FROM persistence_brain')) return [{ enabled: false }];
        return [];
      },
      async readManagedModeRows() { return [{ enabled: false }]; },
      async readTransactionSettings(names: readonly string[]) { return names.map(() => null); },
      async applyTransactionSettings() {},
      async getDreamVerdict(path: string, hash: string) { return (rows.get(`${path}|${hash}`) ?? null) as never; },
      async putDreamVerdict(path: string, hash: string, v: Record<string, unknown>) {
        rows.set(`${path}|${hash}`, { ...v, judged_at: new Date().toISOString() });
      },
    } as never;
    let calls = 0;
    const judge = async () => { calls += 1; throw new Error('judge output parse failed: unparseable judge response (0 chars)'); };
    const ctx = { engine, config: {}, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId: 'default' } as never;
    const opts = { judge, evidenceRetriever: async () => 'e' } as never;

    await runPhaseGradeTakes(ctx, opts);
    await runPhaseGradeTakes(ctx, opts);
    expect(calls).toBe(1);
  });
});
