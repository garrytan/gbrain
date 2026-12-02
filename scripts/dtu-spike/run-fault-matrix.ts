/**
 * Measurement 1: Head-to-head fault-injection (mutation) matrix.
 *
 * Injects 10 realistic faults (7 external-API / multi-service integration faults
 * + 3 local logic / security / guard faults), one at a time, and runs:
 *   1. Existing mocked / surface unit tests for that area
 *   2. Fast local-guard behavior unit tests
 *   3. New headless twin E2E suite (Google twin + Serve/Embed twin)
 *
 * Restores every mutated file immediately in finally {}.
 * Run: bun run scripts/dtu-spike/run-fault-matrix.ts
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

interface FaultSpec {
  id: string;
  category: 'external_api' | 'local_guard';
  title: string;
  file: string;
  find: string;
  replace: string;
  existingUnitCmd: string[];
  fastGuardUnitCmd: string[];
  headlessTwinE2eCmd: string[];
}

const GOOGLE_MOCK_UNITS = ['bun', 'test', 'test/google-clients.test.ts', 'test/google-source-materialize.test.ts'];
const SERVE_INGEST_UNITS = [
  'bun', 'test',
  'test/serve-http-ingest-legacy.test.ts',
  'test/serve-http-ingest-legacy-key-retry.test.ts',
  'test/serve-http-ingest-member-access.test.ts',
  'test/serve-http-ingest-write-loss.test.ts',
];
const EMBED_MOCK_UNITS = [
  'bun', 'test',
  'test/ai/embed-keyless-base-url.test.ts',
  'test/ai/embedQuery.test.ts',
  'test/ai/embed-env-batch-cap.test.ts',
];
const FAST_GUARD_UNITS = [
  'bun', 'test',
  'test/path-confine.test.ts',
  'test/search/alias-normalize.test.ts',
  'test/secret-scan-share-links.test.ts',
];
const DTU_GOOGLE_E2E = ['bun', 'test', 'test/dtu/google-twin-e2e.test.ts'];
const DTU_SERVE_E2E = ['bun', 'test', 'test/dtu/serve-http-twin-e2e.test.ts'];
const DTU_BOTH_E2E = ['bun', 'test', 'test/dtu/google-twin-e2e.test.ts', 'test/dtu/serve-http-twin-e2e.test.ts'];

const FAULTS: FaultSpec[] = [
  {
    id: 'F1',
    category: 'external_api',
    title: 'OAuth2 token refresh sends JSON instead of RFC 6749 form-urlencoded',
    file: 'src/core/creds/providers/google.ts',
    find: "    headers: { 'content-type': 'application/x-www-form-urlencoded' },\n    body: new URLSearchParams(params).toString(),",
    replace: "    headers: { 'content-type': 'application/json' },\n    body: JSON.stringify(params),",
    existingUnitCmd: GOOGLE_MOCK_UNITS,
    fastGuardUnitCmd: FAST_GUARD_UNITS,
    headlessTwinE2eCmd: DTU_GOOGLE_E2E,
  },
  {
    id: 'F2',
    category: 'external_api',
    title: 'Pagination cursor drop: drainPages returns after page 1 ignoring nextPageToken',
    file: 'src/core/google/google-clients.ts',
    find: '      out.push(...items);\n      if (!nextPageToken) return out;\n      pageToken = nextPageToken;',
    replace: '      out.push(...items);\n      if (!nextPageToken || page >= 0) return out;\n      pageToken = nextPageToken;',
    existingUnitCmd: GOOGLE_MOCK_UNITS,
    fastGuardUnitCmd: FAST_GUARD_UNITS,
    headlessTwinE2eCmd: DTU_GOOGLE_E2E,
  },
  {
    id: 'F3',
    category: 'external_api',
    title: '429 rate-limit retry budget regressed from 6 back to 2 (historical Gmail poison bug)',
    file: 'src/core/google/google-clients.ts',
    find: 'const DEFAULT_RATE_LIMIT_RETRIES = 6;',
    replace: 'const DEFAULT_RATE_LIMIT_RETRIES = 2;',
    existingUnitCmd: GOOGLE_MOCK_UNITS,
    fastGuardUnitCmd: FAST_GUARD_UNITS,
    headlessTwinE2eCmd: DTU_GOOGLE_E2E,
  },
  {
    id: 'F4',
    category: 'external_api',
    title: 'Calendar incremental sync combines syncToken with timeMin/timeMax (HTTP 400 on real Google API)',
    file: 'src/core/google/google-clients.ts',
    find: "        if (opts.syncToken) params.set('syncToken', opts.syncToken);\n        else {\n          if (opts.timeMinIso) params.set('timeMin', opts.timeMinIso);\n          if (opts.timeMaxIso) params.set('timeMax', opts.timeMaxIso);\n        }",
    replace: "        if (opts.syncToken) params.set('syncToken', opts.syncToken);\n        if (opts.timeMinIso) params.set('timeMin', opts.timeMinIso);\n        if (opts.timeMaxIso) params.set('timeMax', opts.timeMaxIso);",
    existingUnitCmd: GOOGLE_MOCK_UNITS,
    fastGuardUnitCmd: FAST_GUARD_UNITS,
    headlessTwinE2eCmd: DTU_GOOGLE_E2E,
  },
  {
    id: 'F5',
    category: 'external_api',
    title: 'Gmail text/calendar bare MIME ignores Content-Type header method= (historical fixture-drift bug)',
    file: 'src/core/google/google-clients.ts',
    find: "      const contentType = partHeader(p, 'Content-Type');\n      const m = CALENDAR_METHOD_RE.exec(contentType) ?? CALENDAR_METHOD_RE.exec(p.mimeType ?? '');",
    replace: "      const m = CALENDAR_METHOD_RE.exec(p.mimeType ?? '');",
    existingUnitCmd: GOOGLE_MOCK_UNITS,
    fastGuardUnitCmd: FAST_GUARD_UNITS,
    headlessTwinE2eCmd: DTU_GOOGLE_E2E,
  },
  {
    id: 'F6',
    category: 'external_api',
    title: 'Hosted serve POST /ingest honors spoofed X-Gbrain-Source-Id header over bound client source',
    file: 'src/commands/serve-http-webhooks.ts',
    find: '  const sourceId = `webhook-${authInfo.clientId}`.slice(0, 256);',
    replace: "  const sourceId = (req.header('x-gbrain-source-id') || `webhook-${authInfo.clientId}`).slice(0, 256);",
    existingUnitCmd: SERVE_INGEST_UNITS,
    fastGuardUnitCmd: FAST_GUARD_UNITS,
    headlessTwinE2eCmd: DTU_SERVE_E2E,
  },
  {
    id: 'F7',
    category: 'external_api',
    title: 'Embedding OPENAI_BASE_URL drops OPENAI_API_KEY and sends unauthenticated Bearer header',
    file: 'src/core/ai/gateway.ts',
    find: "      const apiKey = cfg.env.OPENAI_API_KEY ?? (baseURL ? 'unauthenticated' : undefined);",
    replace: "      const apiKey = baseURL ? 'unauthenticated' : cfg.env.OPENAI_API_KEY;",
    existingUnitCmd: EMBED_MOCK_UNITS,
    fastGuardUnitCmd: FAST_GUARD_UNITS,
    headlessTwinE2eCmd: DTU_SERVE_E2E,
  },
  {
    id: 'L1',
    category: 'local_guard',
    title: 'Local security guard: isPathContained skips realpathSync on child (symlink escape bypass)',
    file: 'src/core/path-confine.ts',
    find: '    resolvedChild = realpathSync(child);',
    replace: '    resolvedChild = resolvePath(child);',
    existingUnitCmd: GOOGLE_MOCK_UNITS,
    fastGuardUnitCmd: FAST_GUARD_UNITS,
    headlessTwinE2eCmd: DTU_BOTH_E2E,
  },
  {
    id: 'L2',
    category: 'local_guard',
    title: 'Local logic: normalizeAlias drops Unicode NFKC folding (full-width aliases silently miss)',
    file: 'src/core/search/alias-normalize.ts',
    find: "    .normalize('NFKC')",
    replace: '    // mutation: NFKC dropped',
    existingUnitCmd: GOOGLE_MOCK_UNITS,
    fastGuardUnitCmd: FAST_GUARD_UNITS,
    headlessTwinE2eCmd: DTU_BOTH_E2E,
  },
  {
    id: 'L3',
    category: 'local_guard',
    title: 'Local security parser (#10915): shareLinkValueForms skips %3d URL-encoded key decoding',
    file: 'src/core/secret-scan-share-links.ts',
    find: "  const decoded = value.replace(/%3d/gi, '=');",
    replace: '  const decoded = value;',
    existingUnitCmd: GOOGLE_MOCK_UNITS,
    fastGuardUnitCmd: FAST_GUARD_UNITS,
    headlessTwinE2eCmd: DTU_BOTH_E2E,
  },
];

interface RunOutcome {
  caught: boolean;
  exitCode: number;
  durationMs: number;
  summary: string;
}

async function runTestCmd(cmd: string[]): Promise<RunOutcome> {
  const t0 = Date.now();
  const proc = Bun.spawn({ cmd, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const durationMs = Date.now() - t0;
  const combined = stdout + '\n' + stderr;
  const failLine = combined.split('\n').find((l) => /\(fail\)|error:/.test(l))?.trim() ?? '';
  const statsLine = combined.split('\n').filter((l) => /\d+ pass|\d+ fail/.test(l)).slice(-2).join(' | ').trim();
  return {
    caught: exitCode !== 0,
    exitCode,
    durationMs,
    summary: exitCode !== 0 ? (failLine || statsLine || `exit ${exitCode}`).slice(0, 140) : (statsLine || 'passed (missed)'),
  };
}

interface MatrixRow {
  id: string;
  category: 'external_api' | 'local_guard';
  title: string;
  file: string;
  existingMockedUnit: RunOutcome;
  fastGuardUnit: RunOutcome;
  headlessTwinE2e: RunOutcome;
}

async function main() {
  const rows: MatrixRow[] = [];
  for (const fault of FAULTS) {
    const orig = readFileSync(fault.file, 'utf-8');
    if (!orig.includes(fault.find)) {
      throw new Error(`Fault ${fault.id}: pattern not found in ${fault.file}`);
    }
    const mutated = orig.replace(fault.find, fault.replace);
    if (mutated === orig) {
      throw new Error(`Fault ${fault.id}: mutation produced no diff in ${fault.file}`);
    }
    console.log(`[fault-matrix] Testing ${fault.id} (${fault.category}): ${fault.title}`);
    writeFileSync(fault.file, mutated, 'utf-8');
    try {
      const existingMockedUnit = await runTestCmd(fault.existingUnitCmd);
      const fastGuardUnit = await runTestCmd(fault.fastGuardUnitCmd);
      const headlessTwinE2e = await runTestCmd(fault.headlessTwinE2eCmd);
      rows.push({
        id: fault.id,
        category: fault.category,
        title: fault.title,
        file: fault.file,
        existingMockedUnit,
        fastGuardUnit,
        headlessTwinE2e,
      });
      console.log(
        `  -> existingUnit=${existingMockedUnit.caught ? 'CAUGHT' : 'MISSED'} (${existingMockedUnit.durationMs}ms)` +
        ` | fastGuard=${fastGuardUnit.caught ? 'CAUGHT' : 'MISSED'} (${fastGuardUnit.durationMs}ms)` +
        ` | twinE2E=${headlessTwinE2e.caught ? 'CAUGHT' : 'MISSED'} (${headlessTwinE2e.durationMs}ms)`,
      );
    } finally {
      writeFileSync(fault.file, orig, 'utf-8');
    }
  }

  const outDir = join(homedir(), '.capy', 'work', 'dtu-artifacts');
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'measurement1-fault-matrix.json');
  writeFileSync(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), rows }, null, 2) + '\n', 'utf-8');

  const ext = rows.filter((r) => r.category === 'external_api');
  const loc = rows.filter((r) => r.category === 'local_guard');
  console.log('\n=== SUMMARY ===');
  console.log(`External-API faults (${ext.length}): existingMockedUnit=${ext.filter((r) => r.existingMockedUnit.caught).length}/${ext.length}, twinE2E=${ext.filter((r) => r.headlessTwinE2e.caught).length}/${ext.length}`);
  console.log(`Local-guard faults  (${loc.length}): fastGuardUnit=${loc.filter((r) => r.fastGuardUnit.caught).length}/${loc.length}, twinE2E=${loc.filter((r) => r.headlessTwinE2e.caught).length}/${loc.length}`);
  console.log(`Saved to ${outPath}`);
}

await main();
