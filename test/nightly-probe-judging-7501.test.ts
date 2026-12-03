/**
 * #7501: the nightly quality probe failed correct answers.
 *
 * Protects:
 *   1. The judges see the question date, so a relative date ("last month",
 *      "now") is graded against the day the question was asked, not today.
 *      The date travels from the fixture through the LongMemEval output row
 *      into the cross-modal batch task.
 *   2. No nightly fixture answer reads as an unfilled template slot: the
 *      reader refused `placeholder-city` as "looks like a placeholder" on
 *      every run.
 *   3. The probe's DIRECTNESS guidance says a clause the answer needs (a date
 *      anchor or the fact it rests on) is not padding, and stays comma-free
 *      because `--dimensions` splits on commas.
 */
import { describe, test, expect } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { runEvalCrossModal } from '../src/commands/eval-cross-modal.ts';
import type { RunEvalOpts, RunEvalResult } from '../src/core/cross-modal-eval/runner.ts';
import { buildRow, buildSlugToRawMap } from '../src/eval/longmemeval/metrics.ts';
import type { LongMemEvalQuestion } from '../src/eval/longmemeval/adapter.ts';
import { PROBE_QA_DIMENSIONS } from '../src/core/cycle/nightly-probe-adapters.ts';

const FIXTURE = join(import.meta.dir, 'fixtures', 'longmemeval-nightly.jsonl');

function fixtureRows(): LongMemEvalQuestion[] {
  return readFileSync(FIXTURE, 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
}

/** Runs `eval cross-modal --batch` over rows with a stub judge; returns the task text each judge call got. */
async function judgeTasksFor(rows: object[]): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), 'cm-7501-'));
  const batch = join(dir, 'batch.jsonl');
  writeFileSync(batch, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const tasks: string[] = [];
  const runEval = async (opts: RunEvalOpts): Promise<RunEvalResult> => {
    tasks.push(opts.task);
    throw new Error('stub judge: task captured');
  };
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    await runEvalCrossModal(
      ['--batch', batch, '--output', join(dir, 'summary.json'), '--cycles', '1', '--max-usd', '1000', '--concurrent', '1', '--yes'],
      { runEval },
    );
  } finally {
    process.stderr.write = originalWrite;
  }
  return tasks;
}

describe('#7501: judges grade relative dates against the question date', () => {
  test('the LongMemEval output row carries the fixture question_date', () => {
    const q = fixtureRows().find(r => r.question_id === 'nightly-2')!;
    expect(q.question_date).toBe('2025-08-20');
    const row = buildRow({ question: q, hypothesis: 'the component-library-example', results: [], k: 8, slugToRaw: buildSlugToRawMap(q) });
    expect(row.question_date).toBe('2025-08-20');
  });

  test('a row without question_date gets no question_date field', () => {
    const q = { ...fixtureRows()[0]! };
    delete q.question_date;
    const row = buildRow({ question: q, hypothesis: 'in widget-co', results: [], k: 8, slugToRaw: buildSlugToRawMap(q) });
    expect('question_date' in row).toBe(false);
  });

  test('--batch shows every judge the question date, before the gold answer', async () => {
    const [task] = await judgeTasksFor([{
      question_id: 'nightly-2',
      question: 'What project was charlie-example working on last month?',
      answer: 'the component-library-example',
      question_date: '2025-08-20',
      hypothesis: 'the component-library-example',
    }]);
    expect(task).toContain('Question date');
    expect(task).toContain('2025-08-20');
    expect(task!.indexOf('2025-08-20')).toBeLessThan(task!.indexOf('Expected answer'));
  });

  test('a row without a question date keeps the task exactly as before', async () => {
    const tasks = await judgeTasksFor([
      { question_id: 'q1', question: 'Q?', answer: 'A', hypothesis: 'A' },
      { question_id: 'q2', question: 'R?', hypothesis: 'B' },
    ]);
    expect(tasks).toEqual(['Q?\n\nExpected answer (gold label from the benchmark dataset): A', 'R?']);
  });
});

describe('#7501: no nightly gold answer reads as an unfilled placeholder', () => {
  test('nightly-5 has a fixture-style city label, used the same in session and answer', () => {
    const q = fixtureRows().find(r => r.question_id === 'nightly-5')!;
    expect(q.answer).not.toMatch(/placeholder/i);
    expect(JSON.stringify(q.haystack_sessions)).toContain(q.answer);
  });

  test('no fixture row mentions a placeholder anywhere', () => {
    expect(readFileSync(FIXTURE, 'utf8')).not.toMatch(/placeholder/i);
  });
});

describe('#7501: DIRECTNESS guidance', () => {
  const directness = PROBE_QA_DIMENSIONS.find(d => d.startsWith('DIRECTNESS'))!;

  test('a date anchor or the fact the answer rests on is not padding', () => {
    expect(directness).toContain('question date');
    expect(directness).toContain('is not padding');
  });

  test('a full-sentence answer that restates the subject counts as direct', () => {
    expect(directness).toContain('A full sentence that restates the subject is direct.');
  });

  test('every probe dimension stays comma-free (--dimensions splits on commas)', () => {
    for (const d of PROBE_QA_DIMENSIONS) expect(d).not.toContain(',');
  });
});
