/**
 * Agent operator wave H4: upgrade fixtures (docs/designs/AGENT_OPERATOR_WAVE.md,
 * Lane H). What a v0.60.37.0 install already had keeps working after the
 * upgrade, with the outputs, authorization and recovery it relied on:
 *
 * (1) existing scripts: every `--json` document an old script parsed still
 *     parses with every key path, exit code and `error` value it had
 *     (frozen capture: test/fixtures/agent-contract/v0.60.37-json-documents.json),
 *     except the documented renumbers; legacy advice keys stay put.
 * (2) scheduled jobs: cron/autopilot invocations, non-TTY, keep running; the
 *     only flip is the one the behavior table lists (`doctor --remediate`).
 * (3) harness configs: a pre-surface Claude Code registration, a Codex
 *     config.toml registration and a bare-`gbrain` registration answer
 *     initialize + tools/list + recall, and `doctor --only harness_wiring`
 *     reports each (the bare one with the rewire fix).
 * (4) an old thin client (the frozen v0.60.37 parser in
 *     test/fixtures/agent-contract/frozen-thin-client-v0.60.37.ts, over the
 *     same SDK transport it used) against a real new `serve --http`.
 * (5) queued jobs from before the upgrade carry no submit-time authorization
 *     and run under the configured budget (spec A4).
 *
 * (1) and (4) run here, (3) in test/agent-journey-upgrade-harness.serial.test.ts, (2) and (5) in
 * test/agent-journey-upgrade-jobs.serial.test.ts, so each serial file stays well under the pool's per-file wall clock.
 *
 * Spec row → test (existing coverage this file does not duplicate):
 *   legacy `error` values and v1 fields on the goldens, both skew directions → test/thin-client-contract-skew.test.ts
 *   exit-3 enumeration and the published exit table                          → test/exit-codes.test.ts
 *   budget stop 3 → 11 (`embed --stale`, `dream --drain`)                    → test/embed.serial.test.ts, test/embed-exit-code-3037.serial.test.ts,
 *                                                                              test/dream-drain-failure-summary.serial.test.ts
 *   consent table: every gated command non-TTY exits 3 and mutates nothing   → test/consent-table.serial.test.ts (C9)
 *   absolute `serve --surface verbs` Claude registration smoke, live owner   → test/doctor-harness-smoke.test.ts
 *   #5157 pre-cutover jobs (no submission authority) need review first       → test/minions-legacy-journey.test.ts,
 *                                                                              test/e2e/minions-legacy-journey-postgres.test.ts
 *   Postgres parity of the H1 journey                                        → test/e2e/agent-journey-postgres.test.ts
 *   (1) real CLI documents, renumbered exits, legacy keys                    → this file, "(1)"
 *   (2) cron/autopilot non-TTY                                               → agent-journey-upgrade-jobs, "(2)"
 *   (3) pre-surface, Codex and bare-binary registrations                     → agent-journey-upgrade-harness, "(3)"
 *   (4) frozen old client against a live new serve --http                    → this file, "(4)"
 *   (5) pre-upgrade queued paid job under the configured cap                 → agent-journey-upgrade-jobs, "(5)"
 *
 * Keyless PGLite in hermetic HOME = GBRAIN_HOME; real subprocess CLI
 * (`bun --no-env-file src/cli.ts`), real MCP sessions, hard timeouts.
 *
 * Serial: subprocess CLIs and servers over temp PGLite brains.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { DoctorHome } from './helpers/doctor-json-golden.ts';
import { MARKER, changelogSection, childEnv, cleanUp, run, upgradedBrain } from './helpers/agent-journey-upgrade.ts';
import { startServeHttp, type ServeHttp } from './helpers/serve-http.ts';
import { oldReadError, oldUnpack } from './fixtures/agent-contract/frozen-thin-client-v0.60.37.ts';
import { extractToolErrorDetail } from '../src/core/mcp-client.ts';

const FROZEN = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'agent-contract', 'v0.60.37-json-documents.json'), 'utf8')) as {
  commands: Record<string, { exit: number; keys?: string[]; error?: string; json?: false }>;
};
const CHANGELOG = readFileSync(join(import.meta.dir, '..', 'CHANGELOG.md'), 'utf8');

afterAll(cleanUp);

function keyPaths(v: unknown, prefix: string, out: Set<string>): Set<string> {
  if (Array.isArray(v)) { for (const el of v) keyPaths(el, `${prefix}[]`, out); return out; }
  if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.add(`${prefix}.${k}`); keyPaths(x, `${prefix}.${k}`, out); }
  return out;
}

function splitArgs(command: string): string[] {
  const i = command.indexOf(' {');
  return i < 0 ? command.split(' ') : [...command.slice(0, i).split(' '), command.slice(i + 1)];
}

/** Rows of the CHANGELOG "Exit code changes by command" table this file proves on the real CLI. */
const RENUMBERED: Record<string, { now: number; docRow: string }> = {
  'sources remove default --json': { now: 2, docRow: '`gbrain sources remove default` / `gbrain sources archive default`' },
};

