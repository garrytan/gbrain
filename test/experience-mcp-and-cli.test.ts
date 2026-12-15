import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSessionEndExperienceWakeup, runStopExperienceWakeup } from '../src/commands/hook-experience.ts';
import { captureExperience } from '../src/core/experience/capture.ts';
import { experiencePurgeLedgerPath } from '../src/core/experience/purge.ts';
import { experienceVaultRoot } from '../src/core/experience/vault.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { ALL_SOURCES } from '../src/core/source-id.ts';

const noopLogger: OperationContext['logger'] = { info: () => {}, warn: () => {}, error: () => {} };
function makeOpCtx(
  engine: OperationContext['engine'],
  overrides: Partial<OperationContext> & Pick<OperationContext, 'remote'>,
): OperationContext {
  return {
    engine,
    config: { engine: 'pglite' },
    logger: noopLogger,
    dryRun: false,
    sourceId: 'default',
    ...overrides,
  };
}
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { withEnv } from './helpers/with-env.ts';

const cleanupDirs: string[] = [];

function makePrivateHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-exp-mcp-'));
  chmodSync(dir, 0o700);
  cleanupDirs.push(dir);
  return dir;
}

function makeOpenClawLog(sessionId: string, marker: string): string {
  return [
    JSON.stringify({ type: 'session', id: sessionId, timestamp: '2026-12-12T16:00:00.000Z' }),
    JSON.stringify({
      type: 'message',
      id: `m-${sessionId}-fail`,
      timestamp: '2026-12-12T16:00:01.000Z',
      message: { role: 'toolResult', toolCallId: 'tc-1', toolName: 'bash', isError: true, content: `FAIL ${marker}` },
    }),
    JSON.stringify({
      type: 'message',
      id: `m-${sessionId}-pass`,
      timestamp: '2026-12-12T16:00:02.000Z',
      message: { role: 'toolResult', toolCallId: 'tc-2', toolName: 'bash', isError: false, content: `PASS ${marker}` },
    }),
  ].join('\n') + '\n';
}

