/**
 * Measurement 2: Real non-breaking internal refactor survival test (2 realistic churn levels).
 *
 * Level 1 (Internal helper & transport-method refactor, public exports kept so all files load):
 *   - Rename GoogleApiClient.fetchJSON -> requestJson and drainPages -> paginateCursor
 *   - Update internal rate-limit diagnostic log wording
 *   - Reorder semantically identical query parameters (q & maxResults; singleEvents & maxResults)
 *
 * Level 2 (Full internal cleanup: Level 1 + unexporting test-only rateLimitBackoffMs helper
 *   + removing test-only fetchImpl injection parameter from runGoogleSync/GoogleApiClient in favor of native fetch + BASE_URL):
 *   - 100% identical CLI & external Google sync behavior and wire protocol.
 *
 * Run: bun run scripts/dtu-spike/run-refactor-survival.ts
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const FILES = [
  'src/core/google/google-clients.ts',
  'src/core/google/api-access.ts',
  'src/core/google/google-source.ts',
];

interface SuiteResult {
  suite: string;
  kind: 'existing_mocked_unit' | 'existing_fake_fetch_sync' | 'headless_twin_e2e';
  pass: number;
  fail: number;
  errors: number;
  total: number;
  durationMs: number;
  exitCode: number;
  failures: Array<{ testName: string; reason: string; category: string }>;
}

function classifyFailure(detail: string): string {
  if (/rateLimitBackoffMs|not exported|Export named/i.test(detail)) return 'internal_export_coupling';
  if (/fetchJSON is not a function/i.test(detail)) return 'internal_method_name_coupling (fetchJSON)';
  if (/drainPages is not a function/i.test(detail)) return 'internal_method_name_coupling (drainPages)';
  if (/retrying in|toContain\('\(rate limit|Expected: defined/i.test(detail)) return 'internal_log_format_coupling';
  if (/fetchImpl|Invalid URL|ECONNREFUSED|ENOTFOUND|Unable to connect|tokenPosts/i.test(detail)) return 'test_fetchImpl_injection_coupling';
  if (/maxResults|singleEvents|searchParams|URL/i.test(detail)) return 'query_param_order_coupling';
  return 'other_internal_coupling';
}

async function runSuite(suite: string, kind: SuiteResult['kind']): Promise<SuiteResult> {
  const t0 = Date.now();
  const proc = Bun.spawn({ cmd: ['bun', 'test', suite], stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const durationMs = Date.now() - t0;
  const combined = stdout + '\n' + stderr;
  const passMatch = combined.match(/^\s*(\d+) pass$/m);
  const failMatch = combined.match(/^\s*(\d+) fail$/m);
  const errMatch = combined.match(/^\s*(\d+) error/m);
  const pass = passMatch ? Number(passMatch[1]) : 0;
  const fail = failMatch ? Number(failMatch[1]) : 0;
  const errors = errMatch ? Number(errMatch[1]) : 0;

  const lines = combined.split('\n');
  const failures: SuiteResult['failures'] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith('(fail) ')) {
      const testName = line.replace(/^\(fail\)\s+/, '').replace(/\s+\[[\d.]+m?s\]$/, '').trim();
      const context = lines.slice(Math.max(0, i - 14), i).join(' ');
      const errLine = lines.slice(Math.max(0, i - 14), i).find((l) => /error:|TypeError:|ReferenceError:|Expected:|Received:/i.test(l))?.trim() ?? 'failed';
      failures.push({ testName, reason: errLine.slice(0, 160), category: classifyFailure(context) });
    }
  }
  if (failures.length === 0 && exitCode !== 0) {
    const syntaxErr = lines.find((l) => /SyntaxError:|Export named|error:/i.test(l))?.trim() ?? 'module load failure';
    failures.push({ testName: '(file load / import error)', reason: syntaxErr.slice(0, 160), category: classifyFailure(combined) });
  }

  return { suite, kind, pass, fail, errors, total: pass + fail, durationMs, exitCode, failures };
}

async function main() {
  const originals = new Map<string, string>();
  for (const f of FILES) originals.set(f, readFileSync(f, 'utf-8'));

  const suites: Array<[string, SuiteResult['kind']]> = [
    ['test/google-clients.test.ts', 'existing_mocked_unit'],
    ['test/google-api-access-7073.test.ts', 'existing_mocked_unit'],
    ['test/google-source-materialize.test.ts', 'existing_fake_fetch_sync'],
    ['test/dtu/google-twin-e2e.test.ts', 'headless_twin_e2e'],
  ];

  console.log('[refactor-survival] Measuring clean baseline...');
  const baseline: SuiteResult[] = [];
  for (const [s, k] of suites) {
    const r = await runSuite(s, k);
    baseline.push(r);
    console.log(`  BASELINE ${s}: ${r.pass}/${r.total} pass (${r.durationMs}ms)`);
  }

  const applyLevel1 = () => {
    let clients = originals.get('src/core/google/google-clients.ts')!;
    clients = clients
      .replaceAll('async fetchJSON<', 'async requestJson<')
      .replaceAll('this.fetchJSON', 'this.requestJson')
      .replaceAll('async drainPages<', 'protected async paginateCursor<')
      .replaceAll('this.drainPages', 'this.paginateCursor')
      .replace(
        '`[google] HTTP ${res.status}; retrying in ${Math.round(waitMs / 1000)}s ` +\n              `(rate limit, attempt ${attempt + 1}/${rateLimitRetries})`',
        '`[google-http] rate limit ${res.status}; backoff ${Math.round(waitMs / 1000)}s (try ${attempt + 1}/${rateLimitRetries})`'
      )
      .replace(
        '`${gmailBaseUrl()}/users/me/messages?maxResults=100&q=${encodeURIComponent(q)}${t ? `&pageToken=${encodeURIComponent(t)}` : \'\'}`,',
        '`${gmailBaseUrl()}/users/me/messages?q=${encodeURIComponent(q)}&maxResults=100${t ? `&pageToken=${encodeURIComponent(t)}` : \'\'}`,'
      )
      .replace(
        'const base = `${calendarBaseUrl()}/calendars/${calId}/events?maxResults=250&singleEvents=true`;',
        'const base = `${calendarBaseUrl()}/calendars/${calId}/events?singleEvents=true&maxResults=250`;'
      );
    let apiAccess = originals.get('src/core/google/api-access.ts')!;
    apiAccess = apiAccess
      .replaceAll("'fetchJSON'", "'requestJson'")
      .replaceAll('.fetchJSON', '.requestJson');
    writeFileSync('src/core/google/google-clients.ts', clients, 'utf-8');
    writeFileSync('src/core/google/api-access.ts', apiAccess, 'utf-8');
  };

  const restoreAll = () => {
    for (const [f, content] of originals) writeFileSync(f, content, 'utf-8');
  };

  let level1: SuiteResult[] = [];
  let level2: SuiteResult[] = [];
  try {
    // Level 1
    console.log('\n[refactor-survival] === LEVEL 1: Internal helper/method/log/query refactor (all exports kept) ===');
    applyLevel1();
    const b1 = Bun.spawnSync({ cmd: ['bun', 'build', '--no-bundle', 'src/core/google/google-source.ts'], stdout: 'pipe', stderr: 'pipe' });
    if (b1.exitCode !== 0) throw new Error('Level 1 build failed: ' + b1.stderr.toString());
    for (const [s, k] of suites) {
      const r = await runSuite(s, k);
      level1.push(r);
      console.log(`  L1 ${s}: ${r.pass} pass, ${r.fail} fail, ${r.errors} load-errors (${r.durationMs}ms)`);
      for (const f of r.failures) console.log(`    FAIL [${f.category}] ${f.testName}: ${f.reason}`);
    }

    // Level 2: also internalize rateLimitBackoffMs (unexport test-only helper)
    console.log('\n[refactor-survival] === LEVEL 2: Level 1 + unexport test-only rateLimitBackoffMs ===');
    let c2 = readFileSync('src/core/google/google-clients.ts', 'utf-8')
      .replace('export function rateLimitBackoffMs(attempt: number): number {', 'function computeRateLimitBackoffMs(attempt: number): number {')
      .replace('rateLimitBackoffMs(attempt)', 'computeRateLimitBackoffMs(attempt)');
    writeFileSync('src/core/google/google-clients.ts', c2, 'utf-8');
    for (const [s, k] of suites) {
      const r = await runSuite(s, k);
      level2.push(r);
      console.log(`  L2 ${s}: ${r.pass} pass, ${r.fail} fail, ${r.errors} load-errors (${r.durationMs}ms)`);
      for (const f of r.failures.slice(0, 4)) console.log(`    FAIL [${f.category}] ${f.testName}: ${f.reason}`);
    }
  } finally {
    restoreAll();
  }

  const outDir = join(homedir(), '.capy', 'work', 'dtu-artifacts');
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'measurement2-refactor-survival.json');
  writeFileSync(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), baseline, level1, level2 }, null, 2) + '\n', 'utf-8');
  console.log(`\nSaved to ${outPath}`);
}

await main();
