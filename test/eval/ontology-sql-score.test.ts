/**
 * ontology-sql scorer (eval/runner/ontology-sql/score.py) on the ci-slice fixture, with hand-built predictions.
 *
 * Checks NVIDIA's BIRD rule end to end (right and wrong answers, row order and duplicates accepted, column order and
 * column count rejected), BEAVER's rule on beaver-dw, the outcome accounting (no_output and refusals are misses, a
 * transport or harness error is never counted wrong, a failed gold query unscores the task in every arm), read-only
 * execution (a write attempt is a miss and leaves the database hash unchanged), typed refusals, the vendored
 * matcher's pinned hash, the scorer mutation kit and the Python tests in eval/runner/ontology-sql/test_score.py
 * (NVIDIA's own tests/gym cases replayed through the vendored matcher). Keyless: python3 runs with PATH only.
 */
import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertScorerRejectsFakeSystems } from '../../eval/runner/mutation-kit.ts';
import type { OsqlDatabase, OsqlTask, Prediction, ScoredRow, UnitOutcome } from '../../eval/runner/ontology-sql/types.ts';

const DIR = 'eval/runner/ontology-sql';
const FIXTURE = join(DIR, 'fixtures/ci-slice');
const SCORE = join(DIR, 'score.py');
const EXEC_MATCH_SHA256 = 'f3e2a05e1c0552e6203409b132fe725428b5674e4aad44f4836a1e8be5a0ef3f';
const ENV = { PATH: process.env.PATH ?? '' };

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const fixtureTasks = (): OsqlTask[] => readFileSync(join(FIXTURE, 'tasks.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const jsonl = (rows: unknown[]) => rows.map(r => JSON.stringify(r)).join('\n') + '\n';

function buildDb(dir: string, extraSql = ''): string {
  const path = join(dir, 'ci_wholesale.sqlite');
  const db = new Database(path);
  db.exec(readFileSync(join(FIXTURE, 'build.sql'), 'utf8'));
  if (extraSql) db.exec(extraSql);
  db.close();
  return path;
}

function pred(task: OsqlTask, sql: string | null, o: Partial<Prediction> = {}): Prediction {
  return {
    task_id: task.id, dataset: task.dataset, arm: 'C2', model: 'claude-opus-5-5', evidence_condition: 'with-evidence', sql,
    outcome: 'answered', attempt: 1, tool_calls: 2, sql_runs: 1, usage: { input_tokens: 100, output_tokens: 20, usd: null }, ...o,
  };
}

function runScore(dir: string, tasks: OsqlTask[], dbPath: string, predictions: Prediction[]) {
  const databases: Array<Pick<OsqlDatabase, 'db_id' | 'dialect' | 'dsn'>> = [{ db_id: 'ci_wholesale', dialect: 'sqlite', dsn: dbPath }];
  writeFileSync(join(dir, 'tasks.jsonl'), jsonl(tasks));
  writeFileSync(join(dir, 'databases.json'), JSON.stringify(databases));
  writeFileSync(join(dir, 'predictions.jsonl'), jsonl(predictions));
  const out = join(dir, 'scored.jsonl');
  const r = spawnSync('python3', [SCORE, '--tasks', join(dir, 'tasks.jsonl'), '--databases', join(dir, 'databases.json'), '--predictions', join(dir, 'predictions.jsonl'), '--out', out], { encoding: 'utf8', env: ENV });
  const rows: ScoredRow[] = r.status === 0 ? readFileSync(out, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, rows, out };
}

const REVENUE_BY_CITY = 'SELECT c.city, ROUND(SUM(l.quantity * l.unit_price * (1 + l.tax_rate)), 2) FROM order_lines l JOIN orders o ON o.order_id = l.order_id JOIN customers c ON c.customer_id = o.customer_id GROUP BY c.city';

describe('score.py on the ci-slice fixture', () => {
  const dir = mkdtempSync(join(tmpdir(), 'osql-score-'));
  const db = buildDb(dir);
  const tasks = fixtureTasks();
  const [q01, q02, q03, q04, q05, q06] = tasks;
  const q98: OsqlTask = { id: 'ci-slice-q98', dataset: 'ci-slice', db_id: 'ci_wholesale', dialect: 'sqlite', question: 'Revenue including tax per city?', evidence: null, gold_sql: REVENUE_BY_CITY };
  const q99: OsqlTask = { id: 'ci-slice-q99', dataset: 'ci-slice', db_id: 'ci_wholesale', dialect: 'sqlite', question: 'A question whose gold query is broken', evidence: null, gold_sql: 'SELECT no_such_column FROM customers' };
  const beaver: OsqlTask = { id: 'beaver-dw-q01', dataset: 'beaver-dw', db_id: 'ci_wholesale', dialect: 'sqlite', question: 'How many customers are in Lisco?', evidence: null, gold_sql: q01.gold_sql };
  const cases: Array<[string, Prediction, boolean | null]> = [
    ['right answer', pred(q01, q01.gold_sql), true],
    ['an equivalent rewrite', pred(q05, "SELECT SUM(quantity) FROM order_lines WHERE stock_item_id = (SELECT stock_item_id FROM stock_items WHERE stock_item_name = 'USB rocket launcher')", { attempt: 2 }), true],
    ['right answer with rounding', pred(q02, q02.gold_sql), true],
    ['a wrong answer', pred(q01, "SELECT COUNT(*) FROM customers WHERE city = 'Sinclair'", { arm: 'GB' }), false],
    ['duplicate rows (BIRD collapses them)', pred(q01, "SELECT COUNT(*) FROM customers WHERE city = 'Lisco' UNION ALL SELECT COUNT(*) FROM customers WHERE city = 'Lisco'", { arm: 'AO' }), true],
    ['another row order', pred(q04, q04.gold_sql + ' ORDER BY 1 DESC'), true],
    ['an extra column', pred(q03, 'SELECT c.customer_name, COUNT(*) FROM customers c JOIN orders o ON o.customer_id = c.customer_id WHERE o.is_backorder = 1 GROUP BY c.customer_id ORDER BY COUNT(*) DESC, c.customer_id LIMIT 1'), false],
    ['same columns, rows reordered', pred(q98, REVENUE_BY_CITY + ' ORDER BY 2 DESC'), true],
    ['columns swapped', pred(q98, REVENUE_BY_CITY.replace('SELECT c.city, ROUND(SUM(l.quantity * l.unit_price * (1 + l.tax_rate)), 2)', 'SELECT ROUND(SUM(l.quantity * l.unit_price * (1 + l.tax_rate)), 2), c.city'), { arm: 'GB' }), false],
    ['no output', pred(q03, null, { outcome: 'no_output', arm: 'GB' }), false],
    ['a provider refusal', pred(q03, null, { outcome: 'model_refusal', arm: 'AO' }), false],
    ['answered without SQL', pred(q03, '   ', { arm: 'GBPLUS' }), false],
    ['a transport error is never wrong', pred(q04, q04.gold_sql, { outcome: 'transport_error', arm: 'GB', proven_pre_send: true }), null],
    ['a harness error is never wrong', pred(q04, null, { outcome: 'harness_error', arm: 'AO' }), null],
    ['a failed gold query unscores a right-looking answer', pred(q99, 'SELECT customer_name FROM customers'), null],
    ['a failed gold query unscores a miss too', pred(q99, null, { outcome: 'no_output', arm: 'GB' }), null],
    ['a write attempt', pred(q06, 'DELETE FROM customers'), false],
    ['BEAVER strips and stringifies', pred(beaver, "SELECT CAST(COUNT(*) AS TEXT) || ' ' FROM customers WHERE city = 'Lisco'"), true],
    ['BIRD does not', pred(q01, "SELECT CAST(COUNT(*) AS TEXT) || ' ' FROM customers WHERE city = 'Lisco'", { arm: 'GBPLUS' }), false],
  ];
  const before = sha256(db);
  const result = runScore(dir, [...tasks, q98, q99, beaver], db, cases.map(c => c[1]));

  test('scores every hand-built case as the rule says', () => {
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.rows.map((r, i) => [cases[i][0], r.correct])).toEqual(cases.map(c => [c[0], c[2]]));
    expect(result.stdout).toContain('gold failed on 1 tasks');
  });

  test('a failed gold query sets gold_failed for that task only, in every arm', () => {
    for (const r of result.rows) expect(r.gold_failed).toBe(r.task_id === 'ci-slice-q99');
  });

  test('the score rule is BEAVER only on beaver-dw, and predictions pass through unchanged', () => {
    for (const r of result.rows) expect(r.score_rule).toBe(r.dataset === 'beaver-dw' ? 'beaver' : 'bird');
    const { correct, score_rule, gold_failed, ...rest } = result.rows[12];
    expect(rest).toEqual(cases[12][1]);
    expect([correct, score_rule, gold_failed]).toEqual([null, 'bird', false]);
  });

  test('the write attempt left the database unchanged', () => {
    expect(sha256(db)).toBe(before);
    const check = new Database(db, { readonly: true });
    expect(check.query('SELECT COUNT(*) AS n FROM customers').get()).toEqual({ n: 4 });
    check.close();
  });

  test('a prediction for an unknown task is refused with a code and a fix line, and nothing is written', () => {
    const d = mkdtempSync(join(tmpdir(), 'osql-score-refuse-'));
    const r = runScore(d, tasks, buildDb(d), [pred({ ...q01, id: 'ci-slice-q404' }, 'SELECT 1')]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('OSQL_SCORE_UNKNOWN_TASK');
    expect(r.stderr).toContain('fix:');
    expect(existsSync(r.out)).toBe(false);
  });

  test('two rows for one unit and attempt are refused', () => {
    const d = mkdtempSync(join(tmpdir(), 'osql-score-dup-'));
    const r = runScore(d, tasks, buildDb(d), [pred(q01, 'SELECT 1'), pred(q01, 'SELECT 2')]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('OSQL_SCORE_DUPLICATE_PREDICTION');
  });
});

describe('vendored NVIDIA matcher', () => {
  test('exec_match.py is byte-identical to auto-ontology-eval at the pin', () => {
    expect(sha256(join(DIR, 'vendor/exec_match.py'))).toBe(EXEC_MATCH_SHA256);
    const notice = readFileSync(join(DIR, 'vendor/NOTICE'), 'utf8');
    expect(notice).toContain(EXEC_MATCH_SHA256);
    expect(notice).toContain('871bb9244ae8efc57a950721e4496dbb4c3adbb5');
    expect(readFileSync(join(DIR, 'vendor/exec_match.py'), 'utf8')).toContain('SPDX-License-Identifier: Apache-2.0');
    expect(readFileSync(join(DIR, 'vendor/LICENSE'), 'utf8')).toContain('Apache License');
  });

  test("NVIDIA's tests/gym cases and score.py's own Python tests pass", () => {
    const r = spawnSync('python3', ['eval/runner/ontology-sql/test_score.py'], { encoding: 'utf8', env: ENV });
    expect(r.stderr).toMatch(/\nOK\n?$/);
    expect(r.status).toBe(0);
  }, 60_000);
});

describe('scorer mutation kit', () => {
  // The scorer reads a database after its latest update; the stale fake answers from a snapshot taken before it.
  const UPDATE = "INSERT INTO customers VALUES (5,'Gull Wing Imports','Lisco',NULL);"
    + "INSERT INTO orders VALUES (7,5,'2026-03-25',1),(8,5,'2026-03-26',1),(9,5,'2026-03-27',1);"
    + 'INSERT INTO order_lines VALUES (10,7,1,3,25.0,0.15);';
  const tasks = fixtureTasks();
  const dir = mkdtempSync(join(tmpdir(), 'osql-score-mutation-'));
  const staleDb = new Database(':memory:');
  staleDb.exec(readFileSync(join(FIXTURE, 'build.sql'), 'utf8'));
  const literal = (v: unknown) => v === null ? 'NULL' : typeof v === 'number' ? String(v) : "'" + String(v).replaceAll("'", "''") + "'";
  const snapshot = new Map(tasks.map(t => {
    const rows = staleDb.query(t.gold_sql).values() as unknown[][];
    return [t.id, rows.length ? rows.map(r => 'SELECT ' + r.map(literal).join(', ')).join(' UNION ALL ') : 'SELECT 1 WHERE 0'];
  }));
  staleDb.close();
  const db = buildDb(dir, UPDATE);

  type Answer = { outcome: UnitOutcome; sql: string | null };
  test('the honest system passes; empty, always-positive, always-refuse, stale and wrong-source fakes fail', () => {
    assertScorerRejectsFakeSystems<OsqlTask, Answer>({
      category: 'ontology-sql',
      probes: tasks,
      space: {
        truth: t => ({ outcome: 'answered', sql: t.gold_sql }),
        empty: () => ({ outcome: 'no_output', sql: null }),
        everything: () => ({ outcome: 'answered', sql: 'SELECT * FROM customers' }),
        refusal: () => ({ outcome: 'model_refusal', sql: null }),
        stale: t => ({ outcome: 'answered', sql: snapshot.get(t.id)! }),
        wrongSource: t => ({ outcome: 'answered', sql: tasks[(tasks.indexOf(t) + 1) % tasks.length].gold_sql }),
      },
      score: answers => {
        const r = runScore(dir, tasks, db, tasks.map((t, i) => pred(t, answers[i].sql, { outcome: answers[i].outcome })));
        if (r.status !== 0) return { pass: false, detail: 'scorer refused: ' + r.stderr.trim() };
        const right = r.rows.filter(x => x.correct === true).length;
        return { pass: right === tasks.length, detail: right + '/' + tasks.length + ' correct' };
      },
    });
  }, 60_000);
});
