/**
 * GST-6681 Stage 1 tests: non-breaking deprecation notices, error/notice
 * registry contracts, suppression (--quiet, persisted mutes, notice-ledger
 * deduplication), stdout purity, negative silent controls, and full offline
 * parsing + grant-resolution verification of every copy-paste command in
 * docs/guides/subagent-migration.md.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { CODES, NOTICE_CODES } from '../src/core/error-registry.ts';
import { codeEntry } from '../src/core/error-catalogue.ts';
import {
  SUBAGENT_MIGRATION_DOC_DEPRECATED,
  SUBAGENT_MIGRATION_DOC_RETIRED,
  SUBAGENT_RUNNER_DEPRECATED_CODE,
  SUBAGENT_RUNNER_DEPRECATED_MESSAGE,
  SUBAGENT_RUNNER_REMOVAL_POLICY,
  SUBAGENT_RUNNER_RETIRED_CODE,
  isDeprecatedSubagentJobName,
  isInternalSubagentJob,
  noteSubagentRunnerDeprecated,
  resetSubagentDeprecationNoticeForTests,
  shouldWarnOnAuthGrant,
  shouldWarnOnWorkerClaim,
  subagentRunnerDeprecatedNotice,
} from '../src/core/minions/subagent-deprecation.ts';
import { NoticeLedger, setNoticeMuted } from '../src/core/notice-ledger.ts';
import { getCliOptions, setCliOptions } from '../src/core/cli-options.ts';
import { loadPluginsFromEnv } from '../src/core/minions/plugin-loader.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { verifyHarnessConnection, type VerificationPeer } from '../src/core/harness/verify.ts';
import { parseMcpGrant } from '../src/commands/mcp.ts';
import { provisionHarnessGrant } from '../src/commands/mcp-provision.ts';
import { parseRegisterClientArgs, registerScopedClient } from '../src/commands/auth.ts';
import { takeBindingFlags } from '../src/commands/auth-binding.ts';
import { parseAgentRegisterArgs, resolvePreset } from '../src/commands/agent-register.ts';
import { runAgent, runAgentRun } from '../src/commands/agent.ts';
import { registerBuiltinHandlers } from '../src/commands/jobs.ts';
import { parseClientRescopeArgs } from '../src/core/grants/cli.ts';
import { readClientGrant, rescopeClientGrant, resolveGrantProfile } from '../src/core/grants/service.ts';
import { runJobsSubmit } from '../src/commands/jobs/submit.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { runMcp } from '../src/commands/mcp.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { withEnv } from './helpers/with-env.ts';

const ROOT = join(import.meta.dir, '..');

function captureStreams<T>(fn: () => Promise<T> | T): Promise<{ result: T; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  const origLog = console.log;
  const origErrLog = console.error;
  (process.stdout.write as unknown) = (chunk: string | Uint8Array) => {
    stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  };
  (process.stderr.write as unknown) = (chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  };
  console.log = (...args: unknown[]) => { stdout += `${args.map(String).join(' ')}\n`; };
  console.error = (...args: unknown[]) => { stderr += `${args.map(String).join(' ')}\n`; };
  return Promise.resolve()
    .then(fn)
    .then((result) => ({ result, stdout, stderr }))
    .finally(() => {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
      console.log = origLog;
      console.error = origErrLog;
    });
}

function splitShellCommand(block: string): string[] {
  const joined = block.replace(/\\\r?\n/g, ' ');
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < joined.length; i++) {
    const ch = joined[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur.length > 0) { tokens.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

function extractBashCommands(markdown: string): string[][] {
  const out: string[][] = [];
  for (const [, body] of markdown.matchAll(/```bash\r?\n([\s\S]*?)```/g)) {
    const lines = body!.split(/\r?\n/);
    let buf = '';
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.endsWith('\\')) {
        buf += `${line.slice(0, -1)} `;
        continue;
      }
      buf += line;
      const tokens = splitShellCommand(buf);
      if (tokens[0] === 'gbrain') out.push(tokens);
      buf = '';
    }
  }
  return out;
}

describe('GST-6681 Stage 1: error & notice registry contracts', () => {
  test('subagent_runner_deprecated is registered in BOTH CODES and NOTICE_CODES with no hardcoded removal date', () => {
    expect(CODES[SUBAGENT_RUNNER_DEPRECATED_CODE]).toBeDefined();
    expect(NOTICE_CODES[SUBAGENT_RUNNER_DEPRECATED_CODE]).toBeDefined();
    expect(NOTICE_CODES[SUBAGENT_RUNNER_DEPRECATED_CODE].kind).toBe('coaching');
    const entry = codeEntry(SUBAGENT_RUNNER_DEPRECATED_CODE)!;
    expect(entry.exit).toBe(0);
    expect(entry.docs).toBe(SUBAGENT_MIGRATION_DOC_DEPRECATED);
    expect(entry.summary).toContain(SUBAGENT_RUNNER_REMOVAL_POLICY);
    expect(entry.summary).not.toMatch(/202[6-9]-\d{2}-\d{2}/);
    expect(SUBAGENT_RUNNER_DEPRECATED_MESSAGE).toContain(SUBAGENT_RUNNER_REMOVAL_POLICY);
    expect(SUBAGENT_RUNNER_DEPRECATED_MESSAGE).not.toMatch(/202[6-9]-\d{2}-\d{2}/);
    expect(entry.fix?.argv).toEqual(['gbrain', 'doctor', '--only', 'subagent_runner_migration', '--json']);
  });

  test('subagent_runner_retired is registered in CODES with exit 1, non-retryable, migration anchor, and grant fix', () => {
    const entry = codeEntry(SUBAGENT_RUNNER_RETIRED_CODE)!;
    expect(entry).toBeDefined();
    expect(entry.class).toBe('caller');
    expect(entry.exit).toBe(1);
    expect(entry.retryable).toBe(false);
    expect(entry.docs).toBe(SUBAGENT_MIGRATION_DOC_RETIRED);
    expect(entry.fix?.argv?.slice(0, 3)).toEqual(['gbrain', 'mcp', 'grant']);
    expect(entry.fix?.verify?.argv).toEqual(['gbrain', 'auth', 'clients', '--json']);
  });

  test('subagentRunnerDeprecatedNotice builds a muteable coaching notice with doc anchor', () => {
    const n = subagentRunnerDeprecatedNotice();
    expect(n.code).toBe(SUBAGENT_RUNNER_DEPRECATED_CODE);
    expect(n.kind).toBe('coaching');
    expect(n.fix?.docs).toBe(SUBAGENT_MIGRATION_DOC_DEPRECATED);
  });
});

describe('GST-6681 Stage 1: notice helper suppression, deduplication, and predicate controls', () => {
  let sandbox: string;
  let home: string;

  beforeAll(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'gbrain-stage1-helper-'));
    home = join(sandbox, 'home');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
  });

  afterAll(() => {
    setCliOptions({ ...getCliOptions(), quiet: false });
    rmSync(sandbox, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetSubagentDeprecationNoticeForTests();
    setCliOptions({ ...getCliOptions(), quiet: false });
  });

  test('emits once per ledger on stderr and deduplicates repeat calls', () => {
    const lines: string[] = [];
    const ledger = new NoticeLedger();
    expect(noteSubagentRunnerDeprecated('agent-run', { ledger, muted: new Set(), quiet: false, write: (l) => lines.push(l) })).toBe(true);
    expect(noteSubagentRunnerDeprecated('jobs-submit', { ledger, muted: new Set(), quiet: false, write: (l) => lines.push(l) })).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('[gbrain notice subagent_runner_deprecated]');
  });

  test('global --quiet silences stderr deprecation notice', () => {
    const lines: string[] = [];
    setCliOptions({ ...getCliOptions(), quiet: true });
    expect(noteSubagentRunnerDeprecated('agent-run', { ledger: new NoticeLedger(), muted: new Set(), write: (l) => lines.push(l) })).toBe(false);
    expect(lines).toEqual([]);
  });

  test('persisted mute (`gbrain notices mute subagent_runner_deprecated`) silences CLI notice', async () => {
    await withEnv({ GBRAIN_HOME: home }, () => {
      setNoticeMuted(SUBAGENT_RUNNER_DEPRECATED_CODE, true);
      const lines: string[] = [];
      expect(noteSubagentRunnerDeprecated('agent-run', { ledger: new NoticeLedger(), quiet: false, write: (l) => lines.push(l) })).toBe(false);
      expect(lines).toEqual([]);
    });
  });

  test('worker claim and internal job exclusions keep Dream, book-mirror, shell, and housekeeping silent', () => {
    expect(isDeprecatedSubagentJobName('subagent')).toBe(true);
    expect(isDeprecatedSubagentJobName('subagent_aggregator')).toBe(true);
    expect(isDeprecatedSubagentJobName('shell')).toBe(false);
    expect(isDeprecatedSubagentJobName('sync')).toBe(false);
    expect(isDeprecatedSubagentJobName('embed')).toBe(false);

    // Public subagent jobs warn
    expect(shouldWarnOnWorkerClaim({ name: 'subagent', queue: 'default' })).toBe(true);
    expect(shouldWarnOnWorkerClaim({ name: 'subagent_aggregator', queue: 'custom-q' })).toBe(true);

    // Internal Dream and book-mirror jobs stay silent across active & released keys
    expect(isInternalSubagentJob({ queue: 'dream-inline-1234' })).toBe(true);
    expect(shouldWarnOnWorkerClaim({ name: 'subagent', queue: 'dream-inline-1234' })).toBe(false);
    expect(shouldWarnOnWorkerClaim({ name: 'subagent', queue: 'default', idempotency_key: 'dream:synth-v2:abc' })).toBe(false);
    expect(shouldWarnOnWorkerClaim({ name: 'subagent', queue: 'default', idempotency_key: 'book-mirror:ch-01' })).toBe(false);
    expect(shouldWarnOnWorkerClaim({ name: 'subagent', queue: 'default', data: { __released_idempotency_key: 'dream:old' } })).toBe(false);
    expect(shouldWarnOnWorkerClaim({ name: 'subagent', queue: 'default', data: { __released_idempotency_key: 'book-mirror:old' } })).toBe(false);
    expect(shouldWarnOnWorkerClaim({ name: 'shell', queue: 'default' })).toBe(false);
    expect(shouldWarnOnWorkerClaim({ name: 'sync', queue: 'default' })).toBe(false);
  });

  test('auth/mcp grant predicate warns on agent scope & delegation flags, stays silent on direct write grants', () => {
    expect(shouldWarnOnAuthGrant({ scopes: 'read write agent' })).toBe(true);
    expect(shouldWarnOnAuthGrant({ scopes: 'read,agent' })).toBe(true);
    expect(shouldWarnOnAuthGrant({ profile: 'delegating-agent' })).toBe(true);
    expect(shouldWarnOnAuthGrant({ profile: 'full' })).toBe(true);
    expect(shouldWarnOnAuthGrant({ boundTools: ['search'] })).toBe(true);
    expect(shouldWarnOnAuthGrant({ boundSourceId: 'default' })).toBe(true);
    expect(shouldWarnOnAuthGrant({ boundBrainId: 'brain-1' })).toBe(true);
    expect(shouldWarnOnAuthGrant({ delegatedSlugPrefixes: ['notes/'] })).toBe(true);
    expect(shouldWarnOnAuthGrant({ delegatedNamespace: 'prefixes' })).toBe(true);
    expect(shouldWarnOnAuthGrant({ boundMaxConcurrent: 2 })).toBe(true);
    expect(shouldWarnOnAuthGrant({ budgetUsdPerDay: '5.00' })).toBe(true);
    // Clearing a daily budget back to unlimited (null) during cutover stays silent
    expect(shouldWarnOnAuthGrant({ budgetUsdPerDay: null })).toBe(false);

    // Negative silent controls
    expect(shouldWarnOnAuthGrant({ scopes: 'read write' })).toBe(false);
    expect(shouldWarnOnAuthGrant({ scopes: 'read write admin' })).toBe(false);
    expect(shouldWarnOnAuthGrant({ profile: 'coding-agent' })).toBe(false);
    expect(shouldWarnOnAuthGrant({ profile: 'memory-writer' })).toBe(false);
    expect(shouldWarnOnAuthGrant({ profile: 'memory-reader' })).toBe(false);
    expect(shouldWarnOnAuthGrant({})).toBe(false);
  });
});

describe('GST-6681 Stage 1: live CLI, plugin-loader, MCP, verify, and migration-doc resolution seams', () => {
  let sandbox: string;
  let home: string;
  let engine: PGLiteEngine;
  let agentAuth: AuthInfo;

  beforeAll(async () => {
    sandbox = mkdtempSync(join(tmpdir(), 'gbrain-stage1-seams-'));
    home = join(sandbox, 'home');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    mkdirSync(join(sandbox, 'my-workspace'), { recursive: true });
    await withEnv({ GBRAIN_HOME: home }, async () => {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
      const q = new MinionQueue(engine);
      await q.ensureSchema();
      await engine.executeRaw(
        `INSERT INTO sources (id, name, local_path, archived) VALUES ('my-workspace', 'my-workspace', $1, false) ON CONFLICT (id) DO NOTHING`,
        [join(sandbox, 'my-workspace')],
      );
      const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      const reg = await provider.registerClientManual('stage1-agent-client', ['client_credentials'], 'read write', [], 'default');
      await engine.executeRaw(
        "UPDATE oauth_clients SET scope = 'read write agent', bound_tools = $2, bound_source_id = 'default', federated_read = ARRAY['default'], delegated_namespace = 'job', delegated_slug_prefixes = NULL, bound_max_concurrent = 10 WHERE client_id = $1",
        [reg.clientId, ['search']],
      );
      agentAuth = await provider.verifyAccessToken((await provider.exchangeClientCredentials(reg.clientId, reg.clientSecret!)).access_token) as unknown as AuthInfo;
    });
  }, 120_000);

  afterAll(async () => {
    setCliOptions({ ...getCliOptions(), quiet: false });
    await engine.disconnect();
    rmSync(sandbox, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetSubagentDeprecationNoticeForTests();
    setCliOptions({ ...getCliOptions(), quiet: false });
  });

  test('gbrain agent run (--detach and --fanout-manifest) warns on stderr while stdout stays numeric job id only', async () => {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const single = await captureStreams(() => runAgentRun(engine, ['--detach', 'Summarize notes']));
      expect(single.stderr).toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);
      expect(single.stdout.trim()).toMatch(/^\d+$/);

      resetSubagentDeprecationNoticeForTests();
      const manifestPath = join(sandbox, 'fanout.json');
      writeFileSync(manifestPath, JSON.stringify([{ prompt: 'Task A' }, { prompt: 'Task B' }]));
      const fanout = await captureStreams(() => runAgentRun(engine, ['--fanout-manifest', manifestPath, '--detach']));
      expect(fanout.stderr).toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);
      expect(fanout.stdout.trim()).toMatch(/^\d+$/);
    });
  });

  test('gbrain jobs submit warns on subagent & subagent_aggregator, stays silent on shell & housekeeping & dream/book-mirror', async () => {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const queue = new MinionQueue(engine);
      const subRun = await captureStreams(() =>
        runJobsSubmit({ args: ['submit', 'subagent', '--params', '{"prompt":"hi"}', '--dry-run'], engine, engineOrNull: engine, queue }),
      );
      expect(subRun.stderr).toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);
      expect(subRun.stdout).toContain('[DRY RUN] Would submit job:');

      resetSubagentDeprecationNoticeForTests();
      const aggRun = await captureStreams(() =>
        runJobsSubmit({ args: ['submit', 'subagent_aggregator', '--params', '{"children_ids":[]}', '--dry-run'], engine, engineOrNull: engine, queue }),
      );
      expect(aggRun.stderr).toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);

      // Negative silent controls
      for (const args of [
        ['submit', 'shell', '--params', '{"cmd":"echo ok","cwd":"/tmp"}', '--dry-run'],
        ['submit', 'sync', '--dry-run'],
        ['submit', 'lint', '--dry-run'],
        ['submit', 'subagent', '--queue', 'dream-inline-99', '--dry-run'],
        ['submit', 'subagent', '--idempotency-key', 'dream:synth-v2:1', '--dry-run'],
        ['submit', 'subagent', '--idempotency-key', 'book-mirror:ch1', '--dry-run'],
      ]) {
        resetSubagentDeprecationNoticeForTests();
        const silent = await captureStreams(() => runJobsSubmit({ args, engine, engineOrNull: engine, queue }));
        expect(silent.stderr).not.toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);
      }
    });
  });

  test('plugin-loader warns ONLY when a plugin has subagents.length > 0 (skillpack-only and doctor mode stay silent)', async () => {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const skillOnlyDir = join(sandbox, 'plugin-skillpack-only');
      mkdirSync(skillOnlyDir, { recursive: true });
      writeFileSync(join(skillOnlyDir, 'gbrain.plugin.json'), JSON.stringify({ name: 'skillpack-only', version: '1.0.0', plugin_version: 'gbrain-plugin-v1' }));

      const subagentDir = join(sandbox, 'plugin-with-subagent');
      mkdirSync(join(subagentDir, 'subagents'), { recursive: true });
      writeFileSync(join(subagentDir, 'gbrain.plugin.json'), JSON.stringify({ name: 'subagent-pack', version: '1.0.0', plugin_version: 'gbrain-plugin-v1' }));
      writeFileSync(join(subagentDir, 'subagents', 'helper.md'), '---\nname: helper\n---\nHelp.');

      // Skillpack-only -> silent
      const s1 = await captureStreams(() => loadPluginsFromEnv({ envPath: skillOnlyDir }));
      expect(s1.result.plugins).toHaveLength(1);
      expect(s1.result.plugins[0]!.subagents).toHaveLength(0);
      expect(s1.stderr).not.toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);

      // Markdown subagent plugin -> warns once
      resetSubagentDeprecationNoticeForTests();
      const s2 = await captureStreams(() => loadPluginsFromEnv({ envPath: subagentDir }));
      expect(s2.result.plugins[0]!.subagents).toHaveLength(1);
      expect(s2.stderr).toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);

      // Doctor path (emitDeprecationNotice: false) -> silent
      resetSubagentDeprecationNoticeForTests();
      const s3 = await captureStreams(() => loadPluginsFromEnv({ envPath: subagentDir, emitDeprecationNotice: false }));
      expect(s3.result.plugins[0]!.subagents).toHaveLength(1);
      expect(s3.stderr).not.toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);
    });
  });

  test('MCP submit_agent emits session-deduped muteable notice while get_agent_job stays silent', async () => {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const ledger = new NoticeLedger();
      const httpOpts = { remote: true as const, transport: 'http' as const, sourceId: 'default', auth: agentAuth, noticeLedger: ledger };
      const first = await dispatchToolCall(engine, 'submit_agent', { prompt: 'Summarize example notes', allowed_tools: ['search'] }, httpOpts);
      expect(first.isError).toBeFalsy();
      const firstCodes = ((first._meta?.gbrain_notices as Array<{ code: string }> | undefined) ?? []).map(n => n.code);
      expect(firstCodes).toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);
      const submitted = JSON.parse(first.content[0]!.text) as { id: number };
      expect(typeof submitted.id).toBe('number');

      // Second submit_agent in same session dedupes
      const second = await dispatchToolCall(engine, 'submit_agent', { prompt: 'Second prompt', allowed_tools: ['search'] }, httpOpts);
      expect(second.isError).toBeFalsy();
      const secondCodes = ((second._meta?.gbrain_notices as Array<{ code: string }> | undefined) ?? []).map(n => n.code);
      expect(secondCodes).not.toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);

      // get_agent_job stays silent even on a fresh ledger
      const polled = await dispatchToolCall(engine, 'get_agent_job', { id: submitted.id }, { ...httpOpts, noticeLedger: new NoticeLedger() });
      expect(polled.isError).toBeFalsy();
      const polledCodes = ((polled._meta?.gbrain_notices as Array<{ code: string }> | undefined) ?? []).map(n => n.code);
      expect(polledCodes).not.toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);

      // mute_notice silences future sessions for this principal
      const muted = await dispatchToolCall(engine, 'mute_notice', { code: SUBAGENT_RUNNER_DEPRECATED_CODE }, { ...httpOpts, noticeLedger: new NoticeLedger() });
      expect(muted.isError).toBeFalsy();
      const afterMute = await dispatchToolCall(engine, 'submit_agent', { prompt: 'Third prompt', allowed_tools: ['search'] }, { ...httpOpts, noticeLedger: new NoticeLedger() });
      expect(afterMute.isError).toBeFalsy();
      const afterMuteCodes = ((afterMute._meta?.gbrain_notices as Array<{ code: string }> | undefined) ?? []).map(n => n.code);
      expect(afterMuteCodes).not.toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);
    });
  });

  test('verifyHarnessConnection warns ONLY when delegate: true (silent otherwise)', async () => {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const mockPeer: VerificationPeer = {
        connect: async () => {},
        readCapabilities: async () => ({
          transport: 'oauth',
          client_id: 'cli-verify-1',
          scopes: ['read'],
          profile: 'memory-reader',
        }),
        call: async () => ({ results: [] }),
        close: async () => {},
      };
      const creds = {
        version: 1 as const,
        client_id: 'cli-verify-1',
        client_secret: 'sec',
        harness: 'generic',
        issuer_url: 'https://your-brain-host.example',
        mcp_url: 'https://your-brain-host.example/mcp',
        profile: 'memory-reader' as const,
      };

      const plain = await captureStreams(() => verifyHarnessConnection(creds, { delegate: false, peer: mockPeer }));
      expect(plain.stderr).not.toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);

      resetSubagentDeprecationNoticeForTests();
      const delegated = await captureStreams(() => verifyHarnessConnection(creds, { delegate: true, peer: mockPeer }));
      expect(delegated.stderr).toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);
    });
  });

  test('every copy-paste migration command in docs/guides/subagent-migration.md parses AND resolves cleanly offline', async () => {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const docPath = join(ROOT, 'docs/guides/subagent-migration.md');
      const markdown = readFileSync(docPath, 'utf8');
      expect(markdown).toContain('<a id="subagent_runner_deprecated"></a>');
      expect(markdown).toContain('<a id="subagent_runner_retired"></a>');
      expect(markdown).toContain('AGENTRUN_TELEMETRY=0');
      expect(markdown).not.toContain('gbrain agent logs <id> --json');
      const commandsCheck = extractBashCommands(markdown);
      expect(commandsCheck.some(c => c[1] === 'jobs' && c[2] === 'resume')).toBe(false);

      const commands = extractBashCommands(markdown);
      const mcpGrantCmds = commands.filter(c => c[1] === 'mcp' && c[2] === 'grant' && !c.some(t => t.includes('<')));
      const authRegCmds = commands.filter(c => c[1] === 'auth' && c[2] === 'register-client' && !c.some(t => t.includes('<')));
      const agentRegCmds = commands.filter(c => c[1] === 'agent' && c[2] === 'register' && !c.some(t => t.includes('<')));
      const authRescopeCmds = commands.filter(c => c[1] === 'auth' && c[2] === 'rescope');

      expect(mcpGrantCmds.length).toBeGreaterThanOrEqual(3);
      expect(authRegCmds.length).toBeGreaterThanOrEqual(1);
      expect(agentRegCmds.length).toBeGreaterThanOrEqual(1);
      expect(authRescopeCmds.length).toBeGreaterThanOrEqual(1);

      // 1. Resolve every `gbrain mcp grant` example in dry-run mode against real PGLite
      let sawSingleWorkspace = false;
      let sawMultiSource = false;
      for (const cmd of mcpGrantCmds) {
        const argv = cmd.slice(2); // ['grant', ...]
        const input = parseMcpGrant(argv);
        // Verify zero deprecation warning on recommended migration grants
        expect(shouldWarnOnAuthGrant({ profile: input.profile, ...input.patch })).toBe(false);
        const preview = await provisionHarnessGrant(engine, { ...input, dryRun: true }, 'local-cli');
        expect(preview.dry_run).toBe(true);
        expect(preview.grant.sourceId).toBe('my-workspace');
        expect(preview.grant.boundSlugPrefixes).toEqual(['my-workspace/']);
        expect(preview.grant.scopes).not.toContain('agent');
        expect(preview.grant.tokenTtlSeconds).toBe(2_592_000);
        if (input.patch?.federatedRead === undefined) {
          // Single-workspace example MUST still read its own workspace (never dropped by --federated-read default)
          expect(preview.grant.federatedRead).toEqual(['my-workspace']);
          sawSingleWorkspace = true;
        } else {
          // Multi-source example reads BOTH my-workspace and default
          expect(preview.grant.federatedRead).toEqual(['my-workspace', 'default']);
          sawMultiSource = true;
        }
      }
      expect(sawSingleWorkspace).toBe(true);
      expect(sawMultiSource).toBe(true);

      // 2. Parse AND resolve `gbrain auth register-client` example against real PGLite
      for (const cmd of authRegCmds) {
        const clientName = cmd[3]!;
        const rawFlags = cmd.slice(4);
        const binding = takeBindingFlags(rawFlags);
        const parsed = parseRegisterClientArgs(binding.args);
        expect(shouldWarnOnAuthGrant(parsed)).toBe(false);
        expect(binding.patch?.mayActFor).toEqual(['member:alice-example', 'member:bob-example']);
        expect(parsed.boundSlugPrefixes).toEqual(['my-workspace/']);
        const registered = await registerScopedClient(sqlQueryForEngine(engine), clientName, parsed);
        expect(registered.scopes.split(/\s+/)).not.toContain('agent');
        expect(registered.sourceId).toBe('my-workspace');
        expect(registered.federatedRead).toEqual(['my-workspace', 'default']);
      }

      // 3. Parse AND resolve `gbrain agent register --preset coding-agent` example
      for (const cmd of agentRegCmds) {
        const flags = parseAgentRegisterArgs(cmd.slice(3));
        const resolved = resolvePreset(flags);
        expect(flags.harness).toBe('claude-code');
        expect(flags.preset).toBe('coding-agent');
        expect(flags.url).toBe('https://your-brain-host.example/mcp');
        expect(resolved.scopes.split(/\s+/)).not.toContain('agent');
        expect(resolved.writeSource).toBe('my-coder-workspace');
        expect(resolved.workspaceDerived).toBe(true);
        expect(resolved.federatedRead).toEqual(['my-coder-workspace', 'default']);
      }

      // 4. Parse AND resolve `gbrain auth rescope` cutover command against a REAL prefixless delegating-agent client
      const existing = await readClientGrant(engine, agentAuth.clientId!);
      expect(existing.scopes).toContain('agent');
      expect(existing.boundSlugPrefixes).toBeNull();
      for (const cmd of authRescopeCmds) {
        const replaced = cmd.slice(3).map(t => (t === '<client_id>' ? agentAuth.clientId! : t));
        const clientIdx = replaced.indexOf('--client');
        const rescopeFlags = replaced.filter((_, idx) => idx !== clientIdx && idx !== clientIdx + 1);
        const parsed = parseClientRescopeArgs(agentAuth.clientId!, rescopeFlags);
        expect(shouldWarnOnAuthGrant({ profile: parsed.profile, ...parsed.patch })).toBe(false);
        const profile = parsed.profile ? resolveGrantProfile({
          profile: parsed.profile,
          existing,
          sourceId: parsed.patch.sourceId ?? existing.sourceId ?? 'default',
          boundTools: parsed.patch.boundTools ?? undefined,
          federatedRead: parsed.patch.federatedRead,
          boundSlugPrefixes: parsed.patch.boundSlugPrefixes,
          delegatedSlugPrefixes: parsed.patch.delegatedSlugPrefixes ?? undefined,
          delegatedNamespace: parsed.patch.delegatedNamespace,
        }) : {};
        const preview = await rescopeClientGrant(engine, agentAuth.clientId!, { ...profile, ...parsed.patch }, {
          actor: 'operator:cli',
          expectedRevision: existing.revision,
          dryRun: true,
        });
        expect(preview.dryRun).toBe(true);
        expect(preview.after.scopes).not.toContain('agent');
        expect(preview.after.sourceId).toBe('my-workspace');
        expect(preview.after.federatedRead).toEqual(['my-workspace', 'default']);
        expect(preview.after.boundSlugPrefixes).toEqual(['my-workspace/']);
      }
    });
  });

  test('MinionWorker emits one-shot deprecation notice on public subagent claim, silent on dream/book-mirror/shell', async () => {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      await engine.executeRaw('DELETE FROM minion_jobs');
      const queue = new MinionQueue(engine);
      const ran: string[] = [];
      const drainN = async (queueName: string, expected: number) => {
        let settled = 0;
        let w!: MinionWorker;
        w = new MinionWorker(engine, {
          queue: queueName,
          concurrency: 1,
          pollInterval: 20,
          onJobSettled: () => {
            settled++;
            if (settled >= expected) void w.stop();
          },
        });
        w.register('subagent', async (ctx) => { ran.push(`${queueName}:${ctx.idempotency_key ?? 'public'}`); return { ok: true }; });
        w.register('shell', async () => { ran.push('shell'); return { ok: true }; });
        await w.start();
      };

      // Silent controls: shell + dream:* + book-mirror:* + dream-inline-*
      await queue.add('shell', { cmd: 'echo hi', cwd: sandbox }, { queue: 'worker-silent-q' }, { allowProtectedSubmit: true });
      await queue.add('subagent', { prompt: 'dream' }, { queue: 'worker-silent-q', idempotency_key: 'dream:synth-v2:test' }, { allowProtectedSubmit: true });
      await queue.add('subagent', { prompt: 'bm' }, { queue: 'worker-silent-q', idempotency_key: 'book-mirror:ch1' }, { allowProtectedSubmit: true });
      await queue.add('subagent', { prompt: 'inline' }, { queue: 'dream-inline-test' }, { allowProtectedSubmit: true });

      const silentRun = await captureStreams(async () => {
        await drainN('worker-silent-q', 3);
        await drainN('dream-inline-test', 1);
      });
      expect(ran).toContain('shell');
      expect(ran).toContain('worker-silent-q:dream:synth-v2:test');
      expect(ran).toContain('worker-silent-q:book-mirror:ch1');
      expect(ran).toContain('dream-inline-test:public');
      expect(silentRun.stderr).not.toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);

      // Public subagent claim -> warns ONCE even when 2 public jobs run
      resetSubagentDeprecationNoticeForTests();
      await queue.add('subagent', { prompt: 'public-1' }, { queue: 'worker-public-q' }, { allowProtectedSubmit: true });
      await queue.add('subagent', { prompt: 'public-2' }, { queue: 'worker-public-q' }, { allowProtectedSubmit: true });
      const warnRun = await captureStreams(async () => {
        await drainN('worker-public-q', 2);
      });
      const matches = warnRun.stderr.match(/\[gbrain notice subagent_runner_deprecated\]/g) ?? [];
      expect(matches).toHaveLength(1);
    });
  });

  test('gbrain mcp grant keeps stdout pure JSON while emitting stderr warning only on delegating-agent/full', async () => {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      // Coding-agent direct-write grant -> pure JSON stdout, silent stderr
      const direct = await captureStreams(() =>
        runMcp([
          'grant', 'coder-direct', '--harness', 'generic', '--profile', 'coding-agent',
          '--source', 'my-workspace', '--bound-slug-prefixes', 'my-workspace/',
          '--url', 'https://your-brain-host.example/mcp', '--dry-run', '--json',
        ], engine),
      );
      const directJson = JSON.parse(direct.stdout) as { status: string; grant: { scopes: string[] } };
      expect(directJson.status).toBe('preview');
      expect(directJson.grant.scopes).not.toContain('agent');
      expect(direct.stderr).not.toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);

      // Delegating-agent grant -> pure JSON stdout, deprecation warning on stderr
      resetSubagentDeprecationNoticeForTests();
      const delegated = await captureStreams(() =>
        runMcp([
          'grant', 'legacy-delegator', '--harness', 'generic', '--profile', 'delegating-agent',
          '--source', 'my-workspace', '--bound-tools', 'search',
          '--url', 'https://your-brain-host.example/mcp', '--dry-run', '--json',
        ], engine),
      );
      const delegatedJson = JSON.parse(delegated.stdout) as { status: string; grant: { scopes: string[] } };
      expect(delegatedJson.status).toBe('preview');
      expect(delegatedJson.grant.scopes).toContain('agent');
      expect(delegated.stderr).toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);
    });
  });

  test('registerBuiltinHandlers({ quiet: true }) suppresses plugin deprecation spam on isolated children/probes and gbrain agent register stays silent', async () => {
    const subagentDir = join(sandbox, 'plugin-child-quiet-check');
    mkdirSync(join(subagentDir, 'subagents'), { recursive: true });
    writeFileSync(join(subagentDir, 'gbrain.plugin.json'), JSON.stringify({ name: 'child-check-pack', version: '1.0.0', plugin_version: 'gbrain-plugin-v1' }));
    writeFileSync(join(subagentDir, 'subagents', 'worker.md'), '---\nname: worker\nallowed_tools:\n  - brain_search\n---\nPrompt.');

    await withEnv({ GBRAIN_HOME: home, GBRAIN_PLUGIN_PATH: subagentDir }, async () => {
      // Isolated child / supervisor probe calls registerBuiltinHandlers with quiet: true -> silent
      resetSubagentDeprecationNoticeForTests();
      const quietWorker = new MinionWorker(engine, { queue: 'quiet-probe-q', concurrency: 1 });
      const quietRes = await captureStreams(() => registerBuiltinHandlers(quietWorker, engine, { quiet: true }));
      expect(quietRes.stderr).not.toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);

      // Normal worker startup (quiet omitted) -> warns once
      resetSubagentDeprecationNoticeForTests();
      const liveWorker = new MinionWorker(engine, { queue: 'live-probe-q', concurrency: 1 });
      const liveRes = await captureStreams(() => registerBuiltinHandlers(liveWorker, engine));
      expect(liveRes.stderr).toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);

      // gbrain agent register --help -> 100% warning-free
      resetSubagentDeprecationNoticeForTests();
      const regHelp = await captureStreams(() => runAgent(null, ['register', '--help']));
      expect(regHelp.stderr).not.toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);
      expect(regHelp.stdout).toContain('agent register');
    });
  });

  test('delegated job with __owner_client_id is never treated as internal even on dream-inline-* queue', () => {
    expect(isInternalSubagentJob({ queue: 'dream-inline-spoof', idempotency_key: 'dream:spoof', data: { __owner_client_id: 'gbrain_cl_remote_1' } })).toBe(false);
    expect(shouldWarnOnWorkerClaim({ name: 'subagent', queue: 'dream-inline-spoof', data: { __owner_client_id: 'gbrain_cl_remote_1' } })).toBe(true);
  });

});

describe('GST-6681 Stage 1: CLI auth register-client & rescope subprocess contracts', () => {
  let authRoot = '';
  let cliEnv: Record<string, string> = {};
  const cliPath = join(import.meta.dir, '..', 'src', 'cli.ts');

  beforeAll(async () => {
    authRoot = mkdtempSync(join(tmpdir(), 'gbrain-stage1-auth-cli-'));
    const authHome = join(authRoot, 'home');
    const authGbrainDir = join(authHome, '.gbrain');
    const authDb = join(authRoot, 'pglite');
    mkdirSync(authGbrainDir, { recursive: true });
    writeFileSync(
      join(authGbrainDir, 'config.json'),
      JSON.stringify({ engine: 'pglite', database_path: authDb }),
    );
    const authEngine = new PGLiteEngine();
    await authEngine.connect({ engine: 'pglite', database_path: authDb });
    try {
      await authEngine.initSchema();
    } finally {
      await authEngine.disconnect();
    }
    cliEnv = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) cliEnv[k] = v;
    for (const k of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY']) delete cliEnv[k];
    Object.assign(cliEnv, { HOME: authHome, GBRAIN_HOME: authHome, GBRAIN_SELF_UPGRADE_MODE: 'off', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0' });
  });

  afterAll(() => {
    if (authRoot) rmSync(authRoot, { recursive: true, force: true });
  });

  test('CLI auth register-client and auth rescope --json emit auth-grant notice on stderr for agent/delegating-agent and keep stdout pure JSON', () => {
    const runCli = (args: string[]) => Bun.spawnSync(['bun', 'run', cliPath, ...args], { env: cliEnv, stdout: 'pipe', stderr: 'pipe' });

    // 1. register-client with agent scope -> warns on stderr
    const reg = runCli(['auth', 'register-client', 'legacy-auth-cli', '--scopes', 'read agent', '--source', 'default', '--bound-source', 'default', '--bound-tools', 'search']);
    expect(reg.exitCode, reg.stderr.toString()).toBe(0);
    const regOut = reg.stdout.toString();
    const regErr = reg.stderr.toString();
    expect(regErr).toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);
    const clientIdMatch = regOut.match(/gbrain_cl_[a-zA-Z0-9_-]+/);
    expect(clientIdMatch).not.toBeNull();
    const clientId = clientIdMatch![0];

    // 2. auth rescope --profile delegating-agent --dry-run --json -> pure JSON stdout + stderr warning
    const resDel = runCli(['auth', 'rescope', '--client', clientId, '--profile', 'delegating-agent', '--bound-tools', 'search', '--dry-run', '--json']);
    expect(resDel.exitCode, resDel.stderr.toString()).toBe(0);
    const parsedDel = JSON.parse(resDel.stdout.toString()) as { principal_grant: { scopes: string[] } };
    expect(parsedDel.principal_grant.scopes).toContain('agent');
    expect(resDel.stderr.toString()).toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);

    // 3. auth rescope --profile coding-agent --bound-slug-prefixes my-workspace/ --dry-run --json -> pure JSON stdout + silent stderr
    const resCod = runCli(['auth', 'rescope', '--client', clientId, '--profile', 'coding-agent', '--bound-slug-prefixes', 'my-workspace/', '--dry-run', '--json']);
    expect(resCod.exitCode, resCod.stderr.toString()).toBe(0);
    const parsedCod = JSON.parse(resCod.stdout.toString()) as { principal_grant: { scopes: string[] } };
    expect(parsedCod.principal_grant.scopes).not.toContain('agent');
    expect(resCod.stderr.toString()).not.toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);
  });
});
