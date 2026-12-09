/**
 * Wave 1B (GST-5756): CI-enforced strict isolation guard between
 * src/core/usage-ledger/* (local spend/session sidecar) and
 * src/core/telemetry/* (GST-5723 public opt-in OSS telemetry),
 * plus zero BrainEngine / schema.sql / migrations / MCP / git commit-push coupling.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { runCli } from './helpers/cli-spawn.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const TMP_ROOT = mkdtempSync(join(tmpdir(), 'gbrain-usage-iso-'));
afterAll(() => rmSync(TMP_ROOT, { recursive: true, force: true }));

function listTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listTsFiles(full));
    else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) out.push(full);
  }
  return out.sort();
}

function directSpecifiers(filePath: string, opts: { runtimeOnly?: boolean } = {}): string[] {
  const text = readFileSync(filePath, 'utf8');
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
  const specs: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!opts.runtimeOnly || !node.importClause?.isTypeOnly) specs.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!opts.runtimeOnly || !node.isTypeOnly) specs.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const isDynamic = expr.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(expr) && expr.text === 'require');
      if (isDynamic && node.arguments.length > 0 && ts.isStringLiteral(node.arguments[0])) {
        specs.push(node.arguments[0].text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specs;
}

function transitiveRelativeImports(entryFiles: string[], opts: { runtimeOnly?: boolean } = {}): Set<string> {
  const visited = new Set<string>();
  const queue = [...entryFiles];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    const relCur = relative(REPO_ROOT, cur);
    if (visited.has(relCur)) continue;
    visited.add(relCur);
    for (const spec of directSpecifiers(cur, opts)) {
      if (!spec.startsWith('.')) continue;
      let target = resolve(dirname(cur), spec);
      if (!existsSync(target) && existsSync(`${target}.ts`)) target = `${target}.ts`;
      if (existsSync(target) && statSync(target).isFile()) {
        queue.push(target);
      }
    }
  }
  return visited;
}

function readTree(dir: string): string {
  if (!existsSync(dir)) return '';
  let out = '';
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    out += `${name}\n`;
    out += statSync(full).isDirectory() ? readTree(full) : readFileSync(full, 'utf8');
  }
  return out;
}

describe('Wave 1B strict telemetry & engine isolation guard', () => {
  test('zero imports in either direction between src/core/usage-ledger/* and src/core/telemetry/*', () => {
    const usageLedgerFiles = listTsFiles(join(REPO_ROOT, 'src/core/usage-ledger'));
    const telemetryFiles = listTsFiles(join(REPO_ROOT, 'src/core/telemetry'));
    expect(usageLedgerFiles.length).toBeGreaterThan(0);
    expect(telemetryFiles.length).toBeGreaterThan(0);

    const usageSurface = [
      ...usageLedgerFiles,
      join(REPO_ROOT, 'src/commands/usage.ts'),
      join(REPO_ROOT, 'src/commands/serve-http-usage.ts'),
    ].filter(existsSync);
    expect(usageSurface.length).toBeGreaterThanOrEqual(usageLedgerFiles.length + 2);
    // Thin CLI dispatch shim must also have zero direct telemetry imports.
    const cliShimSpecs = directSpecifiers(join(REPO_ROOT, 'src/cli/commands/usage.ts'));
    expect(cliShimSpecs.filter(s => s.includes('telemetry'))).toEqual([]);

    // Zero direct or transitive (including type-only) imports from usage-ledger surface to telemetry.
    const reachedFromUsage = transitiveRelativeImports(usageSurface);
    const telemetryHits = [...reachedFromUsage].filter(p => p.startsWith('src/core/telemetry/'));
    expect(telemetryHits).toEqual([]);

    // Zero direct (including type-only) imports from telemetry to usage-ledger, and zero runtime transitive imports.
    for (const tf of telemetryFiles) {
      const direct = directSpecifiers(tf);
      expect(direct.filter(s => s.includes('usage-ledger') || s.includes('commands/usage'))).toEqual([]);
    }
    const reachedFromTelemetry = transitiveRelativeImports(telemetryFiles, { runtimeOnly: true });
    const usageHits = [...reachedFromTelemetry].filter(p => p.startsWith('src/core/usage-ledger/') || p === 'src/commands/usage.ts');
    expect(usageHits).toEqual([]);
  });

  test('src/core/usage-ledger/* has zero BrainEngine, migrations, Rust store, MCP, or git commit-push dependencies', () => {
    const usageLedgerFiles = listTsFiles(join(REPO_ROOT, 'src/core/usage-ledger'));
    expect(usageLedgerFiles.length).toBeGreaterThan(0);
    const reached = [...transitiveRelativeImports(usageLedgerFiles)];

    const forbiddenPrefixes = [
      'src/core/engine.ts',
      'src/core/pglite-engine.ts',
      'src/core/postgres-engine.ts',
      'src/core/rust-engine/',
      'src/core/schema-migrations/',
      'src/schema',
      'src/mcp/',
      'src/core/git/',
    ];
    const violations = reached.filter(p => forbiddenPrefixes.some(pre => p === pre || p.startsWith(pre)));
    expect(violations).toEqual([]);

    // Conversely, MCP, operations, and git commit-push never import usage-ledger
    const guardedCallers = [
      join(REPO_ROOT, 'src/core/operations.ts'),
      join(REPO_ROOT, 'src/core/git/commit-push.ts'),
      join(REPO_ROOT, 'src/commands/git.ts'),
      ...listTsFiles(join(REPO_ROOT, 'src/mcp')),
    ].filter(existsSync);
    for (const file of guardedCallers) {
      const specs = directSpecifiers(file);
      const bad = specs.filter(s => s.includes('usage-ledger'));
      expect(bad, `${relative(REPO_ROOT, file)} must not import usage-ledger`).toEqual([]);
    }
  });

  test('runtime zero-leakage: local spend/session/model rows never leak into public telemetry files or batches', async () => {
    const home = join(TMP_ROOT, 'leak-check');
    mkdirSync(home, { recursive: true });
    const canarySession = 'canary-usage-sess-7741';
    const canaryModel = 'canary-private-model-7741';
    const canaryError = 'canary-err-7741';

    const enable = await runCli(['telemetry', 'community', '--json'], { home });
    expect(enable.exitCode).toBe(0);

    const eventsFile = join(TMP_ROOT, 'canary-events.ndjson');
    const nowTs = Date.now();
    const canarySessRef = `agent:main:ghome:direct:${canarySession}`;
    const canaryRunRef = 'openclaw:canary-run-1';
    writeFileSync(
      eventsFile,
      [
        JSON.stringify({
          contract_version: 'v1',
          record_type: 'usage_event',
          event_id: 'oc:canary:usage_events:1',
          source_db_id: 'canary-db',
          source_row_id: 1,
          timestamp_ms: nowTs,
          harness: 'openclaw',
          client: 'ghome',
          agent_id: 'canary-agent-7741',
          session_id: canarySession,
          session_key: canarySessRef,
          run_id: 'canary-run-1',
          run_key: canaryRunRef,
          provider: 'custom',
          model: canaryModel,
          resolved_ref: `custom/${canaryModel}`,
          harness_id: 'openclaw',
          input_tokens: 9999,
          output_tokens: 1111,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          total_tokens: 11110,
          cache_status: 'measured',
          prompt_prefix_hash: null,
        }),
        JSON.stringify({
          contract_version: 'v1',
          record_type: 'agent_run',
          run_key: canaryRunRef,
          harness: 'openclaw',
          client: 'ghome',
          agent_id: 'canary-agent-7741',
          session_key: canarySessRef,
          trigger_kind: 'chat',
          status: 'failed',
          started_at_ms: nowTs - 1000,
          ended_at_ms: nowTs,
          duration_ms: 1000,
          error_code: canaryError,
          input_tokens: 9999,
          output_tokens: 1111,
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    expect((await runCli(['usage', 'ingest', '--file', eventsFile, '--json', '--contract', 'v1'], { home })).exitCode).toBe(0);
    expect((await runCli(['usage', 'summary', '--json', '--contract', 'v1'], { home })).exitCode).toBe(0);
    expect((await runCli(['usage', 'sessions', '--json', '--contract', 'v1'], { home })).exitCode).toBe(0);
    expect((await runCli(['usage', 'runs', '--json', '--contract', 'v1'], { home })).exitCode).toBe(0);
    expect((await runCli(['usage', 'status', '--json', '--contract', 'v1'], { home })).exitCode).toBe(0);

    const show = await runCli(['telemetry', 'show', '--json'], { home });
    expect(show.exitCode).toBe(0);
    const telemetryPayload = show.stdout + '\n' + readTree(join(home, '.gbrain', 'telemetry'));

    for (const canary of [canarySession, canaryModel, canaryError, 'canary-agent-7741', 'usage.sqlite', '"usage":']) {
      expect(telemetryPayload).not.toContain(canary);
    }
  });
});