describe('(1) existing scripts after the upgrade', () => {
  let h: DoctorHome;
  beforeAll(async () => { h = await upgradedBrain('upgrade-scripts'); }, 180_000);

  test('every --json document a v0.60.37 script parsed: same exit, same error value, every key path still there', async () => {
    const problems: string[] = [];
    for (const [command, old] of Object.entries(FROZEN.commands)) {
      const r = await run(h, splitArgs(command), { GBRAIN_NON_INTERACTIVE: '1' });
      const expectedExit = RENUMBERED[command]?.now ?? old.exit;
      if (r.exitCode !== expectedExit) problems.push(`${command}: exit ${r.exitCode}, a v0.60.37 script expects ${expectedExit}`);
      if (r.json === null) { problems.push(`${command}: stdout is no longer one JSON document: ${r.stdout.slice(0, 200)}`); continue; }
      const now = keyPaths(r.json, '$', new Set());
      const missing = (old.keys ?? []).filter(k => !now.has(k));
      if (missing.length) problems.push(`${command}: lost key paths ${missing.join(', ')}`);
      if (old.error !== undefined && (r.json as { error?: unknown }).error !== old.error) {
        problems.push(`${command}: error ${(r.json as { error?: unknown }).error} (was ${old.error})`);
      }
    }
    expect(problems).toEqual([]);
  }, 300_000);

  test('the renumbered exits are the documented ones, on every lane that reaches them', async () => {
    const changed = changelogSection(CHANGELOG, '#### Exit code changes by command');
    for (const { now, docRow } of Object.values(RENUMBERED)) expect(changed).toContain(`| ${docRow} | 3 | ${now} |`);
    expect(changed).toContain('| `gbrain call` invalid parameters | 1 | 2 |');

    // Managed sources run through the persistence lane; its caller mistakes exit 2 like every other CLI lane.
    for (const args of [['sources', 'remove', 'default'], ['sources', 'archive', 'default'], ['sources', 'remove', 'default', '--json']]) {
      const r = await run(h, args, { GBRAIN_NON_INTERACTIVE: '1' });
      expect(r.exitCode, `${args.join(' ')}: ${r.stderr}`).toBe(2);
      expect(r.stderr).toContain('Error [invalid_params]');
    }
    const call = await run(h, ['call', 'get_page', '{}'], { GBRAIN_NON_INTERACTIVE: '1' });
    expect(call.exitCode).toBe(2);
    expect(call.json).toMatchObject({ error: 'invalid_params', code: 'invalid_params', contract_version: 1 });
    const notFound = await run(h, ['call', 'get_page', JSON.stringify({ slug: 'no-such-page' })], { GBRAIN_NON_INTERACTIVE: '1' });
    expect(notFound.exitCode).toBe(1);
  }, 180_000);

  test('legacy advice keys stay where old scripts read them, next to the v1 fields', async () => {
    const backup = await run(h, ['backup', 'status', '--json']);
    const assets = (backup.json as { assets: Array<Record<string, unknown>> }).assets;
    expect(assets.length).toBeGreaterThan(0);
    for (const asset of assets) expect('fix_argv' in asset).toBe(true);
    // GST-6435: genuine nonexistent slug omits dead --include-deleted retry while keeping legacy error + suggestion keys.
    const err = (await run(h, ['call', 'get_page', JSON.stringify({ slug: 'no-such-page' })])).json as Record<string, any>;
    expect(err).toMatchObject({ error: 'page_not_found', code: 'page_not_found' });
    expect(typeof err.suggestion).toBe('string');
    expect(err.fix).toBeUndefined();
    // Seeded soft-deleted page still emits the legacy pinned --include-deleted fix.argv.
    const seeded = await run(h, ['call', 'put_page', JSON.stringify({ slug: 'tombstone-legacy', content: '---\ntype: note\ntitle: Tombstone Legacy\n---\n\nDeleted note.' })]);
    expect(seeded.exitCode, seeded.stderr).toBe(0);
    const rev = (seeded.json as Record<string, any>).revision;
    const deleted = await run(h, ['call', 'delete_page', JSON.stringify({ slug: 'tombstone-legacy', expected_revision: rev })]);
    expect(deleted.exitCode, deleted.stderr).toBe(0);
    const delErr = (await run(h, ['call', 'get_page', JSON.stringify({ slug: 'tombstone-legacy' })])).json as Record<string, any>;
    expect(delErr).toMatchObject({ error: 'page_not_found', code: 'page_not_found' });
    expect(delErr.fix?.argv).toEqual(['gbrain', 'get', 'tombstone-legacy', '--include-deleted', '--brain', 'host', '--source', 'default']);
  }, 120_000);
});

