#!/usr/bin/env bun
/**
 * Read the result files of one mutant audit run and write the report.
 *
 *   bun scripts/rust-mutants/summary.ts --dir DIR [--out DIR] [--ids M02,M12]
 *
 * DIR holds result-baseline.json and one result-M<nn>.json per mutant (the merged artifacts of the
 * workflow's jobs). Writes summary.md and summary.json to --out (default DIR), appends the markdown to
 * $GITHUB_STEP_SUMMARY, and writes `headline` and `broken` to $GITHUB_OUTPUT when those are set.
 *
 * Exit 0 for every mutant outcome, survivors, stale and error ones included. Exit 1 only when the audit
 * could not run at all (no usable baseline), so the workflow shows red only when it is itself broken.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type BaselineResult, type MutantResult, loadCatalog, renderSummary, selectMutants, summarize } from './lib.ts';

const root = resolve(import.meta.dir, '../..');
const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? undefined : args[at + 1];
};
const dir = resolve(flag('dir') ?? '.');
const out = resolve(flag('out') ?? dir);

function readJson<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

const full = loadCatalog(root);
const catalog = { ...full, mutants: selectMutants(full, flag('ids')) };
const results = new Map<string, MutantResult>();
for (const mutant of catalog.mutants) {
  const result = readJson<MutantResult>(join(dir, `result-${mutant.id}.json`));
  if (result?.id === mutant.id) results.set(mutant.id, result);
}
const baseline = readJson<BaselineResult>(join(dir, 'result-baseline.json'));
const summary = summarize(catalog, results, baseline);
const markdown = renderSummary(catalog, summary, results);

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'summary.md'), `${markdown}\n`);
writeFileSync(
  join(out, 'summary.json'),
  `${JSON.stringify({ ...summary, results: Object.fromEntries(results) }, null, 2)}\n`,
);
console.log(markdown);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `headline=${summary.headline}\nbroken=${summary.broken}\n`);
process.exit(summary.broken ? 1 : 0);
