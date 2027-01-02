import { describe, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import postgres from '#postgres';
import { parseJUnit, type TestCase } from '../../scripts/ci-executed-counts.ts';

interface Part { file: string; part: string; name: string }

/** Runs one part in its own process, with a database of its own, and says what became of each of its tests. */
async function run({ file, part, name }: Part, reports: string): Promise<TestCase[]> {
  const { GBRAIN_TEST_COPY_DATABASE_URL: url, GBRAIN_TEST_RECEIPT_DIR: _, GBRAIN_TEST_PERF_RECEIPT_DIR: _p, ...rest } = process.env as Record<string, string>;
  const env: Record<string, string> = { ...rest, GBRAIN_TEST_PART: part };
  const report = join(reports, `${name}.xml`), admin = url ? postgres(url, { max: 1, onnotice: () => {} }) : null;
  const database = name.replaceAll('-', '_');
  try {
    if (admin) {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
      await admin.unsafe(`CREATE DATABASE ${database}`);
      env.GBRAIN_TEST_COPY_DATABASE_URL = Object.assign(new URL(url!), { pathname: `/${database}` }).href;
    }
    const began = Date.now();
    const p = Bun.spawn(['bun', 'test', '--timeout=600000', '--reporter=junit', `--reporter-outfile=${report}`, file], { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    console.log(`== ${name}, ${Math.round((Date.now() - began) / 1000)} seconds\n${out}${err}`);
    const cases = parseJUnit(readFileSync(report, 'utf8'));
    if (!cases.length || (code !== 0 && cases.every(c => c.status !== 'fail'))) throw new Error(`exit ${code} after ${cases.length} tests`);
    return cases;
  } catch (e) {
    return [{ file, test: `${name} runs to its end: ${e instanceof Error ? e.message : e}`, status: 'fail' }];
  } finally {
    if (admin) { await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`); await admin.end(); }
  }
}

/**
 * Runs the tests of these files in several processes at once and registers each of them here with its result, so a report has them all by name. They mostly wait
 * for a program that waits itself. `parts` splits a file that takes its `test` from rust-next-part.ts. The ones that take longest come first.
 * To run one file, or some of its tests, name it: `bun test ./test/helpers/<file> -t '<name>'`.
 */
export async function sideBySide(files: Array<[file: string, parts?: number]>): Promise<void> {
  const reports = mkdtempSync(join(tmpdir(), 'side-'));
  const left: Part[] = files.flatMap(([file, parts = 1]) => Array.from({ length: parts }, (_, n) => ({ file: `./test/helpers/${file}`, part: `${n + 1}/${parts}`, name: `${basename(file, '-engine.ts')}-${n + 1}` })));
  const cases: TestCase[] = [];
  await Promise.all(Array.from({ length: Number(process.env.GBRAIN_TEST_SIDE_BY_SIDE) || availableParallelism() }, async () => {
    for (let next = left.shift(); next; next = left.shift()) cases.push(...await run(next, reports));
  }));
  rmSync(reports, { recursive: true, force: true });
  for (const { test: path, status } of cases) {
    const names = path.split(' > '), name = names.pop()!;
    const register = () => status === 'pass' ? test(name, () => {}) : status === 'fail' ? test(name, () => { throw new Error('Its output is above, where its file ran.'); }) : test.skip(name, () => {});
    names.reduceRight<() => void>((inner, of) => () => { describe(of, inner); }, register)();
  }
}
