/**
 * #7501: nightly quality probe forwards question_date to cross-modal judges, refines DIRECTNESS
 * rubric without commas, tightens PROBE_READER_SYSTEM_TEXT against unnecessary history/lists/caveats,
 * and replaces the misleading `placeholder-city` label in nightly-5.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildRow, buildSlugToRawMap } from '../src/eval/longmemeval/metrics.ts';
import type { LongMemEvalQuestion } from '../src/eval/longmemeval/adapter.ts';
import { runEvalCrossModal } from '../src/commands/eval-cross-modal.ts';
import { PROBE_QA_DIMENSIONS, PROBE_READER_SYSTEM_TEXT } from '../src/core/cycle/nightly-probe-adapters.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('#7501 nightly quality probe judging', () => {
  test('buildRow preserves question_date when present and omits it when absent', () => {
    const base: LongMemEvalQuestion = {
      question_id: 'q-1',
      question_type: 'temporal-reasoning',
      question: 'What project was charlie-example working on last month?',
      answer: 'the component-library-example',
      haystack_sessions: [[{ role: 'user', content: 'charlie-example started component-library-example' }]],
      haystack_session_ids: ['s1'],
      haystack_dates: ['2025-07-01'],
      answer_session_ids: ['s1'],
      question_date: '2025-08-20',
    };
    const withDate = buildRow({
      question: base,
      hypothesis: 'the component-library-example',
      results: [],
      k: 5,
      slugToRaw: buildSlugToRawMap(base),
    });
    expect(withDate.question_date).toBe('2025-08-20');

    const { question_date: _drop, ...noDateQ } = base;
    const withoutDate = buildRow({
      question: noDateQ,
      hypothesis: 'the component-library-example',
      results: [],
      k: 5,
      slugToRaw: buildSlugToRawMap(noDateQ),
    });
    expect('question_date' in withoutDate).toBe(false);
  });

  test('eval cross-modal --batch passes question_date to judges before the gold answer and keeps legacy task shape when absent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-7501-batch-'));
    dirs.push(dir);
    const batchPath = join(dir, 'rows.jsonl');
    const outPath = join(dir, 'summary.json');
    writeFileSync(batchPath, [
      JSON.stringify({
        question_id: 'nightly-2',
        question: 'What project was charlie-example working on last month?',
        question_date: '2025-08-20',
        answer: 'the component-library-example',
        hypothesis: 'the component-library-example',
      }),
      JSON.stringify({
        question_id: 'legacy-row',
        question: 'What language is elliot-example most fluent in?',
        answer: 'TypeScript',
        hypothesis: 'TypeScript',
      }),
    ].join('\n') + '\n');

    const seenTasks = new Map<string, string>();
    const code = await runEvalCrossModal(
      ['--batch', batchPath, '--output', outPath, '--dimensions', PROBE_QA_DIMENSIONS.join(','), '--yes', '--json'],
      {
        runEval: async (opts) => {
          seenTasks.set(opts.slug!, opts.task);
          return {
            finalReceiptPath: join(opts.receiptDir, `${opts.slug}.json`),
            cycles: [{
              schema_version: 1, cycle: 1, task: opts.task, output_sha8: '00000000', slug: opts.slug!,
              timestamp: new Date().toISOString(), dimensions: opts.dimensions ?? [],
              slots: [{ id: 'A', model: 'mock:a', ok: true, parsed: { scores: { correctness: { score: 10 }, directness: { score: 10 } } } }],
              aggregate: { verdict: 'pass', dimensions: {}, failing_dimensions: [], models_succeeded: 1, models_total: 1 } as any,
              receipt_path: '',
            }],
            finalAggregate: { verdict: 'pass', dimensions: {}, failing_dimensions: [], models_succeeded: 1, models_total: 1 } as any,
          };
        },
      },
    );
    expect(code).toBe(0);
    const datedTask = seenTasks.get('nightly-2')!;
    expect(datedTask).toContain('2025-08-20');
    expect(datedTask.indexOf('2025-08-20')).toBeLessThan(datedTask.indexOf('Expected answer'));
    expect(seenTasks.get('legacy-row')).toBe(
      'What language is elliot-example most fluent in?\n\nExpected answer (gold label from the benchmark dataset): TypeScript',
    );
  });

  test('PROBE_QA_DIMENSIONS stays comma-free and allows full sentences and short date/supporting clauses', () => {
    for (const dim of PROBE_QA_DIMENSIONS) {
      expect(dim).not.toContain(',');
    }
    const directness = PROBE_QA_DIMENSIONS.find(d => d.startsWith('DIRECTNESS'))!;
    expect(directness).toMatch(/full sentence/i);
    expect(directness).toMatch(/question date/i);
    expect(directness).toMatch(/not padding/i);
  });

  test('PROBE_READER_SYSTEM_TEXT forbids earlier history, itemized lists, scope caveats, and questioning literal synthetic names', () => {
    expect(PROBE_READER_SYSTEM_TEXT).toMatch(/history|background/i);
    expect(PROBE_READER_SYSTEM_TEXT).toMatch(/itemized|list/i);
    expect(PROBE_READER_SYSTEM_TEXT).toMatch(/scope|retrieved sessions/i);
    expect(PROBE_READER_SYSTEM_TEXT).toMatch(/literal|synthetic|unusual/i);
  });

  test('nightly-5 fixture replaces placeholder-city with harbor-city-example', () => {
    const raw = readFileSync(join(import.meta.dir, 'fixtures', 'longmemeval-nightly.jsonl'), 'utf8');
    expect(raw).not.toContain('placeholder-city');
    const rows = raw.trim().split('\n').map(l => JSON.parse(l));
    const q5 = rows.find((r: any) => r.question_id === 'nightly-5');
    expect(q5.answer).toBe('harbor-city-example');
    expect(JSON.stringify(q5.haystack_sessions)).toContain('harbor-city-example');
  });
});
