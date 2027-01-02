/**
 * Every place that catches the error of a paid model call has decided what the spending hook's "stop" means there.
 *
 * Protects: a "stop" is a pause. A `catch` around a paid call that treats every error as the page's or the model's
 * failure counts it, drops the work or writes a poorer result over a good one. Fails when: a new `catch` around a paid
 * call neither rethrows nor looks at the kind of error. Then rethrow the stop (`isSpendHookStop`, src/core/spend-hook/
 * setting.ts), or list the file below with what happens instead.
 */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Glob } from 'bun';
import ts from 'typescript';

const ROOT = join(import.meta.dir, '..');
const PAID = /^(invokeAI|chat|chatOnBatchLane|toolLoop|embed|embedOne|embedQuery|embedBatch|embedMultimodal|embedMultimodalSafe|embedQueryMultimodal|embedQueryMultimodalImage|expand|generateOcrText|rerank|runDecide|transcribe|\w*(Chat|LLM|Llm)|chatFn|chatImpl|embedFn)$/;
const LOOKS = /isSpendHookStop|spendHookStopIn|BudgetExhausted|BUDGET_EXHAUSTED|isAIInvocationPolicyError|llmHalt|failureReason|isMustAbortError/;

const PROBE = 'a check of the provider: it reports the message and changes nothing';
const NO_DECISION = 'the step does without the answer, as with no provider; nothing is counted or saved for the item';
const LATER = 'the item stays without its vector or answer and is found again by the next run';
const HANDLED: Record<string, string> = {
  'src/commands/decide.ts': PROBE, 'src/commands/decide/judge-agreement.ts': PROBE, 'src/commands/decide/probe-query.ts': PROBE,
  'src/commands/doctor/checks/embedding-health.ts': PROBE, 'src/commands/migrate-embeddings.ts': PROBE, 'src/commands/models.ts': PROBE,
  'src/commands/notability-eval.ts': PROBE, 'src/commands/providers.ts': PROBE, 'src/core/bootstrap/verify.ts': PROBE,
  'src/core/embedding-migration.ts': PROBE, 'src/core/init-embed-check.ts': PROBE, 'src/core/takes-quality-eval/runner.ts': PROBE,
  'src/core/ai/decide/index.ts': NO_DECISION, 'src/core/ai/decide/review-lane.ts': NO_DECISION, 'src/core/ai/decide/sweep.ts': NO_DECISION,
  'src/core/ai/decide/unpacked.ts': NO_DECISION, 'src/core/brainstorm/orchestrator.ts': NO_DECISION, 'src/core/cycle/decide-datasets.ts': NO_DECISION,
  'src/core/cycle/grounding-decide.ts': NO_DECISION, 'src/core/cycle/triage-decide.ts': NO_DECISION, 'src/core/search/decide-retrieval.ts': NO_DECISION,
  'src/core/search/decide-stage.ts': NO_DECISION, 'src/core/search/hybrid/arms.ts': NO_DECISION, 'src/core/search/llm-intent.ts': NO_DECISION,
  'src/core/think/decide.ts': NO_DECISION, 'src/cli/rust-next/query.ts': NO_DECISION,
  'src/core/content-repair/llm.ts': LATER, 'src/core/cycle/extract-facts.ts': LATER,
  'src/core/connectors/sync.ts': LATER, 'src/core/embed-facts.ts': LATER, 'src/core/embed-stale.ts': LATER, 'src/core/facts/single-prepare.ts': LATER, 'src/core/facts/write-single.ts': LATER,
  'src/core/fence-repair/llm-tail.ts': LATER, 'src/core/fence-repair/llm.ts': LATER,
  'src/core/import-file.ts': 'an image whose vector is stopped is imported by the next sync; one whose text recognition is stopped is saved without it, as at its image limit',
};

test('a catch around a paid model call rethrows, looks at the error, or is listed with what a stop does there', async () => {
  const found = new Map<string, string[]>();
  let calls = 0;
  for await (const file of new Glob('src/**/*.ts').scan(ROOT)) {
    const text = readFileSync(join(ROOT, file), 'utf8');
    if (!/\bai\/|embedding|gateway|decide|transcription/.test(text) || !/\bcatch\b/.test(text)) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const nameOf = (e: ts.Expression) => ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : '';
    const rethrows = (n: ts.Node): boolean => ts.isThrowStatement(n) || (!ts.isFunctionLike(n) && ts.forEachChild(n, c => rethrows(c) || undefined) === true);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && PAID.test(nameOf(node.expression))) {
        calls++;
        for (let child: ts.Node = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
          const handler = ts.isTryStatement(parent) && parent.tryBlock === child ? parent.catchClause?.block
            : ts.isPropertyAccessExpression(parent) && parent.name.text === 'catch' && ts.isCallExpression(parent.parent) ? parent.parent.arguments[0] : undefined;
          if (handler) {
            const body = ts.isArrowFunction(handler) || ts.isFunctionExpression(handler) ? handler.body : handler;
            if (!rethrows(body) && !LOOKS.test(handler.getText())) found.set(file, [...found.get(file) ?? [], `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`]);
            break;
          }
          if (ts.isFunctionLike(parent) && !ts.isArrowFunction(parent)) break;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(calls).toBeGreaterThan(80);
  expect([...found].filter(([file]) => !HANDLED[file]).flatMap(([, places]) => places)).toEqual([]);
  expect(Object.keys(HANDLED).filter(file => !found.has(file))).toEqual([]);
}, 60_000);
