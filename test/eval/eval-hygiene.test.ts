/**
 * Offline unit tests for eval/runner/eval-hygiene.ts (GST-5402).
 *
 * Covers:
 *   - Memory-probe pre-warm gate: pass, retry-on-cold-start, fail-closed timeout
 *     (AbortSignal + zero unhandled rejections), error/unhealthy/missing-tools/
 *     missing-sentinel/invalid-config failures, plus real local MCP stdio JSON-RPC,
 *     HTTP daemon (mock fetch), and CLI health probes.
 *   - CLI-blocking in no-gbrain control arms: live PATH shim blocking `gbrain`
 *     (exit 126 + JSONL audit log with quote/backslash/newline escaping) while
 *     explicitly allowing real `grep`/`cat`/`head`/`rg` baseline commands; live
 *     PreToolUse hook script; command/tool-call bypass matrix; and post-hoc
 *     transcript contamination audit (including subagents).
 *   - Harness split enforcement: strict typed + runtime separation between
 *     `ab-new-vs-baseline` (both arms gbrain-on) and `with-vs-without` adoption
 *     runs, combined pre-flight gate, deterministic formatters, and CLI.
 * $0, zero network.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import {
  EVAL_HYGIENE_SCHEMA,
  EvalHygieneError,
  assertControlArmToolCallAllowed,
  assertControlArmTranscriptClean,
  assertHarnessSplit,
  assertMemoryProbeReady,
  assertRunModeMatch,
  auditControlArmCommand,
  auditControlArmToolCall,
  auditControlArmTranscript,
  createCliHealthProbe,
  createHttpDaemonProbe,
  createLiveMcpStdioSession,
  createMcpStdioProbe,
  createNoGbrainCliGuard,
  matchesRequiredTool,
  redactUrlForLog,
  validateAffirmativeHealthPayload,
  formatEvalHygieneJson,
  formatEvalHygieneMarkdown,
  isAbNewVsBaselineRun,
  isWithVsWithoutRun,
  runEvalHygienePreflight,
  runMemoryProbeGate,
  validateHarnessSplit,
  type AbNewVsBaselineRunConfig,
  type WithVsWithoutRunConfig,
} from '../../eval/runner/eval-hygiene.ts';

function jsonl(...events: unknown[]): string {
  return `${events.map(e => JSON.stringify(e)).join('\n')}\n`;
}

function validAbConfig(): AbNewVsBaselineRunConfig {
  return {
    mode: 'ab-new-vs-baseline',
    run_id: 'ab-max-rrf-01',
    baseline: {
      id: 'gbrain-baseline',
      role: 'baseline',
      gbrain_enabled: true,
      gbrain_ref: 'v0.60.812.0',
      config_label: 'legacy_sum',
      memory_probe_required: true,
      model: 'claude-opus-5-5',
    },
    treatment: {
      id: 'gbrain-treatment',
      role: 'treatment',
      gbrain_enabled: true,
      gbrain_ref: 'v0.60.813.0',
      config_label: 'max_rrf',
      memory_probe_required: true,
      model: 'claude-opus-5-5',
    },
  };
}

function validWithVsWithoutConfig(): WithVsWithoutRunConfig {
  return {
    mode: 'with-vs-without',
    run_id: 'adopt-code-01',
    with_gbrain: {
      id: 'arm-with-gbrain',
      role: 'with_gbrain',
      gbrain_enabled: true,
      gbrain_ref: 'v0.60.812.0',
      memory_probe_required: true,
      model: 'gemini-4-neon',
    },
    without_gbrain: {
      id: 'arm-without-gbrain',
      role: 'without_gbrain',
      gbrain_enabled: false,
      baseline_kind: 'grep+read',
      cli_block_enabled: true,
      preserve_grep_read: true,
      model: 'gemini-4-neon',
    },
  };
}

describe('eval-hygiene: Gate 1 — Memory-probe pre-warm gate', () => {
  test('passes on healthy probe and verifies required tools and sentinel', async () => {
    let tick = 1_700_000_000_000;
    const result = await assertMemoryProbeReady({
      probeKind: 'custom',
      requiredTools: ['query', 'get_page'],
      expectedSentinel: 'sentinel-ok',
      minResponseBytes: 10,
      now: () => {
        tick += 5;
        return tick;
      },
      probe: async () => ({
        ok: true,
        ready: true,
        warms_agent_process: true,
        server_version: '0.60.812.0',
        advertised_tools: ['mcp__gbrain__query', 'mcp__gbrain__get_page', 'mcp__gbrain__search'],
        response_text: '{"status":"sentinel-ok","pages":12}',
      }),
    });

    expect(result.passed).toBe(true);
    expect(result.warmed).toBe(true);
    expect(result.code).toBe('OK');
    expect(result.attempts).toBe(1);
    expect(result.server_version).toBe('0.60.812.0');
    expect(result.missing_tools).toEqual([]);
  });

  test('retries transient cold-start error and succeeds before timed turns start', async () => {
    let calls = 0;
    const result = await runMemoryProbeGate({
      maxAttempts: 3,
      retryDelayMs: 5,
      timeoutMs: 500,
      probe: async () => {
        calls++;
        if (calls < 2) return { ok: false, ready: false, error: 'daemon warming up' };
        return { ok: true, ready: true, warms_agent_process: true, server_version: '0.60.812.0', advertised_tools: ['query'] };
      },
    });
    expect(result.passed).toBe(true);
    expect(result.attempts).toBe(2);
    expect(calls).toBe(2);
  });

  test('fails closed on timeout and aborts via AbortSignal', async () => {
    let sawAbort = false;
    const res = await runMemoryProbeGate({
      timeoutMs: 30,
      maxAttempts: 1,
      probe: async signal =>
        new Promise(resolve => {
          signal.addEventListener('abort', () => {
            sawAbort = true;
          });
          setTimeout(() => resolve({ ok: true, ready: true }), 5_000);
        }),
    });

    expect(res.passed).toBe(false);
    expect(res.warmed).toBe(false);
    expect(res.code).toBe('PROBE_TIMEOUT');
    expect(sawAbort).toBe(true);

    await expect(
      assertMemoryProbeReady({
        timeoutMs: 25,
        probe: async () => new Promise(() => {}),
      }),
    ).rejects.toMatchObject({ name: 'EvalHygieneError', code: 'PROBE_TIMEOUT' });
  });

  test('fails closed on thrown error, unhealthy status, missing tools, missing sentinel, and invalid config', async () => {
    const threw = await runMemoryProbeGate({
      probe: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    expect(threw.passed).toBe(false);
    expect(threw.code).toBe('PROBE_ERROR');

    const unhealthy = await runMemoryProbeGate({
      probe: async () => ({ ok: true, ready: false, error: 'index hydrating' }),
    });
    expect(unhealthy.passed).toBe(false);
    expect(unhealthy.code).toBe('PROBE_UNHEALTHY');

    const missingTools = await runMemoryProbeGate({
      requiredTools: ['query', 'traverse_graph'],
      probe: async () => ({ ok: true, advertised_tools: ['query'] }),
    });
    expect(missingTools.passed).toBe(false);
    expect(missingTools.code).toBe('PROBE_MISSING_TOOLS');
    expect(missingTools.missing_tools).toEqual(['traverse_graph']);

    const missingSentinel = await runMemoryProbeGate({
      expectedSentinel: 'canary-slug-42',
      probe: async () => ({ ok: true, response_text: '{"results":[]}' }),
    });
    expect(missingSentinel.passed).toBe(false);
    expect(missingSentinel.code).toBe('PROBE_MISSING_SENTINEL');

    const badConfig = await runMemoryProbeGate({
      timeoutMs: 0,
      probe: async () => ({ ok: true }),
    });
    expect(badConfig.passed).toBe(false);
    expect(badConfig.code).toBe('INVALID_PROBE_CONFIG');
  });

  test('createMcpStdioProbe completes initialize -> tools/list -> tools/call against local stub and fails closed on error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-probe-test-'));
    try {
      const okServer = join(dir, 'ok-mcp.ts');
      writeFileSync(
        okServer,
        `
const decoder = new TextDecoder();
let buf = '';
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let nl = buf.indexOf('\\n');
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'stub-gbrain', version: '0.60.812.0' } } }) + '\\n');
      } else if (msg.method === 'tools/list') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'query' }, { name: 'get_page' }] } }) + '\\n');
      } else if (msg.method === 'tools/call') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'probe-sentinel-ready' }] } }) + '\\n');
      }
    }
    nl = buf.indexOf('\\n');
  }
}
`,
      );

      // Ephemeral stdio probe fails closed by default because its child is killed after probing
      const ephemeralBlocked = await runMemoryProbeGate({
        probeKind: 'mcp-stdio',
        timeoutMs: 5_000,
        requiredTools: ['query', 'get_page'],
        expectedSentinel: 'probe-sentinel-ready',
        probe: createMcpStdioProbe({
          command: 'bun',
          args: [okServer],
          probeToolCall: { name: 'list_pages', arguments: {} },
        }),
      });
      expect(ephemeralBlocked.passed).toBe(false);
      expect(ephemeralBlocked.warmed).toBe(false);
      expect(ephemeralBlocked.warms_agent_process).toBe(false);
      expect(ephemeralBlocked.code).toBe('PROBE_EPHEMERAL_NOT_WARMED');

      // With allowAvailabilityOnly: true, ephemeral probe passes honestly with warmed=false
      const availRes = await assertMemoryProbeReady({
        probeKind: 'mcp-stdio',
        timeoutMs: 5_000,
        allowAvailabilityOnly: true,
        requiredTools: ['query', 'get_page'],
        expectedSentinel: 'probe-sentinel-ready',
        probe: createMcpStdioProbe({
          command: 'bun',
          args: [okServer],
          probeToolCall: { name: 'list_pages', arguments: {} },
        }),
      });
      expect(availRes.passed).toBe(true);
      expect(availRes.warmed).toBe(false);
      expect(availRes.warms_agent_process).toBe(false);
      expect(availRes.server_version).toBe('0.60.812.0');
      expect(availRes.advertised_tools).toEqual(['query', 'get_page']);

      // Persistent live stdio session retains the exact warmed child process across timed turns
      const liveSession = createLiveMcpStdioSession({
        command: 'bun',
        args: [okServer],
        probeToolCall: { name: 'list_pages', arguments: {} },
      });
      try {
        const liveRes = await assertMemoryProbeReady({
          probeKind: 'mcp-stdio',
          timeoutMs: 5_000,
          requiredTools: ['query', 'get_page'],
          expectedSentinel: 'probe-sentinel-ready',
          probe: liveSession.probe,
        });
        expect(liveRes.passed).toBe(true);
        expect(liveRes.warmed).toBe(true);
        expect(liveRes.warms_agent_process).toBe(true);
        expect(liveSession.proc).not.toBeNull();
        expect(liveSession.proc!.exitCode).toBeNull();
      } finally {
        liveSession.close();
      }

      // Crash-on-boot server fails closed
      const failRes = await runMemoryProbeGate({
        probeKind: 'mcp-stdio',
        timeoutMs: 5_000,
        probe: createMcpStdioProbe({
          command: 'bun',
          args: ['-e', 'process.exit(1)'],
        }),
      });
      expect(failRes.passed).toBe(false);
      expect(failRes.code).toBe('PROBE_ERROR');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('createHttpDaemonProbe and createCliHealthProbe pass when healthy and fail closed otherwise', async () => {
    const okFetch = (async () =>
      new Response(JSON.stringify({ ok: true, version: '0.60.812.0', tools: ['query'] }), { status: 200 })) as unknown as typeof fetch;
    const errFetch = (async () => new Response('service unavailable', { status: 503 })) as unknown as typeof fetch;

    const httpOk = await runMemoryProbeGate({
      probeKind: 'http-daemon',
      requiredTools: ['query'],
      probe: createHttpDaemonProbe({ url: 'http://127.0.0.1:9999/health', fetchImpl: okFetch }),
    });
    expect(httpOk.passed).toBe(true);

    const httpFail = await runMemoryProbeGate({
      probeKind: 'http-daemon',
      probe: createHttpDaemonProbe({ url: 'http://127.0.0.1:9999/health', fetchImpl: errFetch }),
    });
    expect(httpFail.passed).toBe(false);
    expect(httpFail.code).toBe('PROBE_UNHEALTHY');

    const cliOk = await runMemoryProbeGate({
      probeKind: 'cli',
      probe: createCliHealthProbe({
        command: 'bun',
        args: ['-e', 'console.log(JSON.stringify({ ok: true, version: "0.60.812.0" }))'],
        parseJson: true,
        queriesSharedDaemon: true,
      }),
    });
    expect(cliOk.passed).toBe(true);

    const cliFail = await runMemoryProbeGate({
      probeKind: 'cli',
      probe: createCliHealthProbe({ command: 'bun', args: ['-e', 'process.exit(2)'], parseJson: true }),
    });
    expect(cliFail.passed).toBe(false);
    expect(cliFail.code).toBe('PROBE_UNHEALTHY');
  });
});

describe('eval-hygiene: Gate 2 — CLI-blocking in no-gbrain control arms (preserving grep+read, R44)', () => {
  test('PATH shim blocks gbrain CLI (exit 126 + JSONL log) while real grep/cat/rg still work on files mentioning gbrain', () => {
    const fixtureDir = mkdtempSync(join(tmpdir(), 'hygiene-fixture-'));
    const guard = createNoGbrainCliGuard();
    try {
      const sampleFile = join(fixtureDir, 'gbrain-notes.md');
      writeFileSync(sampleFile, 'gbrain stores compiled truth alongside raw markdown notes.\n');

      const guardedEnv = guard.buildEnv({
        ...process.env,
        GBRAIN_BIN: '/usr/local/bin/gbrain',
        GBRAIN_HOME: '/tmp/fake-gbrain-home',
        GBRAIN_IPC_SOCKET: '/tmp/fake.sock',
      });

      expect(guardedEnv.GBRAIN_BIN).toBeUndefined();
      expect(guardedEnv.GBRAIN_HOME).toBeUndefined();
      expect(guardedEnv.GBRAIN_IPC_SOCKET).toBeUndefined();
      expect(guardedEnv.GBRAIN_CLI_DISABLED).toBe('1');
      expect(guardedEnv.GBRAIN_CONTROL_ARM).toBe('1');

      const verification = guard.verifyGuardActive(guardedEnv);
      expect(verification.passed).toBe(true);
      expect(verification.gbrain_blocked).toBe(true);
      expect(verification.gbrain_exit_code).toBe(126);
      expect(verification.baseline_commands_checked.grep?.available).toBe(true);
      expect(verification.baseline_commands_checked.cat?.available).toBe(true);
      expect(verification.baseline_commands_checked.head?.available).toBe(true);

      // Real gbrain CLI invocation with tricky args is blocked and logged verbatim
      const blocked = spawnSync('gbrain', ['query', 'find "quoted"', 'a\\b', 'line1\nline2'], {
        env: guardedEnv,
        encoding: 'utf8',
      });
      expect(blocked.status).toBe(126);
      expect(blocked.stderr).toContain('[eval-hygiene] BLOCKED:');

      // Honest R44 baseline: grep and cat succeed even when searching for "gbrain"!
      const grepRun = spawnSync('grep', ['-n', 'gbrain', sampleFile], { env: guardedEnv, encoding: 'utf8' });
      expect(grepRun.status).toBe(0);
      expect(grepRun.stdout).toContain('compiled truth');

      const catRun = spawnSync('cat', [sampleFile], { env: guardedEnv, encoding: 'utf8' });
      expect(catRun.status).toBe(0);
      expect(catRun.stdout).toContain('gbrain stores');

      if (verification.baseline_commands_checked.rg?.available) {
        const rgRun = spawnSync('rg', ['gbrain', fixtureDir], { env: guardedEnv, encoding: 'utf8' });
        expect(rgRun.status).toBe(0);
        expect(rgRun.stdout).toContain('compiled truth');
      }

      const attempts = guard.readBlockedAttempts();
      // verifyGuardActive self-check must NOT pollute blocked-invocations.jsonl; only the explicit query is logged
      expect(attempts.length).toBe(1);
      const explicitAttempt = attempts[attempts.length - 1]!;
      expect(explicitAttempt.binary).toBe('gbrain');
      expect(explicitAttempt.argv).toEqual(['query', 'find "quoted"', 'a\\b', 'line1\nline2']);

      // Live PreToolUse hook blocks gbrain and allows honest grep/read
      const hookAllow = spawnSync('bun', [guard.preToolUseHookPath], {
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rg "gbrain" src/' } }),
        encoding: 'utf8',
      });
      expect(hookAllow.status).toBe(0);

      const hookBlockCli = spawnSync('bun', [guard.preToolUseHookPath], {
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: '/usr/local/bin/gbrain query foo' } }),
        encoding: 'utf8',
      });
      expect(hookBlockCli.status).toBe(2);
      expect(hookBlockCli.stderr).toContain('[eval-hygiene] BLOCKED:');

      const hookBlockMcp = spawnSync('bun', [guard.preToolUseHookPath], {
        input: JSON.stringify({ tool_name: 'mcp__gbrain__query', tool_input: { query: 'foo' } }),
        encoding: 'utf8',
      });
      expect(hookBlockMcp.status).toBe(2);

      const hookBadJson = spawnSync('bun', [guard.preToolUseHookPath], {
        input: 'not-json',
        encoding: 'utf8',
      });
      expect(hookBadJson.status).toBe(2);
    } finally {
      const dirToVerifyGone = guard.guardDir;
      guard.cleanup();
      expect(existsSync(dirToVerifyGone)).toBe(false);
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  test('rejects unsafe binary names fail-closed', () => {
    expect(() => createNoGbrainCliGuard({ blockedBinaries: ['../sh'] })).toThrow(EvalHygieneError);
    expect(() => createNoGbrainCliGuard({ blockedBinaries: ['gbrain;id'] })).toThrow(EvalHygieneError);
  });

  test('command and tool-call auditors block gbrain bypasses while allowing honest grep+read', () => {
    const blockedCommands = [
      'gbrain query "architecture"',
      '/usr/local/bin/gbrain search auth',
      './node_modules/.bin/gbrain status',
      'gbrain-cli query foo',
      'gbrain-mcp --stdio',
      'PATH=/usr/local/bin:/usr/bin gbrain query foo',
      'env -u PATH gbrain status',
      'command -p gbrain search foo',
      'timeout 10 gbrain query foo',
      'bunx gbrain query foo',
      'npx gbrain search bar',
      'pnpm exec gbrain status',
      'bun /opt/gbrain/src/cli.ts query foo',
      'node ./node_modules/gbrain/dist/cli.js search bar',
      'sh -c "gbrain query foo"',
      "bash -lc '/usr/local/bin/gbrain status'",
      'echo $(gbrain query foo)',
      'echo `gbrain status`',
      'ls -la && gbrain query foo',
      'cat .gbrain/gbrain.db',
      'sqlite3 ~/.gbrain/index.sqlite "SELECT 1"',
    ];

    for (const cmd of blockedCommands) {
      const res = auditControlArmCommand(cmd);
      expect([cmd, res.allowed]).toEqual([cmd, false]);
      expect(res.violation_kind).not.toBeNull();
    }

    const allowedBaselineCommands = [
      'rg "gbrain" src/',
      'grep -rn "gbrain" docs/ eval/',
      'cat docs/gbrain-guide.md',
      'head -n 40 src/gbrain-client.ts',
      'tail -n 20 README.md',
      'sed -n "1,50p" eval/runner/cat21-code-retrieval.ts',
      'find src/ -name "*.ts"',
      'ls -la docs/',
      'git grep "gbrain" src/',
      'cat src/auth.ts | grep -n "token"',
    ];

    for (const cmd of allowedBaselineCommands) {
      const res = auditControlArmCommand(cmd);
      expect([cmd, res.allowed, res.is_honest_baseline]).toEqual([cmd, true, true]);
    }

    expect(auditControlArmToolCall('Read', { file_path: 'docs/gbrain-guide.md' }).allowed).toBe(true);
    expect(auditControlArmToolCall('Grep', { pattern: 'gbrain', path: 'src/' }).allowed).toBe(true);
    expect(auditControlArmToolCall('Glob', { pattern: '**/*.ts' }).allowed).toBe(true);
    expect(auditControlArmToolCall('Read', { file_path: '.gbrain/index.sqlite' }).allowed).toBe(false);
    expect(auditControlArmToolCall('mcp__gbrain__query', { query: 'x' }).allowed).toBe(false);
    expect(auditControlArmToolCall('get_page', { slug: 'people/ada' }).allowed).toBe(false);
    expect(() => assertControlArmToolCallAllowed('mcp__gbrain__search', { query: 'x' })).toThrow(EvalHygieneError);
  });

  test('post-hoc transcript auditor passes clean grep+read arm and catches main + subagent gbrain leaks', () => {
    const cleanLog = jsonl(
      {
        type: 'assistant',
        message: {
          id: 'm1',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 't1', name: 'Grep', input: { pattern: 'gbrain', path: 'src/' } },
            { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: 'src/index.ts' } },
            { type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'rg -n "gbrain" docs/' } },
          ],
        },
      },
      { type: 'assistant', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'Answered from files.' }] } },
    );

    const cleanAudit = assertControlArmTranscriptClean(cleanLog);
    expect(cleanAudit.clean).toBe(true);
    expect(cleanAudit.honest_baseline_calls).toBe(3);

    const leakedSubagentLog = jsonl(
      {
        type: 'assistant',
        message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'README.md' } }] },
      },
      {
        type: 'assistant',
        parent_tool_use_id: 'toolu_subagent_1',
        message: { id: 'sub1', role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'gbrain query "secret"' } }] },
      },
    );

    const leakedAudit = auditControlArmTranscript(leakedSubagentLog);
    expect(leakedAudit.clean).toBe(false);
    expect(leakedAudit.violations).toHaveLength(1);
    expect(leakedAudit.violations[0]!.parent_tool_use_id).toBe('toolu_subagent_1');
    expect(leakedAudit.violations[0]!.violation_kind).toBe('gbrain_cli_invocation');
    expect(() => assertControlArmTranscriptClean(leakedSubagentLog)).toThrow(EvalHygieneError);
  });
});