describe('(4) an old thin client against a real new serve --http', () => {
  let h: DoctorHome;
  let server: ServeHttp | null = null;
  let rw = '';
  let ro = '';

  beforeAll(async () => {
    h = await upgradedBrain('upgrade-thin-client');
    const token = async (name: string, scopes: string) => {
      const r = await run(h, ['auth', 'create', name, '--scopes', scopes]);
      expect(r.exitCode, r.stderr).toBe(0);
      return (r.stdout.match(/gbrain_[a-f0-9]{64}/) ?? [''])[0];
    };
    rw = await token('old-thin-client', 'read,write');
    ro = await token('old-thin-reader', 'read');
    expect(rw && ro).toBeTruthy();
    server = await startServeHttp({ cwd: h.work, env: childEnv(h) });
  }, 180_000);

  afterAll(async () => {
    await server?.stop();
  });

  /** The old client's wire: SDK Client + StreamableHTTP with the bearer it minted. */
  async function oldClient(token: string): Promise<Client> {
    const client = new Client({ name: 'gbrain-thin-client', version: '0.60.37.0' }, { capabilities: {} });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${server!.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    return client;
  }

  test('success bodies: the old content[0]-only parse still gets the result, notice blocks or not', async () => {
    const c = await oldClient(rw);
    try {
      const res = await c.callTool({ name: 'search', arguments: { query: MARKER } }) as { content: Array<{ type: string; text: string }> };
      expect(res.content.length).toBeGreaterThan(1);
      const rows = oldUnpack(res) as Array<{ slug: string }>;
      expect(Array.isArray(rows)).toBe(true);
      expect(rows.map(r => r.slug).sort()).toEqual(['alpha', 'beta', 'gamma']);
    } finally {
      await c.close();
    }
  }, 60_000);

  test('error results: one block, and the old join-all parse reads the v0.60.37 error value and a suggestion', async () => {
    const c = await oldClient(rw);
    const reader = await oldClient(ro);
    try {
      const cases: Array<[Client, string, Record<string, unknown>, string]> = [
        [c, 'get_page', {}, 'invalid_params'],
        [c, 'get_page', { slug: 'no-such-page' }, 'page_not_found'],
        [c, 'no_such_tool', {}, 'unknown_operation'],
        [reader, 'put_page', { slug: 'notes/x', content: 'x' }, 'insufficient_scope'],
      ];
      for (const [client, name, args, oldCode] of cases) {
        const res = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> };
        expect(res.isError, name).toBe(true);
        expect(res.content).toHaveLength(1);
        const old = oldReadError(res);
        expect(old.code, name).toBe(oldCode);
        expect(typeof old.suggestion, name).toBe('string');
      }
      const unknown = await c.callTool({ name: 'no_such_tool', arguments: {} }) as { content: Array<{ text: string }> };
      expect(extractToolErrorDetail(unknown.content[0].text)).toMatchObject({ code: 'unknown_operation', canonical_code: 'unknown_tool' });
      const denied = JSON.parse((await reader.callTool({ name: 'remember', arguments: { fact: 'x' } }) as { content: Array<{ text: string }> }).content[0].text);
      expect(denied).toMatchObject({ error: 'insufficient_scope', code: 'insufficient_scope', your_scopes: ['read'] });
      expect(denied.fix?.argv?.slice(0, 3)).toEqual(['gbrain', 'auth', 'rescope-token']);
    } finally {
      await c.close();
      await reader.close();
    }
  }, 60_000);
});