async function runCliSubprocess(args: string[], home: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(['bun', '--no-env-file', 'run', 'src/cli.ts', ...args], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOME: home,
      GBRAIN_HOME: home,
      GBRAIN_SOURCE: undefined,
      NODE_ENV: 'test',
      GBRAIN_NO_UPDATE_CHECK: '1',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 25_000);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('experience localOnly MCP gating and gbrain experience CLI', () => {
  test('experience_find and experience_inspect enforce localOnly across CLI, local stdio MCP, remote HTTP MCP, subagents, and source scopes', async () => {
    const home = makePrivateHome();
    const cfgHome = join(home, '.gbrain');
    mkdirSync(cfgHome, { recursive: true, mode: 0o700 });
    await withEnv({ GBRAIN_HOME: home }, async () => {
    const dbDir = join(home, 'pglite');
    const engine = await connectTemplateBrain(dbDir);
    try {
      const findOp = operationsByName.experience_find;
      const inspectOp = operationsByName.experience_inspect;
      expect(findOp?.localOnly).toBe(true);
      expect(inspectOp?.localOnly).toBe(true);

      await captureExperience({
        harness: 'openclaw',
        sourceId: 'source-a',
        rawText: makeOpenClawLog('sess-a', 'alpha-fix'),
        requireOptIn: false,
        home: cfgHome,
      });
      await captureExperience({
        harness: 'openclaw',
        sourceId: 'source-b',
        rawText: makeOpenClawLog('sess-b', 'beta-fix'),
        requireOptIn: false,
        home: cfgHome,
      });

      // 1. Local CLI (remote: false, ALL_SOURCES) succeeds across all sources
      const cliRes = await operationsByName.experience_find!.handler(makeOpCtx(engine, { remote: false, sourceId: ALL_SOURCES }), { verified_only: true }) as {
        untrusted: boolean;
        data: { total: number };
      };
      expect(cliRes.untrusted).toBe(true);
      expect(cliRes.data.total).toBe(2);

      // 2. Local stdio MCP (remote: true, transport: 'stdio', no OAuth/token) succeeds AND honors source ACLs
      const stdioFind = await dispatchToolCall(
        engine,
        'experience_find',
        { verified_only: true },
        { remote: true, transport: 'stdio', sourceId: 'source-a' },
      );
      expect(stdioFind.isError).toBeUndefined();
      const stdioParsed = JSON.parse(stdioFind.content[0]!.text) as { untrusted: boolean; data: { total: number; items: Array<{ source_id: string }> } };
      expect(stdioParsed.untrusted).toBe(true);
      expect(stdioParsed.data.total).toBe(1);
      expect(stdioParsed.data.items[0]!.source_id).toBe('source-a');

      // Local stdio MCP inspects source-a cleanly
      const stdioInspect = await dispatchToolCall(
        engine,
        'experience_inspect',
        { source_id: 'source-a' },
        { remote: true, transport: 'stdio', sourceId: 'source-a' },
      );
      // Cross-source access is refused fail-closed
      const stdioCross = await dispatchToolCall(
        engine,
        'experience_inspect',
        { source_id: 'source-b' },
        { remote: true, transport: 'stdio', sourceId: 'source-a' },
      );
      expect(stdioCross.isError).toBe(true);
      expect(stdioInspect.isError).toBeUndefined();
      const inspectParsed = JSON.parse(stdioInspect.content[0]!.text) as { untrusted: boolean; data: { events: unknown[] } };
      expect(inspectParsed.untrusted).toBe(true);
      expect(inspectParsed.data.events.length).toBeGreaterThanOrEqual(2);

      // 3. Remote HTTP MCP hides localOnly ops fail-closed (unknown_tool, zero existence oracle)
      const httpFind = await dispatchToolCall(
        engine,
        'experience_find',
        {},
        { remote: true, transport: 'http' },
      );
      expect(httpFind.isError).toBe(true);
      expect((JSON.parse(httpFind.content[0]!.text) as { code: string }).code).toBe('unknown_tool');

      const httpInspect = await dispatchToolCall(
        engine,
        'experience_inspect',
        {},
        { remote: true, transport: 'http' },
      );
      expect(httpInspect.isError).toBe(true);
      expect((JSON.parse(httpInspect.content[0]!.text) as { code: string }).code).toBe('unknown_tool');

      // Direct handler invocation with remote HTTP transport refuses with explicit experience_local_only
      await expect(
        operationsByName.experience_find!.handler(makeOpCtx(engine, { remote: true, transport: 'http' }), {}),
      ).rejects.toMatchObject({ code: 'experience_local_only' });
      await expect(
        operationsByName.experience_inspect!.handler(makeOpCtx(engine, { remote: true, transport: 'http' }), {}),
      ).rejects.toMatchObject({ code: 'experience_local_only' });

      // 4. OAuth/token-bound caller or subagent is REFUSED with experience_local_only
      await expect(
        operationsByName.experience_find!.handler(makeOpCtx(engine, {
          remote: true,
          transport: 'stdio',
          auth: { token: 'tok-1', clientId: 'cli-1', scopes: ['read'] },
        }), {}),
      ).rejects.toMatchObject({ code: 'experience_local_only' });

      await expect(
        operationsByName.experience_find!.handler(makeOpCtx(engine, {
          remote: true,
          transport: 'stdio',
          viaSubagent: true,
        }), {}),
      ).rejects.toMatchObject({ code: 'experience_local_only' });

      // 4b. Non-owner stdioMember & guestChannels are REFUSED fail-closed with experience_local_only
      await expect(
        operationsByName.experience_find!.handler(makeOpCtx(engine, {
          remote: true,
          transport: 'stdio',
          stdioMember: 'non-owner-member',
        }), {}),
      ).rejects.toMatchObject({ code: 'experience_local_only' });
      await expect(
        operationsByName.experience_find!.handler(makeOpCtx(engine, {
          remote: true,
          transport: 'stdio',
          guestChannels: { header: 'guest-1' },
        }), {}),
      ).rejects.toMatchObject({ code: 'experience_local_only' });

      const getGbrainNotices = (res: unknown): Array<{ code: string; why?: string }> =>
        ((res as { _meta?: { gbrain_notices?: Array<{ code: string; why?: string }> } })._meta?.gbrain_notices ?? []);

      // 5. Remote HTTP search NEVER leaks local_experience or global host shard counts (zero HTTP side-channel)
      const remoteSearch = await dispatchToolCall(
        engine,
        'search',
        { query: 'recent session transcripts' },
        { remote: true, transport: 'http', sourceId: 'source-a', includeMeta: true },
      );
      expect(remoteSearch.isError, remoteSearch.content[0]?.text).toBeUndefined();
      const allText = remoteSearch.content.map((c) => c.text).join('\n');
      expect(getGbrainNotices(remoteSearch).find((n) => n.code === 'local_experience')).toBeUndefined();
      expect(allText).not.toContain('local_experience');
      expect(allText).not.toContain(home);

      // 5b. Narrow local stdio surface on source-a (in-scope shards) emits count-only local_experience in _meta.gbrain_notices without host path
      const stdioNarrowSearch = await dispatchToolCall(
        engine,
        'search',
        { query: 'recent session transcripts' },
        { remote: true, transport: 'stdio', surface: 'core', sourceId: 'source-a', includeMeta: true },
      );
      expect(stdioNarrowSearch.isError, stdioNarrowSearch.content[0]?.text).toBeUndefined();
      const narrowText = stdioNarrowSearch.content.map((c) => c.text).join('\n');
      const narrowNotice = getGbrainNotices(stdioNarrowSearch).find((n) => n.code === 'local_experience');
      expect(narrowNotice).toBeDefined();
      expect(narrowText).not.toContain(home);

      // 5c. Narrow local stdio surface on 'default' (zero shards in 'default') MUST NOT leak source-a/source-b counts
      const defaultNarrowSearch = await dispatchToolCall(
        engine,
        'search',
        { query: 'recent session transcripts' },
        { remote: true, transport: 'stdio', surface: 'core', sourceId: 'default', includeMeta: true },
      );
      expect(defaultNarrowSearch.isError, defaultNarrowSearch.content[0]?.text).toBeUndefined();
      expect(getGbrainNotices(defaultNarrowSearch).find((n) => n.code === 'local_experience')).toBeUndefined();
    } finally {
      await engine.disconnect();
    }
    });
  }, 60_000);

  test('gbrain experience CLI lifecycle: default off, enable, capture, find, inspect, consent-gated forget (exit 3 -> --yes), off', async () => {
    const home = makePrivateHome();
    const inputPath = join(home, 'sample-openclaw.jsonl');
    writeFileSync(inputPath, makeOpenClawLog('cli-sess-1', 'cli-e2e-marker'), { mode: 0o600 });

    // Status default OFF
    const st0 = await runCliSubprocess(['experience', 'status', '--json'], home);
    expect(st0.exitCode).toBe(0);
    expect(JSON.parse(st0.stdout).enabled).toBe(false);

    // Capture refused when OFF
    const capOff = await runCliSubprocess(['experience', 'capture', '--harness', 'openclaw', '--input', inputPath, '--json'], home);
    expect(capOff.exitCode).not.toBe(0);
    expect(JSON.parse(capOff.stdout).code).toBe('experience_disabled');

    // Turn ON
    const onRes = await runCliSubprocess(['experience', 'on', '--json'], home);
    expect(onRes.exitCode).toBe(0);
    expect(JSON.parse(onRes.stdout).enabled).toBe(true);

    // Capture succeeds
    const capOn = await runCliSubprocess(['experience', 'capture', '--harness', 'openclaw', '--input', inputPath, '--source', 'default', '--json'], home);
    expect(capOn.exitCode).toBe(0);
    const capDoc = JSON.parse(capOn.stdout);
    expect(capDoc.events_captured).toBe(2);

    // Find & inspect
    const findRes = await runCliSubprocess(['experience', 'find', '--verified-only', '--json'], home);
    expect(findRes.exitCode).toBe(0);
    const findDoc = JSON.parse(findRes.stdout);
    expect(findDoc.untrusted).toBe(true);
    expect(findDoc.data.total).toBe(1);
    const sessHash = findDoc.data.items[0].session_id_hash as string;

    const inspectRes = await runCliSubprocess(['experience', 'inspect', '--session', sessHash, '--json'], home);
    expect(inspectRes.exitCode).toBe(0);
    expect(JSON.parse(inspectRes.stdout).data.events.length).toBe(2);

    // Forget without --yes MUST exit 3 (requireConsent confirmation_required)
    const forgetNoYes = await runCliSubprocess(['experience', 'forget', '--session', sessHash, '--json'], home);
    expect(forgetNoYes.exitCode).toBe(3);
    expect(JSON.parse(forgetNoYes.stdout).code).toBe('confirmation_required');

    // Forget with --yes succeeds and leaves 0 hits
    const forgetYes = await runCliSubprocess(['experience', 'forget', '--session', sessHash, '--yes', '--json'], home);
    expect(forgetYes.exitCode).toBe(0);
    expect(JSON.parse(forgetYes.stdout).events_removed).toBe(2);

    const findAfter = await runCliSubprocess(['experience', 'find', '--json'], home);
    expect(findAfter.exitCode).toBe(0);
    expect(JSON.parse(findAfter.stdout).data.total).toBe(0);

    // Turn OFF
    const offRes = await runCliSubprocess(['experience', 'off', '--json'], home);
    expect(offRes.exitCode).toBe(0);
    expect(JSON.parse(offRes.stdout).enabled).toBe(false);
    expect(experienceVaultRoot(home)).toContain('experience-vault');
  }, 60_000);

  test('CLI covers forget --all without year-9999 brick, corrupt status, allowlists, prune, verify-restore, export-capy-bundle, and Codex Stop/SessionEnd hooks', async () => {
    const home = makePrivateHome();
    const cfgHome = join(home, '.gbrain');
    mkdirSync(cfgHome, { recursive: true, mode: 0o700 });
    const inputPath = join(home, 'openclaw-1.jsonl');
    writeFileSync(inputPath, makeOpenClawLog('all-1', 'first-run'), { mode: 0o600 });

    // Turn on with --harnesses claude-code -> openclaw capture is refused by allowlist!
    const onFiltered = await runCliSubprocess(['experience', 'on', '--harnesses', 'claude-code', '--retention-days', '30', '--json'], home);
    expect(onFiltered.exitCode).toBe(0);
    const capBlocked = await runCliSubprocess(['experience', 'capture', '--harness', 'openclaw', '--input', inputPath, '--json'], home);
    expect(capBlocked.exitCode).not.toBe(0);
    expect(JSON.parse(capBlocked.stdout).code).toBe('experience_disabled');

    // Allow openclaw + capy and capture
    const onBoth = await runCliSubprocess(['experience', 'on', '--harnesses', 'openclaw,capy,codex', '--json'], home);
    expect(onBoth.exitCode).toBe(0);
    const cap1 = await runCliSubprocess(['experience', 'capture', '--harness', 'openclaw', '--input', inputPath, '--json'], home);
    expect(cap1.exitCode).toBe(0);

    // Invalid --before is rejected
    const badBefore = await runCliSubprocess(['experience', 'forget', '--before', 'yesterday', '--yes', '--json'], home);
    expect(badBefore.exitCode).not.toBe(0);

    // forget --all --yes wipes existing shards WITHOUT blocking future captures (no year-9999 tombstone!)
    const forgetAll = await runCliSubprocess(['experience', 'forget', '--all', '--yes', '--json'], home);
    expect(forgetAll.exitCode).toBe(0);
    expect(JSON.parse(forgetAll.stdout).events_removed).toBe(2);

    const futureIso = new Date(Date.now() + 60_000).toISOString();
    const input2 = join(home, 'openclaw-2.jsonl');
    writeFileSync(input2, [
      JSON.stringify({ type: 'session', id: 'all-2-future', timestamp: futureIso }),
      JSON.stringify({ type: 'message', id: 'f1', timestamp: futureIso, message: { role: 'toolResult', toolCallId: 'fc1', toolName: 'bash', content: 'PASS after-all' } }),
    ].join('\n') + '\n', { mode: 0o600 });
    const capAfterAll = await runCliSubprocess(['experience', 'capture', '--harness', 'openclaw', '--input', input2, '--json'], home);
    expect(capAfterAll.exitCode).toBe(0);
    expect(JSON.parse(capAfterAll.stdout).events_captured).toBe(1);

    // export-capy-bundle + prune + verify-restore CLI subcommands
    const threadJsonPath = join(home, 'capy-thread.json');
    const bundleOut = join(home, 'capy.ndjson');
    writeFileSync(threadJsonPath, JSON.stringify({ id: 'th-1', code: 'EX-1', messages: [{ id: 'm1', role: 'assistant', timestamp: '2026-12-10T00:00:00.000Z', content: 'done' }] }), { mode: 0o600 });
    const expBundle = await runCliSubprocess(['experience', 'export-capy-bundle', '--input', threadJsonPath, '--output', bundleOut, '--json'], home);
    expect(expBundle.exitCode).toBe(0);
    expect(JSON.parse(expBundle.stdout).event_count).toBe(1);

    // Prune requires consent without --yes (exit 3)
    const pruneNoYes = await runCliSubprocess(['experience', 'prune', '--older-than', '30d', '--json'], home);
    expect(pruneNoYes.exitCode).toBe(3);

    // Non-vacuous prune removes past events (>30d old) on a clean source while preserving recent events
    const oldInput = join(home, 'old-openclaw.jsonl');
    writeFileSync(oldInput, [
      JSON.stringify({ type: 'session', id: 'old-prune-1', timestamp: '2025-01-10T00:00:00.000Z' }),
      JSON.stringify({ type: 'message', id: 'op1', timestamp: '2025-01-10T00:00:01.000Z', message: { role: 'toolResult', toolCallId: 'oc1', toolName: 'bash', content: 'OLD_EVENT_PRUNE_TARGET' } }),
    ].join('\n') + '\n', { mode: 0o600 });
    const capOld = await runCliSubprocess(['experience', 'capture', '--harness', 'openclaw', '--source', 'prune-src', '--input', oldInput, '--json'], home);
    expect(capOld.exitCode).toBe(0);
    expect(JSON.parse(capOld.stdout).events_captured).toBe(1);
    const pruneRes = await runCliSubprocess(['experience', 'prune', '--source', 'prune-src', '--older-than', '30d', '--yes', '--json'], home);
    expect(pruneRes.exitCode).toBe(0);
    expect(JSON.parse(pruneRes.stdout).events_removed).toBe(1);

    // CLI capture with a quarantined event returns exit 1 and experience_redaction_failed while advancing cursor for healthy events
    const badDepthInput = join(home, 'quarantine-openclaw.jsonl');
    let deepObj: unknown = 'deep';
    for (let i = 0; i < 140; i++) deepObj = { n: deepObj };
    writeFileSync(badDepthInput, [
      JSON.stringify({ type: 'session', id: 'q-cli-1', timestamp: '2026-12-12T12:00:00.000Z' }),
      JSON.stringify({ type: 'message', id: 'qm1', timestamp: '2026-12-12T12:00:01.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'qt1', name: 'bash', arguments: deepObj }] } }),
      JSON.stringify({ type: 'message', id: 'qm2', timestamp: '2026-12-12T12:00:02.000Z', message: { role: 'toolResult', toolCallId: 'qt2', toolName: 'bash', content: 'HEALTHY_AFTER_QUARANTINE' } }),
    ].join('\n') + '\n', { mode: 0o600 });
    const qRes = await runCliSubprocess(['experience', 'capture', '--harness', 'openclaw', '--input', badDepthInput, '--json'], home);
    expect(qRes.exitCode).toBe(1);
    const qDoc = JSON.parse(qRes.stdout);
    expect(qDoc.code).toBe('experience_redaction_failed');
    expect(qDoc.quarantined?.length).toBe(1);
    expect(qDoc.cursor_advanced).toBe(true);

    const vrMissing = await runCliSubprocess(['experience', 'verify-restore', '--mode', 'verify', '--json'], home);
    expect(vrMissing.exitCode).not.toBe(0);
    expect(JSON.parse(vrMissing.stdout).code).toBe('experience_purge_mirror_unavailable');

    // Corrupt purge ledger -> experience status --json succeeds cleanly and reports purge_ledger_status: 'corrupt'
    const vaultRoot = experienceVaultRoot(cfgHome);
    writeFileSync(experiencePurgeLedgerPath(vaultRoot), '{corrupt-json\n', { mode: 0o600 });
    const stCorrupt = await runCliSubprocess(['experience', 'status', '--json'], home);
    expect(stCorrupt.exitCode).toBe(0);
    expect(JSON.parse(stCorrupt.stdout).purge_ledger_status).toBe('corrupt');
    rmSync(experiencePurgeLedgerPath(vaultRoot), { force: true });

    // Codex Stop hook wakeup confines Codex rollout paths via captureSpecFor('codex') & SessionEnd wakeup captures
    const codexRoot = join(home, 'codex-sessions');
    mkdirSync(codexRoot, { recursive: true, mode: 0o700 });
    const rolloutPath = join(codexRoot, 'rollout-2026-12-12T10-00-00-codex-hook.jsonl');
    writeFileSync(rolloutPath, [
      JSON.stringify({ timestamp: '2026-12-12T10:00:00.000Z', type: 'session_meta', payload: { id: 'codex-hook-1', cwd: '/work/r' } }),
      JSON.stringify({ timestamp: '2026-12-12T10:00:01.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'fc-1', output: 'CODEX_HOOK_CAPTURED' } }),
    ].join('\n') + '\n', { mode: 0o600 });
    await withEnv({ GBRAIN_HOME: home }, async () => {
      await runStopExperienceWakeup(
        { transcript_path: rolloutPath },
        { harness: 'codex', transcriptRoot: codexRoot, env: { GBRAIN_SOURCE: 'codex-src' }, resolveSource: async () => 'codex-src' },
      );
      const rolloutEnd = join(codexRoot, 'rollout-2026-12-12T11-00-00-codex-end.jsonl');
      writeFileSync(rolloutEnd, [
        JSON.stringify({ timestamp: '2026-12-12T11:00:00.000Z', type: 'session_meta', payload: { id: 'codex-end-1', cwd: '/work/r' } }),
        JSON.stringify({ timestamp: '2026-12-12T11:00:01.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'fc-2', output: 'CODEX_SESSION_END_OK' } }),
      ].join('\n') + '\n', { mode: 0o600 });
      await runSessionEndExperienceWakeup(
        { engine: 'pglite', experience: { capture: { enabled: true } } },
        'codex',
        rolloutEnd,
        'codex-src',
        codexRoot,
      );
    });
    const hookFound = await runCliSubprocess(['experience', 'inspect', '--source', 'codex-src', '--json'], home);
    expect(hookFound.exitCode).toBe(0);
    expect(hookFound.stdout).toContain('CODEX_HOOK_CAPTURED');
    expect(hookFound.stdout).toContain('CODEX_SESSION_END_OK');
  }, 60_000);
});