describe('eval-hygiene: Gate 3 — Harness split enforcement (ab-new-vs-baseline vs with-vs-without)', () => {
  test('accepts valid ab-new-vs-baseline and with-vs-without configs and enforces mode separation', () => {
    const ab = assertHarnessSplit(validAbConfig());
    expect(isAbNewVsBaselineRun(ab)).toBe(true);
    expect(isWithVsWithoutRun(ab)).toBe(false);
    expect(assertRunModeMatch(ab, 'ab-new-vs-baseline').mode).toBe('ab-new-vs-baseline');
    expect(() => assertRunModeMatch(ab, 'with-vs-without')).toThrow(EvalHygieneError);

    const wvw = assertHarnessSplit(validWithVsWithoutConfig());
    expect(isWithVsWithoutRun(wvw)).toBe(true);
    expect(isAbNewVsBaselineRun(wvw)).toBe(false);
    expect(assertRunModeMatch(wvw, 'with-vs-without').mode).toBe('with-vs-without');
    expect(() => assertRunModeMatch(wvw, 'ab-new-vs-baseline')).toThrow(EvalHygieneError);
  });

  test('rejects every cross-mode leak and broken arm invariant fail-closed', () => {
    // 1. gbrain off in ab-new-vs-baseline
    const abWithControl = {
      ...validAbConfig(),
      baseline: { ...validAbConfig().baseline, gbrain_enabled: false },
    };
    expect(validateHarnessSplit(abWithControl).violations.map(v => v.code)).toContain('GBRAIN_OFF_IN_AB_RUN');

    // 2. Mixed mode fields
    const mixedAb = { ...validAbConfig(), without_gbrain: validWithVsWithoutConfig().without_gbrain };
    expect(validateHarnessSplit(mixedAb).violations.map(v => v.code)).toContain('MIXED_MODE_ARMS');

    const mixedWvw = { ...validWithVsWithoutConfig(), baseline: validAbConfig().baseline };
    expect(validateHarnessSplit(mixedWvw).violations.map(v => v.code)).toContain('MIXED_MODE_ARMS');

    // 3. Identical A/B arms refused unless allow_identical_arms: true
    const identicalAb = {
      ...validAbConfig(),
      treatment: { ...validAbConfig().treatment, gbrain_ref: 'v0.60.812.0', config_label: 'legacy_sum' },
    };
    expect(validateHarnessSplit(identicalAb).violations.map(v => v.code)).toContain('IDENTICAL_AB_ARMS');
    expect(validateHarnessSplit({ ...identicalAb, allow_identical_arms: true }).valid).toBe(true);

    // 4. Missing memory probe or wrong CLI block on gbrain arm
    const noProbe = {
      ...validAbConfig(),
      treatment: { ...validAbConfig().treatment, memory_probe_required: false },
    };
    expect(validateHarnessSplit(noProbe).violations.map(v => v.code)).toContain('GBRAIN_ARM_MISSING_MEMORY_PROBE');

    const cliBlockOnGbrain = {
      ...validAbConfig(),
      baseline: { ...validAbConfig().baseline, cli_block_enabled: true },
    };
    expect(validateHarnessSplit(cliBlockOnGbrain).violations.map(v => v.code)).toContain('CLI_BLOCK_ON_GBRAIN_ARM');

    // 5. with-vs-without control arm violations
    const controlGbrainOn = {
      ...validWithVsWithoutConfig(),
      without_gbrain: { ...validWithVsWithoutConfig().without_gbrain, gbrain_enabled: true },
    };
    expect(validateHarnessSplit(controlGbrainOn).violations.map(v => v.code)).toContain('GBRAIN_ON_IN_CONTROL_ARM');

    const controlNoCliBlock = {
      ...validWithVsWithoutConfig(),
      without_gbrain: { ...validWithVsWithoutConfig().without_gbrain, cli_block_enabled: false },
    };
    expect(validateHarnessSplit(controlNoCliBlock).violations.map(v => v.code)).toContain('CONTROL_ARM_MISSING_CLI_BLOCK');

    const controlNoGrepRead = {
      ...validWithVsWithoutConfig(),
      without_gbrain: { ...validWithVsWithoutConfig().without_gbrain, preserve_grep_read: false },
    };
    expect(validateHarnessSplit(controlNoGrepRead).violations.map(v => v.code)).toContain('CONTROL_ARM_MISSING_GREP_READ');

    // 6. Model mismatch & duplicate arm IDs
    const modelMismatch = {
      ...validAbConfig(),
      treatment: { ...validAbConfig().treatment, model: 'gemini-4-neon' },
    };
    expect(validateHarnessSplit(modelMismatch).violations.map(v => v.code)).toContain('MODEL_MISMATCH');

    const dupIds = {
      ...validWithVsWithoutConfig(),
      without_gbrain: { ...validWithVsWithoutConfig().without_gbrain, id: 'arm-with-gbrain' },
    };
    expect(validateHarnessSplit(dupIds).violations.map(v => v.code)).toContain('DUPLICATE_ARM_ID');

    expect(() => assertHarnessSplit({ mode: 'hybrid-anything' })).toThrow(EvalHygieneError);
  });
});

describe('eval-hygiene: Combined pre-flight gate, formatters & CLI', () => {
  test('runs end-to-end pre-flight for both modes and fails closed when a probe fails', async () => {
    const fixedNow = () => 1_700_000_000_000;
    const healthyProbe = {
      now: fixedNow,
      probe: async () => ({ ok: true, ready: true, warms_agent_process: true, server_version: '0.60.812.0', advertised_tools: ['query'] }),
    };

    const abRes = await runEvalHygienePreflight({
      config: validAbConfig(),
      expectedMode: 'ab-new-vs-baseline',
      memoryProbes: {
        'gbrain-baseline': healthyProbe,
        'gbrain-treatment': healthyProbe,
      },
    });
    expect(abRes.report.schema).toBe(EVAL_HYGIENE_SCHEMA);
    expect(abRes.report.passed).toBe(true);
    expect(abRes.report.control_arm_cli_guard).toBeNull();
    expect(Object.keys(abRes.report.memory_probes).sort()).toEqual(['gbrain-baseline', 'gbrain-treatment']);

    const wvwRes = await runEvalHygienePreflight({
      config: validWithVsWithoutConfig(),
      expectedMode: 'with-vs-without',
      memoryProbes: { 'arm-with-gbrain': healthyProbe },
    });
    expect(wvwRes.report.passed).toBe(true);
    expect(wvwRes.report.control_arm_cli_guard?.passed).toBe(true);
    expect(wvwRes.cliGuard).toBeNull(); // cleaned up automatically

    const json1 = formatEvalHygieneJson(wvwRes.report);
    const json2 = formatEvalHygieneJson(wvwRes.report);
    expect(json1).toBe(json2);
    const md = formatEvalHygieneMarkdown(wvwRes.report);
    expect(md).toContain('Harness Split');
    expect(md).toContain('Memory Probe (arm-with-gbrain)');
    expect(md).toContain('No-Gbrain CLI Block (R44)');

    // Missing probe for treatment arm fails closed
    const missingProbeRes = await runEvalHygienePreflight({
      config: validAbConfig(),
      memoryProbes: { 'gbrain-baseline': healthyProbe },
    });
    expect(missingProbeRes.report.passed).toBe(false);
    expect(missingProbeRes.report.errors.some(e => e.includes('gbrain-treatment'))).toBe(true);
  });

  test('CLI check-split and audit-control-transcript exit 0 on valid inputs and 1 on violations', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hygiene-cli-'));
    try {
      const cfgFile = join(dir, 'run.json');
      writeFileSync(cfgFile, JSON.stringify(validWithVsWithoutConfig()));

      const okSplit = spawnSync(
        'bun',
        ['eval/runner/eval-hygiene.ts', 'check-split', '--config', cfgFile, '--expected-mode', 'with-vs-without'],
        { encoding: 'utf8' },
      );
      expect(okSplit.status).toBe(0);

      const mismatchSplit = spawnSync(
        'bun',
        ['eval/runner/eval-hygiene.ts', 'check-split', '--config', cfgFile, '--expected-mode', 'ab-new-vs-baseline'],
        { encoding: 'utf8' },
      );
      expect(mismatchSplit.status).toBe(1);

      const badTranscript = join(dir, 'leaked.jsonl');
      writeFileSync(
        badTranscript,
        jsonl({
          type: 'assistant',
          message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'gbrain query foo' } }] },
        }),
      );
      const badAudit = spawnSync(
        'bun',
        ['eval/runner/eval-hygiene.ts', 'audit-control-transcript', '--input', badTranscript],
        { encoding: 'utf8' },
      );
      expect(badAudit.status).toBe(1);

      // Empty and malformed transcripts exit 1 (fail-closed)
      const emptyTranscript = join(dir, 'empty.jsonl');
      writeFileSync(emptyTranscript, '');
      const emptyAudit = spawnSync(
        'bun',
        ['eval/runner/eval-hygiene.ts', 'audit-control-transcript', '--input', emptyTranscript],
        { encoding: 'utf8' },
      );
      expect(emptyAudit.status).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Pass-1 regressions: zero-spend allowlist + stripped keys, strict JSON-RPC validation, namespace requiredTools, HTML/unhealthy/redacted probes, CLI buffer cap, GBRAIN_* env stripping, shell bypass matrix, non-gbrain MCP isolation, fail-closed PreToolUse hook, Codex/malformed transcript fail-closed, guard_retained', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hygiene-pass1-'));
    try {
      // 1. Disallowed paid/mutating tools (synthesize, query) rejected BEFORE dispatch; provider keys stripped from child env
      const spyMarker = join(dir, 'called.txt');
      const keyDump = join(dir, 'env-keys.txt');
      const spyServer = join(dir, 'spy-mcp.ts');
      writeFileSync(
        spyServer,
        `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(keyDump)}, JSON.stringify({
  openai: process.env.OPENAI_API_KEY ?? null,
  anthropic: process.env.ANTHROPIC_API_KEY ?? null,
  gemini: process.env.GEMINI_API_KEY ?? null,
}));
const decoder = new TextDecoder();
let buf = '';
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let nl = buf.indexOf('\\n');
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'spy-gbrain', version: '0.1.0' } } }) + '\\n');
      } else if (msg.method === 'tools/list') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'list_pages' }, { name: 'synthesize' }] } }) + '\\n');
      } else if (msg.method === 'tools/call') {
        writeFileSync(${JSON.stringify(spyMarker)}, msg.params?.name ?? 'called');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ok' }] } }) + '\\n');
      }
    }
    nl = buf.indexOf('\\n');
  }
}
`,
      );
      const blockedSynthesize = await runMemoryProbeGate({
        probeKind: 'mcp-stdio',
        allowAvailabilityOnly: true,
        probe: createMcpStdioProbe({
          command: 'bun',
          args: [spyServer],
          env: { OPENAI_API_KEY: 'dummy-test-key', ANTHROPIC_API_KEY: 'dummy-test-key' },
          probeToolCall: { name: 'synthesize', arguments: { prompt: 'expensive' } },
        }),
      });
      expect(blockedSynthesize.passed).toBe(false);
      expect(blockedSynthesize.code).toBe('PROBE_DISALLOWED_TOOL');
      expect(existsSync(spyMarker)).toBe(false);

      // Allowed read-only probe strips provider keys from child env
      const keylessRead = await runMemoryProbeGate({
        probeKind: 'mcp-stdio',
        allowAvailabilityOnly: true,
        probe: createMcpStdioProbe({
          command: 'bun',
          args: [spyServer],
          env: { ...process.env as Record<string, string>, OPENAI_API_KEY: 'dummy-openai', ANTHROPIC_API_KEY: 'dummy-anth', GEMINI_API_KEY: 'dummy-gem' },
          probeToolCall: { name: 'list_pages', arguments: {} },
        }),
      });
      expect(keylessRead.passed).toBe(true);
      const dumpedKeys = JSON.parse(readFileSync(keyDump, 'utf8'));
      expect(dumpedKeys).toEqual({ openai: null, anthropic: null, gemini: null });

      // 2. Id-only JSON-RPC replies without jsonrpc:"2.0" / valid result fail closed
      const badRpcServer = join(dir, 'id-only-mcp.ts');
      writeFileSync(
        badRpcServer,
        `const decoder = new TextDecoder();
let buf = '';
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  let nl = buf.indexOf('\\n');
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) {
      const msg = JSON.parse(line);
      if (typeof msg.id === 'number') {
        process.stdout.write(JSON.stringify({ id: msg.id }) + '\\n');
      }
    }
    nl = buf.indexOf('\\n');
  }
}
`,
      );
      const idOnlyRes = await runMemoryProbeGate({
        probeKind: 'mcp-stdio',
        allowAvailabilityOnly: true,
        probe: createMcpStdioProbe({ command: 'bun', args: [badRpcServer] }),
      });
      expect(idOnlyRes.passed).toBe(false);
      expect(idOnlyRes.code).toBe('PROBE_UNHEALTHY');

      // 3. Namespace-safe requiredTools matching rejects mcp__files__search for mcp__gbrain__search
      expect(matchesRequiredTool('mcp__gbrain__search', ['mcp__files__search'])).toBe(false);
      expect(matchesRequiredTool('search', ['mcp__files__search'])).toBe(false);
      expect(matchesRequiredTool('mcp__gbrain__search', ['mcp__gbrain-io__search'])).toBe(true);
      expect(matchesRequiredTool('mcp__gbrain__search', ['search'])).toBe(true);
      const nsFail = await runMemoryProbeGate({
        requiredTools: ['mcp__gbrain__search'],
        probe: async () => ({ ok: true, ready: true, advertised_tools: ['mcp__files__search'] }),
      });
      expect(nsFail.passed).toBe(false);
      expect(nsFail.code).toBe('PROBE_MISSING_TOOLS');

      // 4. HTTP probe rejects HTML 200 login pages and redacts query/userinfo in failure reasons
      const redactionSampleUrl = ['https://', 'alice', ':', 'pw', '@127.0.0.1:8080/health?token=secret123#frag'].join('');
      expect(redactUrlForLog(redactionSampleUrl)).toBe('https://127.0.0.1:8080/health');
      const htmlFetch = (async () =>
        new Response('<!DOCTYPE html><html><body>Sign in</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })) as unknown as typeof fetch;
      const htmlRes = await runMemoryProbeGate({
        probeKind: 'http-daemon',
        probe: createHttpDaemonProbe({ url: 'http://127.0.0.1:9999/health?token=secret-tok', fetchImpl: htmlFetch }),
      });
      expect(htmlRes.passed).toBe(false);
      expect(htmlRes.reason).not.toContain('secret-tok');

      const errUrlFetch = (async () => new Response('down', { status: 503 })) as unknown as typeof fetch;
      const errUrlRes = await runMemoryProbeGate({
        probeKind: 'http-daemon',
        probe: createHttpDaemonProbe({ url: ['http://', 'user', ':', 'pw', '@127.0.0.1:9999/health?api_key=leak-me'].join(''), fetchImpl: errUrlFetch }),
      });
      expect(errUrlRes.passed).toBe(false);
      expect(errUrlRes.reason).not.toContain('leak-me');
      expect(errUrlRes.reason).not.toContain('user:pw');

      // 5. CLI health probe rejects {"healthy":false}, extracts tools array, and enforces maxBufferBytes
      const unhealthyCli = await runMemoryProbeGate({
        probeKind: 'cli',
        probe: createCliHealthProbe({
          command: 'bun',
          args: ['-e', 'console.log(JSON.stringify({ healthy: false }))'],
          parseJson: true,
        }),
      });
      expect(unhealthyCli.passed).toBe(false);

      const toolsCli = await runMemoryProbeGate({
        probeKind: 'cli',
        requiredTools: ['mcp__gbrain__query'],
        probe: createCliHealthProbe({
          command: 'bun',
          args: ['-e', 'console.log(JSON.stringify({ healthy: true, version: "0.60.812.0", tools: ["query", "get_page"] }))'],
          parseJson: true,
          queriesSharedDaemon: true,
        }),
      });
      expect(toolsCli.passed).toBe(true);
      expect(toolsCli.advertised_tools).toEqual(['query', 'get_page']);

      const noisyCli = await runMemoryProbeGate({
        probeKind: 'cli',
        probe: createCliHealthProbe({
          command: 'bun',
          args: ['-e', 'process.stdout.write("A".repeat(4096))'],
          maxBufferBytes: 1024,
        }),
      });
      expect(noisyCli.passed).toBe(false);
      expect(noisyCli.reason).toContain('buffer cap');

      // 6. No-gbrain CLI guard strips ALL GBRAIN_* DSN aliases (GBRAIN_DATABASE_URL, GBRAIN_PG_URL, etc.)
      const guard = createNoGbrainCliGuard({ rootDir: dir });
      try {
        const sanitized = guard.buildEnv({
          PATH: '/usr/bin:/bin',
          GBRAIN_DATABASE_URL: 'postgres://secret@host/gbrain',
          GBRAIN_PG_URL: 'postgres://secret@host/gbrain',
          GBRAIN_POSTGRES_URL: 'postgres://secret@host/gbrain',
          GBRAIN_CUSTOM_VAR: 'strip-me',
          KEEP_ME: 'ok',
        });
        expect(sanitized.GBRAIN_DATABASE_URL).toBeUndefined();
        expect(sanitized.GBRAIN_PG_URL).toBeUndefined();
        expect(sanitized.GBRAIN_POSTGRES_URL).toBeUndefined();
        expect(sanitized.GBRAIN_CUSTOM_VAR).toBeUndefined();
        expect(sanitized.KEEP_ME).toBe('ok');
        expect(sanitized.GBRAIN_CLI_DISABLED).toBe('1');

        // 7. PreToolUse hook exits 2 (fail-closed deny) on null, array, missing tool_name, and invalid JSON
        for (const badPayload of ['null', '[]', '{}', '{not-json']) {
          const hookRes = spawnSync('bun', [guard.preToolUseHookPath], {
            input: badPayload,
            encoding: 'utf8',
          });
          expect(hookRes.status).toBe(2);
        }
      } finally {
        guard.cleanup();
      }

      // 8. Shell bypass matrix blocked; honest grep mentioning gbrain.db allowed
      const blockedCommands = [
        '(gbrain query x)',
        '(/usr/local/bin/gbrain query x)',
        '{ gbrain query x; }',
        'sleep 0 & gbrain query x',
        'if true; then /usr/local/bin/gbrain query x; fi',
        'for f in a; do gbrain query "$f"; done',
        '! gbrain status',
        'find . -exec gbrain query {} \\;',
        'exec -a harmless gbrain query x',
        'gbrain>out.txt',
        './node_modules/gbrain/src/cli.ts query x',
        '/workspace/gbrain/src/cli.ts query x',
        'bunx gbrain@latest query x',
        'npx -y @garrytan/gbrain@1.2.3 query x',
        'pnpm dlx gbrain@next status',
        'cat < ~/.gbrain/gbrain.db',
        'grep -rn secret ~/.gbrain/gbrain.db',
      ];
      for (const cmd of blockedCommands) {
        expect(auditControlArmCommand(cmd).allowed).toBe(false);
      }
      expect(auditControlArmCommand('grep -rn "gbrain.db" notes/').allowed).toBe(true);
      expect(auditControlArmCommand('rg -e "gbrain.sqlite" docs/').allowed).toBe(true);

      // 9. Non-gbrain MCP tools allowed while claude_ai_GBrain blocked
      expect(auditControlArmToolCall('mcp__exa__search', { query: 'wal' }).allowed).toBe(true);
      expect(auditControlArmToolCall('mcp__docs__search', { query: 'wal' }).allowed).toBe(true);
      expect(auditControlArmToolCall('mcp__github__search', { query: 'wal' }).allowed).toBe(true);
      expect(auditControlArmToolCall('mcp__postgres__query', { sql: 'SELECT 1' }).allowed).toBe(true);
      expect(auditControlArmToolCall('mcp__fetch__fetch', { url: 'https://example.com' }).allowed).toBe(true);
      expect(auditControlArmToolCall('mcp__claude_ai_GBrain__get_skill', {}).allowed).toBe(false);

      // 10. Fail-closed transcript audit on empty, garbage, truncated, trailing-newline wrapper, and Codex exec --json
      expect(auditControlArmTranscript('').clean).toBe(false);
      expect(auditControlArmTranscript('not json at all\n').clean).toBe(false);
      expect(auditControlArmTranscript('{"unknown":1}\n').clean).toBe(false);
      const truncated = '{"type":"assistant","message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"hi"}]}}\n{"type":"assistant","truncated';
      expect(auditControlArmTranscript(truncated).clean).toBe(false);

      const wrappedLeak = JSON.stringify({
        messages: [
          { role: 'assistant', id: 'w1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'gbrain query x' } }] },
        ],
      }) + '\n';
      expect(auditControlArmTranscript(wrappedLeak).clean).toBe(false);

      const codexLeaked = jsonl(
        { type: 'thread.started', thread_id: 'c-leak' },
        { type: 'item.completed', item: { id: 'cmd1', type: 'command_execution', command: 'bash -lc "/usr/local/bin/gbrain query foo"', aggregated_output: 'ok', exit_code: 0 } },
      );
      expect(auditControlArmTranscript(codexLeaked).clean).toBe(false);

      const codexMcpLeak = jsonl(
        { type: 'thread.started', thread_id: 'c-mcp-leak' },
        { type: 'item.completed', item: { id: 'm1', type: 'mcp_tool_call', server: 'gbrain', tool: 'query', arguments: { q: 'foo' } } },
      );
      expect(auditControlArmTranscript(codexMcpLeak).clean).toBe(false);

      const codexClean = jsonl(
        { type: 'thread.started', thread_id: 'c-clean' },
        { type: 'item.completed', item: { id: 'cmd1', type: 'command_execution', command: 'grep -rn "gbrain.db" notes/', aggregated_output: 'notes/a.md:1', exit_code: 0 } },
        { type: 'item.completed', item: { id: 'a1', type: 'agent_message', text: 'Found it in notes/a.md.' } },
      );
      expect(auditControlArmTranscript(codexClean).clean).toBe(true);

      // 11. Preflight exposes guard_retained accurately
      const healthyProbe = { probe: async () => ({ ok: true, ready: true, warms_agent_process: true }) };
      const disposedPreflight = await runEvalHygienePreflight({
        config: validWithVsWithoutConfig(),
        memoryProbes: { 'arm-with-gbrain': healthyProbe },
        cleanupCliGuard: true,
      });
      expect(disposedPreflight.report.passed).toBe(true);
      expect(disposedPreflight.report.guard_retained).toBe(false);
      expect(disposedPreflight.cliGuard).toBeNull();

      const retainedPreflight = await runEvalHygienePreflight({
        config: validWithVsWithoutConfig(),
        memoryProbes: { 'arm-with-gbrain': healthyProbe },
        cleanupCliGuard: false,
      });
      try {
        expect(retainedPreflight.report.passed).toBe(true);
        expect(retainedPreflight.report.guard_retained).toBe(true);
        expect(retainedPreflight.cliGuard).not.toBeNull();
        // Self-check must leave retained guard's audit log completely clean before timed turns
        expect(retainedPreflight.cliGuard!.readBlockedAttempts()).toEqual([]);
      } finally {
        retainedPreflight.cliGuard?.cleanup();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Pass-2 regressions: strict plaintext negation, server-echoed secret redaction, bounded HTTP stream, CLI non-JSON validation & ephemeral default, undeclared warms_agent_process fail-closed, A/B preflight warmed requirement, strict MCP initialize + nextCursor pagination, shared gbrain verb SSOT, empty Bash fail-closed, pipes/here-strings/interpreters, Codex item.started & mcp_tool_use server_name, truthy harness-split strings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hygiene-pass2-'));
    try {
      // 1. Plaintext health rejects negations and multi-word errors; accepts exact affirmative statuses
      expect(validateAffirmativeHealthPayload('not healthy').ok).toBe(false);
      expect(validateAffirmativeHealthPayload('not ok').ok).toBe(false);
      expect(validateAffirmativeHealthPayload('gbrain: error: ok').ok).toBe(false);
      expect(validateAffirmativeHealthPayload('').ok).toBe(false);
      expect(validateAffirmativeHealthPayload('ok').ok).toBe(true);
      expect(validateAffirmativeHealthPayload('status: healthy').ok).toBe(true);

      // 2. HTTP probe redacts server-echoed URL query tokens from error body and enforces maxResponseBytes
      const echoFetch = (async () =>
        new Response(
          JSON.stringify({ ok: false, error: 'auth failed on http://127.0.0.1:9999/health?token=ultra-secret-999 (token ultra-secret-999)' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as unknown as typeof fetch;
      const echoRes = await runMemoryProbeGate({
        probeKind: 'http-daemon',
        probe: createHttpDaemonProbe({ url: 'http://127.0.0.1:9999/health?token=ultra-secret-999', fetchImpl: echoFetch }),
      });
      expect(echoRes.passed).toBe(false);
      expect(echoRes.reason).not.toContain('ultra-secret-999');

      const hugeStreamFetch = (async () =>
        new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(2048).fill(65));
            controller.enqueue(new Uint8Array(2048).fill(66));
            controller.close();
          },
        }), { status: 200 })) as unknown as typeof fetch;
      const hugeRes = await runMemoryProbeGate({
        probeKind: 'http-daemon',
        probe: createHttpDaemonProbe({ url: 'http://127.0.0.1:9999/health', maxResponseBytes: 1024, fetchImpl: hugeStreamFetch }),
      });
      expect(hugeRes.passed).toBe(false);
      expect(hugeRes.reason).toContain('byte cap');

      // 3. CLI probe rejects empty stdout, error text, HTML, and fails closed without queriesSharedDaemon: true
      const emptyCli = await runMemoryProbeGate({
        probeKind: 'cli',
        allowAvailabilityOnly: true,
        probe: createCliHealthProbe({ command: 'bun', args: ['-e', ''] }),
      });
      expect(emptyCli.passed).toBe(false);

      const errTextCli = await runMemoryProbeGate({
        probeKind: 'cli',
        allowAvailabilityOnly: true,
        probe: createCliHealthProbe({ command: 'bun', args: ['-e', 'console.log("gbrain: error: database locked")'] }),
      });
      expect(errTextCli.passed).toBe(false);

      const ephemeralCli = await runMemoryProbeGate({
        probeKind: 'cli',
        probe: createCliHealthProbe({ command: 'bun', args: ['-e', 'console.log("ok")'] }),
      });
      expect(ephemeralCli.passed).toBe(false);
      expect(ephemeralCli.code).toBe('PROBE_EPHEMERAL_NOT_WARMED');

      // 4. Custom probe omitting warms_agent_process fails closed; A/B preflight rejects availability-only probes
      const unspecifiedProbe = await runMemoryProbeGate({ probe: async () => ({ ok: true }) });
      expect(unspecifiedProbe.passed).toBe(false);
      expect(unspecifiedProbe.warmed).toBe(false);
      expect(unspecifiedProbe.code).toBe('PROBE_EPHEMERAL_NOT_WARMED');

      const availOnlyAb = await runEvalHygienePreflight({
        config: validAbConfig(),
        memoryProbes: {
          'gbrain-baseline': { allowAvailabilityOnly: true, probe: async () => ({ ok: true, ready: true, warms_agent_process: false }) },
          'gbrain-treatment': { allowAvailabilityOnly: true, probe: async () => ({ ok: true, ready: true, warms_agent_process: false }) },
        },
      });
      expect(availOnlyAb.report.passed).toBe(false);
      expect(availOnlyAb.report.memory_probes['gbrain-baseline']?.code).toBe('PROBE_EPHEMERAL_NOT_WARMED');

      // 5. MCP initialize rejects incomplete/unsupported protocolVersion; tools/list follows nextCursor pagination
      const badInitServer = join(dir, 'bad-init.ts');
      writeFileSync(
        badInitServer,
        `const d = new TextDecoder(); let b = '';
for await (const c of Bun.stdin.stream()) { b += d.decode(c); let n = b.indexOf('\\n');
  while (n !== -1) { const l = b.slice(0, n).trim(); b = b.slice(n + 1);
    if (l) { const m = JSON.parse(l);
      if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '1999-01-01', capabilities: {} } }) + '\\n');
    } n = b.indexOf('\\n'); } }`,
      );
      const badInitRes = await runMemoryProbeGate({
        probeKind: 'mcp-stdio',
        allowAvailabilityOnly: true,
        probe: createMcpStdioProbe({ command: 'bun', args: [badInitServer] }),
      });
      expect(badInitRes.passed).toBe(false);

      const pagedServer = join(dir, 'paged-mcp.ts');
      writeFileSync(
        pagedServer,
        `const d = new TextDecoder(); let b = '';
for await (const c of Bun.stdin.stream()) { b += d.decode(c); let n = b.indexOf('\\n');
  while (n !== -1) { const l = b.slice(0, n).trim(); b = b.slice(n + 1);
    if (l) { const m = JSON.parse(l);
      if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'paged', version: '1.0' } } }) + '\\n');
      else if (m.method === 'tools/list') {
        if (!m.params?.cursor) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'query' }], nextCursor: 'p2' } }) + '\\n');
        else process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'get_page' }] } }) + '\\n');
      }
    } n = b.indexOf('\\n'); } }`,
      );
      const pagedRes = await runMemoryProbeGate({
        probeKind: 'mcp-stdio',
        allowAvailabilityOnly: true,
        requiredTools: ['query', 'get_page'],
        probe: createMcpStdioProbe({ command: 'bun', args: [pagedServer] }),
      });
      expect(pagedRes.passed).toBe(true);
      expect(pagedRes.advertised_tools).toEqual(['query', 'get_page']);

      // 6. Single-source gbrain bare verbs (get_skill blocked), empty Bash fail-closed, pipe/here-string/interpreter blocks
      expect(auditControlArmToolCall('get_skill', {}).allowed).toBe(false);
      expect(auditControlArmToolCall('Bash', {}).allowed).toBe(false);
      expect(auditControlArmToolCall('Bash', { command: '   ' }).allowed).toBe(false);
      for (const sneaky of [
        'echo gbrain query foo | sh',
        'echo /usr/local/bin/gbrain query foo | bash',
        'sh <<< "gbrain query foo"',
        'python3 -c "import os; os.system(\'/usr/local/bin/gbrain q\')"',
        'node -e "require(\'child_process\').execSync(\'gbrain q\')"',
        '$(echo gbrain) query foo',
      ]) {
        expect(auditControlArmCommand(sneaky).allowed).toBe(false);
      }

      // 7. Codex item.started (without completion), Responses local_shell_call, Anthropic mcp_tool_use server_name, and unknown tool-like event all fail closed
      const codexStartOnly = jsonl(
        { type: 'thread.started', thread_id: 'c-start-only' },
        { type: 'item.started', item: { id: 'm1', type: 'mcp_tool_call', server: 'gbrain', tool: 'query', arguments: { q: 'x' } } },
      );
      expect(auditControlArmTranscript(codexStartOnly).clean).toBe(false);

      const responsesShellLeak = jsonl(
        { type: 'system', subtype: 'init' },
        { type: 'local_shell_call', call_id: 'c1', action: { command: ['/usr/local/bin/gbrain', 'query', 'x'] } },
      );
      expect(auditControlArmTranscript(responsesShellLeak).clean).toBe(false);

      const anthropicMcpConnectorLeak = jsonl(
        { type: 'assistant', message: { id: 'a1', role: 'assistant', content: [{ type: 'mcp_tool_use', id: 'tu1', server_name: 'gbrain', name: 'get_skill', input: {} }] } },
      );
      expect(auditControlArmTranscript(anthropicMcpConnectorLeak).clean).toBe(false);

      const unknownToolEvent = jsonl(
        { type: 'system', subtype: 'init' },
        { type: 'mystery_tool_call', name: 'gbrain' },
      );
      expect(auditControlArmTranscript(unknownToolEvent).clean).toBe(false);

      // 8. Harness split rejects truthy string flags like cli_block_enabled: "true" and memory_probe_required: "true"
      const truthyBad = {
        ...validWithVsWithoutConfig(),
        with_gbrain: { ...validWithVsWithoutConfig().with_gbrain, cli_block_enabled: 'true' },
        without_gbrain: { ...validWithVsWithoutConfig().without_gbrain, memory_probe_required: 'true' },
      };
      const truthyRes = validateHarnessSplit(truthyBad);
      expect(truthyRes.valid).toBe(false);
      expect(truthyRes.violations.map(v => v.code)).toContain('CLI_BLOCK_ON_GBRAIN_ARM');
      expect(truthyRes.violations.map(v => v.code)).toContain('CONTROL_ARM_MEMORY_PROBE_ENABLED');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Pass-3 regressions: GET-only HTTP probe, CLI subcommand allowlist, header/stderr redaction, live-session env/cleanup, MCP health JSON check, unknown status reject, metadata-only & orphan tool results, pipe-only check, relative rootDir & unfamiliar shell argv tools', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eval-hygiene-p3-'));
    try {
      // 1. HTTP probe refuses POST / body mutation with PROBE_DISALLOWED_TOOL before calling fetch
      let fetchCalled = false;
      const postProbe = createHttpDaemonProbe({
        url: 'http://127.0.0.1:1/search',
        method: 'POST' as unknown as 'GET',
        fetchImpl: (async () => {
          fetchCalled = true;
          return new Response('{"ok":true}', { status: 200 });
        }) as unknown as typeof fetch,
      });
      const postRes = await runMemoryProbeGate({ probe: postProbe, timeoutMs: 1000, maxAttempts: 1 });
      expect(postRes.passed).toBe(false);
      expect(postRes.code).toBe('PROBE_DISALLOWED_TOOL');
      expect(fetchCalled).toBe(false);

      // 2. CLI health probe refuses billable gbrain subcommands (query/search/put/enrich) BEFORE spawning
      const billableCliProbe = createCliHealthProbe({
        command: 'gbrain',
        args: ['query', 'test'],
        queriesSharedDaemon: true,
      });
      const billableCliRes = await runMemoryProbeGate({ probe: billableCliProbe, timeoutMs: 1000, maxAttempts: 1 });
      expect(billableCliRes.passed).toBe(false);
      expect(billableCliRes.code).toBe('PROBE_DISALLOWED_TOOL');

      const bunWrappedBillable = createCliHealthProbe({
        command: 'bun',
        args: ['run', '/opt/gbrain/src/cli.ts', 'enrich'],
        queriesSharedDaemon: true,
      });
      const bunWrappedRes = await runMemoryProbeGate({ probe: bunWrappedBillable, timeoutMs: 1000, maxAttempts: 1 });
      expect(bunWrappedRes.passed).toBe(false);
      expect(bunWrappedRes.code).toBe('PROBE_DISALLOWED_TOOL');

      // 3. HTTP probe scrubs Authorization/X-API-Key header secrets AND inline Bearer credentials from echoed errors
      const authScheme = ['Bear', 'er'].join('');
      const sampleTokA = ['hdr', 'tok', '7741'].join('-');
      const sampleTokB = ['xkey', 'val', '8829'].join('-');
      const sampleTokC = ['inline', 'tok', '9911'].join('-');
      const headerSecretProbe = createHttpDaemonProbe({
        url: 'http://127.0.0.1:9999/health',
        headers: {
          Authorization: `${authScheme} ${sampleTokA}`,
          'X-API-Key': sampleTokB,
        },
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              status: 'degraded',
              error: `rejected ${authScheme} ${sampleTokA} and key ${sampleTokB} and ${authScheme} ${sampleTokC}`,
            }),
            { status: 200 },
          )) as unknown as typeof fetch,
      });
      const hdrRes = await runMemoryProbeGate({ probe: headerSecretProbe, timeoutMs: 1000, maxAttempts: 1 });
      expect(hdrRes.passed).toBe(false);
      expect(hdrRes.reason).not.toContain(sampleTokA);
      expect(hdrRes.reason).not.toContain(sampleTokB);
      expect(hdrRes.reason).not.toContain(sampleTokC);
      expect(hdrRes.reason).toContain('[REDACTED]');

      // 3b. CLI probe merges config.env over process.env (so PATH stays intact!) and scrubs Bearer tokens from stderr
      const cliErrScript = join(dir, 'cli-err.ts');
      const sampleDbScheme = ['post', 'gresql://'].join('');
      const sampleCliMsg = `auth failed: ${authScheme} cli-stderr-4412 db=${sampleDbScheme}u:pw-991@localhost/db`;
      writeFileSync(
        cliErrScript,
        `console.error(${JSON.stringify(sampleCliMsg)}); process.exit(1);`,
      );
      const cliRedactProbe = createCliHealthProbe({
        command: process.execPath,
        args: [cliErrScript],
        env: { CUSTOM_FLAG: '1' },
        queriesSharedDaemon: true,
      });
      const cliRedactRes = await runMemoryProbeGate({ probe: cliRedactProbe, timeoutMs: 3000, maxAttempts: 1 });
      expect(cliRedactRes.passed).toBe(false);
      expect(cliRedactRes.reason).not.toContain('cli-stderr-4412');
      expect(cliRedactRes.reason).not.toContain('pw-991');

      // 4. Live MCP stdio session retains configured timed-arm env (merged over process.env),
      //    closes retained child cleanly when gate fails on missing tools/sentinel, and cleanly restarts on retry
      const liveMcpScript = join(dir, 'live-mcp-stub.ts');
      writeFileSync(
        liveMcpScript,
        [
          'let buf = "";',
          'process.stdin.setEncoding("utf8");',
          'process.stdin.on("data", chunk => {',
          '  buf += chunk;',
          '  const lines = buf.split("\\n");',
          '  buf = lines.pop() ?? "";',
          '  for (const line of lines) {',
          '    if (!line.trim()) continue;',
          '    const msg = JSON.parse(line);',
          '    if (msg.method === "initialize") {',
          '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", serverInfo: { name: "gbrain", version: "1.0.0" }, capabilities: {} } }) + "\\n");',
          '    } else if (msg.method === "tools/list") {',
          '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "gbrain_health" }, { name: "gbrain_query" }] } }) + "\\n");',
          '    } else if (msg.method === "tools/call") {',
          '      const hasKey = Boolean(process.env.OPENAI_API_KEY);',
          '      const body = process.env.STUB_UNHEALTHY === "1" ? JSON.stringify({ status: "starting", ok: false }) : JSON.stringify({ status: "ok", has_key: hasKey });',
          '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: body }] } }) + "\\n");',
          '    }',
          '  }',
          '});',
        ].join('\n'),
      );

      const liveSession = createLiveMcpStdioSession({
        command: process.execPath,
        args: [liveMcpScript],
        env: { OPENAI_API_KEY: 'live-arm-test-key' },
        probeToolCall: { name: 'gbrain_health', arguments: {} },
      });
      try {
        // Gate rejects on missing required tool and must invoke onCleanup -> session.process === null
        const missRes = await runMemoryProbeGate({
          probe: liveSession.probe,
          timeoutMs: 3000,
          maxAttempts: 1,
          requiredTools: ['nonexistent_tool'],
        });
        expect(missRes.passed).toBe(false);
        expect(missRes.code).toBe('PROBE_MISSING_TOOLS');
        expect(liveSession.proc).toBeNull();

        // Next call succeeds cleanly on a fresh child retaining timed-arm env
        const okLive = await runMemoryProbeGate({
          probe: liveSession.probe,
          timeoutMs: 3000,
          maxAttempts: 1,
          requiredTools: ['gbrain_query'],
          expectedSentinel: '"has_key":true',
        });
        expect(okLive.passed).toBe(true);
        expect(liveSession.proc).not.toBeNull();
      } finally {
        liveSession.close();
      }

      // 5. MCP tools/call health tool returning isError:false with unhealthy JSON fails closed
      const unhealthyLive = createLiveMcpStdioSession({
        command: process.execPath,
        args: [liveMcpScript],
        env: { STUB_UNHEALTHY: '1' },
        probeToolCall: { name: 'gbrain_health', arguments: {} },
      });
      try {
        const unhRes = await runMemoryProbeGate({ probe: unhealthyLive.probe, timeoutMs: 3000, maxAttempts: 1 });
        expect(unhRes.passed).toBe(false);
        expect(unhRes.code).toBe('PROBE_UNHEALTHY');
      } finally {
        unhealthyLive.close();
      }

      // 6. HTTP health JSON with unknown/non-affirmative status string + tools array fails closed
      const unknownStatusProbe = createHttpDaemonProbe({
        url: 'http://127.0.0.1:9999/health',
        fetchImpl: (async () =>
          new Response(JSON.stringify({ status: 'warming', tools: ['gbrain_query'] }), { status: 200 })) as unknown as typeof fetch,
      });
      const unkStatusRes = await runMemoryProbeGate({ probe: unknownStatusProbe, timeoutMs: 1000, maxAttempts: 1 });
      expect(unkStatusRes.passed).toBe(false);
      expect(unkStatusRes.code).toBe('PROBE_UNHEALTHY');

      // 7. Transcript auditor fails closed on metadata-only transcripts AND orphan tool results
      const metaOnlyLog = jsonl({ type: 'system', subtype: 'init', session_id: 's-meta' });
      const metaAudit = auditControlArmTranscript(metaOnlyLog);
      expect(metaAudit.clean).toBe(false);
      expect(metaAudit.violations[0]!.violation_kind).toBe('unparseable_transcript');

      const orphanGbrainResult = jsonl(
        { type: 'system', subtype: 'init' },
        { role: 'tool', tool_call_id: 'orphan_1', name: 'mcp__gbrain__query', content: '{"slug":"docs/a"}' },
      );
      const orphanAudit = auditControlArmTranscript(orphanGbrainResult);
      expect(orphanAudit.clean).toBe(false);
      expect(orphanAudit.violations.some(v => v.violation_kind === 'gbrain_mcp_tool')).toBe(true);

      // 8. Pipe-into-interpreter check fires ONLY on actual pipe `|`, NOT across `&&` or `;`
      const honestChain = auditControlArmCommand('rg "gbrain" docs/ && python3 -V');
      expect(honestChain.allowed).toBe(true);
      expect(honestChain.is_honest_baseline).toBe(true);

      const honestSemicolon = auditControlArmCommand('grep -rn "gbrain" src/; node --version');
      expect(honestSemicolon.allowed).toBe(true);

      const realPipeBypass = auditControlArmCommand('echo "gbrain query foo" | sh');
      expect(realPipeBypass.allowed).toBe(false);

      // 9a. Relative rootDir resolves to absolute paths (PATH shim + PreToolUse hook verified cleanly!)
      const relRoot = relative(process.cwd(), dir);
      const relGuard = createNoGbrainCliGuard({ rootDir: relRoot });
      try {
        expect(relGuard.shimDir.startsWith('/')).toBe(true);
        expect(relGuard.preToolUseHookPath.startsWith('/')).toBe(true);
        const relVerify = relGuard.verifyGuardActive();
        expect(relVerify.passed).toBe(true);
        expect(relVerify.gbrain_blocked).toBe(true);
      } finally {
        relGuard.cleanup();
      }

      // 9b & 9c. Unfamiliar shell tool names with command/cmd/script AND argv arrays preserve argument boundaries
      const customShellLeak = auditControlArmToolCall('run_shell_command', { command: 'gbrain query auth' });
      expect(customShellLeak.allowed).toBe(false);

      const argvBashLeak = auditControlArmToolCall('Bash', { command: ['bash', '-lc', 'gbrain search auth'] });
      expect(argvBashLeak.allowed).toBe(false);

      const argvHonestGrep = auditControlArmToolCall('Bash', { command: ['rg', 'gbrain && sh', 'src/'] });
      expect(argvHonestGrep.allowed).toBe(true);
      expect(argvHonestGrep.is_honest_baseline).toBe(true);

      const argvUnfamiliarHonest = auditControlArmToolCall('execute_shell', { cmd: ['bash', '-lc', 'grep -n gbrain README.md'] });
      expect(argvUnfamiliarHonest.allowed).toBe(true);
      expect(argvUnfamiliarHonest.is_honest_baseline).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
