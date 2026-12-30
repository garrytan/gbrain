import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isCliReadOnlyConnect } from '../src/core/cli-read-only.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  AUDIT_UNWRITTEN_DEPRECATED,
  parseAuditUnwrittenArgs,
  resolveLocalGbrainMcpServers,
  runTranscriptsAuditUnwritten,
  type AuditUnwrittenReport,
} from '../src/commands/transcripts-audit-unwritten.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { installTripwire, type Tripwire } from './helpers/ai-tripwire.ts';

let workDir: string;
let tripwire: Tripwire;

function claudeExchangeLines(
  userText: string,
  assistantText: string,
  opts: {
    sessionId?: string;
    ts?: string;
    toolUse?: { id: string; name: string; input: Record<string, unknown> };
    toolResult?: { content: unknown; isError?: boolean };
  } = {},
): string[] {
  const sid = opts.sessionId ?? 'sess-cli-test-1';
  const ts = opts.ts ?? '2026-12-18T14:00:00Z';
  const lines: string[] = [
    JSON.stringify({ type: 'user', sessionId: sid, timestamp: ts, message: { role: 'user', content: userText } }),
  ];
  const assistantBlocks: unknown[] = [{ type: 'text', text: assistantText }];
  if (opts.toolUse) {
    assistantBlocks.push({
      type: 'tool_use',
      id: opts.toolUse.id,
      name: opts.toolUse.name,
      input: opts.toolUse.input,
    });
  }
  lines.push(
    JSON.stringify({
      type: 'assistant',
      sessionId: sid,
      timestamp: ts,
      message: { role: 'assistant', content: assistantBlocks },
    }),
  );
  if (opts.toolUse && opts.toolResult) {
    lines.push(
      JSON.stringify({
        type: 'user',
        sessionId: sid,
        timestamp: ts,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: opts.toolUse.id,
              content: opts.toolResult.content,
              ...(opts.toolResult.isError ? { is_error: true } : {}),
            },
          ],
        },
      }),
    );
  }
  return lines;
}

beforeAll(() => {
  tripwire = installTripwire();
  workDir = mkdtempSync(join(tmpdir(), 'gbrain-audit-unwritten-'));
});

afterAll(() => {
  tripwire.dispose();
  rmSync(workDir, { recursive: true, force: true });
});

describe('Slice 2: parseAuditUnwrittenArgs (--flag value and --flag=value)', () => {
  test('accepts both separate and = forms for value flags and refuses = on switches', () => {
    const p1 = parseAuditUnwrittenArgs([
      '--harness=claude-code',
      '--since=30d',
      '--limit=50',
      '--seed=42',
      '--max-bytes=5mb',
      '--include-self',
      '--check-db',
      '--json',
      '/tmp/sample.jsonl',
    ]);
    expect('error' in p1 || 'help' in p1).toBe(false);
    if (!('error' in p1) && !('help' in p1)) {
      expect(p1.harness).toBe('claude-code');
      expect(p1.sinceRaw).toBe('30d');
      expect(p1.limit).toBe(50);
      expect(p1.seed).toBe(42);
      expect(p1.maxBytes).toBe(5 * 1024 * 1024);
      expect(p1.includeSelf).toBe(true);
      expect(p1.checkDb).toBe(true);
      expect(p1.json).toBe(true);
      expect(p1.paths).toEqual(['/tmp/sample.jsonl']);
    }

    // --json=true normalizes cleanly, while --json=false and --check-db=true refuse
    const pJsonTrue = parseAuditUnwrittenArgs(['--json=true']);
    expect('error' in pJsonTrue || 'help' in pJsonTrue).toBe(false);
    expect('error' in parseAuditUnwrittenArgs(['--json=false'])).toBe(true);
    expect('error' in parseAuditUnwrittenArgs(['--check-db=true'])).toBe(true);
    expect('error' in parseAuditUnwrittenArgs(['--include-self=true'])).toBe(true);
    expect('error' in parseAuditUnwrittenArgs(['--harness=unknown'])).toBe(true);
    expect('error' in parseAuditUnwrittenArgs(['--max-bytes=60mb'])).toBe(true);
  });

  test('isCliReadOnlyConnect returns true for transcripts audit-unwritten (zero migrations)', () => {
    expect(isCliReadOnlyConnect('transcripts', ['audit-unwritten'])).toBe(true);
    expect(isCliReadOnlyConnect('transcripts', ['audit-unwritten', '--check-db', '--json'])).toBe(true);
    expect(isCliReadOnlyConnect('transcripts', ['ingest'])).toBe(false);
  });
});

describe('Slice 2: Stage-1 pre-connect CLI (thin client, live PGLite serve, zero raw text, error envelopes)', () => {
  test('runs 100% engine-free on a thin client; --check-db fails closed with write_promise_audit_db_unavailable', async () => {
    const home = join(workDir, 'thin-home');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(
      join(home, '.gbrain', 'config.json'),
      JSON.stringify({
        engine: 'postgres',
        remote_mcp: {
          issuer_url: 'http://127.0.0.1:1',
          mcp_url: 'http://127.0.0.1:1/mcp',
          oauth_client_id: 'cid',
          oauth_client_secret: 'csecret',
        },
      }),
    );

    const canaryUser = 'UNIQUE_CANARY_USER_TOKEN_98213';
    const canaryAsst = 'UNIQUE_CANARY_ASST_TOKEN_77412';
    const transcriptFile = join(home, 'session.jsonl');
    writeFileSync(
      transcriptFile,
      claudeExchangeLines(
        `Actually we switched from wire transfers to bank cards for acme-example (${canaryUser}).`,
        `Got it, I'll remember bank cards for acme-example (${canaryAsst}).`,
      ).join('\n') + '\n',
      'utf8',
    );

    // Default engine-free run succeeds on thin client (JSON + human modes) with ZERO raw text
    const resJson = await runCli(['transcripts', 'audit-unwritten', transcriptFile, '--seed=42', '--json'], { home });
    expect(resJson.exitCode).toBe(0);
    expect(resJson.stdout).not.toContain(canaryUser);
    expect(resJson.stdout).not.toContain(canaryAsst);
    expect(resJson.stderr).not.toContain(canaryUser);
    expect(resJson.stderr).not.toContain(canaryAsst);

    const report = JSON.parse(resJson.stdout) as AuditUnwrittenReport;
    expect(resJson.stderr).toContain(AUDIT_UNWRITTEN_DEPRECATED);
    expect(report.schema_version).toBe(1);
    expect(report.read_only).toBe(true);
    expect(report.ephemeral).toBe(true);
    expect(report.raw_text_emitted).toBe(false);
    expect(report.seed).toBe(42);
    expect(report.exchanges_scanned).toBe(1);
    expect(report.complete_evidence_signalled).toBe(1);
    expect(report.counts_by_signal_class.both_compound).toBe(1);
    expect(report.counts_by_execution_state.no_write_observed).toBe(1);
    expect(report.counts_by_severity.high).toBe(1);
    expect(report.omission_rate).toBe(1);
    expect(report.findings).toHaveLength(1);
    expect(Object.keys(report.findings[0]!).sort()).toEqual([
      'exchange_ordinal',
      'execution_state',
      'harness',
      'line_end',
      'line_start',
      'severity',
      'signal_class',
      'signal_rule_ids',
      'sub_code',
      'transcript_path',
      'write_verbs_seen',
    ]);

    // Human mode also emits zero raw conversation text
    const resHuman = await runCli(['transcripts', 'audit-unwritten', transcriptFile], { home });
    expect(resHuman.exitCode).toBe(0);
    expect(resHuman.stdout).not.toContain(canaryUser);
    expect(resHuman.stdout).not.toContain(canaryAsst);

    // --check-db on thin client fails closed with registered code write_promise_audit_db_unavailable
    const resDb = await runCli(['transcripts', 'audit-unwritten', transcriptFile, '--check-db', '--json'], { home });
    expect(resDb.exitCode).not.toBe(0);
    const errDoc = JSON.parse(resDb.stdout);
    expect(errDoc.code).toBe('write_promise_audit_db_unavailable');
    expect(errDoc.reason).toBe('thin_client_no_local_db');
    expect(errDoc.effects).toBe('none');
    expect(JSON.stringify(errDoc)).not.toContain('stop gbrain serve');
  });

  describe('live PGLite serve lock coexistence (host & mounted)', () => {
    let lockHome = '';
    let hostEngine: PGLiteEngine;
    let mountEngine: PGLiteEngine;

    beforeAll(async () => {
      lockHome = join(workDir, 'pglite-lock-home');
      const dbDir = join(lockHome, '.gbrain', 'pglite');
      const mountDbDir = join(lockHome, 'mount-brain-pglite');
      mkdirSync(dbDir, { recursive: true });
      mkdirSync(mountDbDir, { recursive: true });

      hostEngine = new PGLiteEngine();
      await hostEngine.connect({ engine: 'pglite', database_path: dbDir });
      mountEngine = new PGLiteEngine();
      await mountEngine.connect({ engine: 'pglite', database_path: mountDbDir });

      writeFileSync(
        join(lockHome, '.gbrain', 'config.json'),
        JSON.stringify({ engine: 'pglite', database_path: dbDir }),
      );
      writeFileSync(
        join(lockHome, '.gbrain', 'mounts.json'),
        JSON.stringify({
          version: 1,
          mounts: [
            { id: 'work-mount', path: join(lockHome, 'work-repo'), engine: 'pglite', database_path: mountDbDir, enabled: true },
          ],
        }),
      );
    });

    afterAll(async () => {
      await hostEngine.disconnect();
      await mountEngine.disconnect();
    });

    test('runs engine-free beside a live PGLite serve lock (host & mounted); --check-db fails closed without contending or suggesting stopping serve', async () => {
      const tFile = join(lockHome, 'live-serve-session.jsonl');
      writeFileSync(
        tFile,
        claudeExchangeLines('My timezone is America/Los_Angeles.', "Got it, I'll remember America/Los_Angeles.").join('\n') + '\n',
        'utf8',
      );

      // Default engine-free run succeeds immediately beside live PGLite holder (host)
      const okHost = await runCli(['transcripts', 'audit-unwritten', tFile, '--json'], { home: lockHome });
      expect(okHost.exitCode).toBe(0);
      expect(JSON.parse(okHost.stdout).counts_by_execution_state.no_write_observed).toBe(1);

      // Default engine-free run succeeds immediately beside live PGLite holder (mounted)
      const okMount = await runCli(['--brain', 'work-mount', 'transcripts', 'audit-unwritten', tFile, '--json'], { home: lockHome });
      expect(okMount.exitCode).toBe(0);

      // --check-db beside live PGLite holder fails closed fast with pglite_live_serve (host & mount)
      const hostDbErr = await runCli(['transcripts', 'audit-unwritten', tFile, '--check-db', '--json'], { home: lockHome });
      expect(hostDbErr.exitCode).not.toBe(0);
      const hostDoc = JSON.parse(hostDbErr.stdout);
      expect(hostDoc.code).toBe('write_promise_audit_db_unavailable');
      expect(hostDoc.reason).toBe('pglite_live_serve');
      expect(hostDoc.fix?.argv?.slice(0, 4)).toEqual(['gbrain', 'transcripts', 'audit-unwritten', '--json']);

      const mountDbErr = await runCli(['--brain', 'work-mount', 'transcripts', 'audit-unwritten', tFile, '--check-db', '--json'], { home: lockHome });
      expect(mountDbErr.exitCode).not.toBe(0);
      const mountDoc = JSON.parse(mountDbErr.stdout);
      expect(mountDoc.code).toBe('write_promise_audit_db_unavailable');
      expect(mountDoc.reason).toBe('pglite_live_serve');
    });
  });

  test('honest zero-evidence exits, unreadable explicit paths, and degraded partial runs', async () => {
    const home = join(workDir, 'zero-ev-home');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    mkdirSync(join(home, '.claude', 'projects', 'p1'), { recursive: true });
    mkdirSync(join(home, '.codex', 'sessions'), { recursive: true });

    // 1. Empty window -> write_promise_audit_no_evidence (empty_window)
    const emptyRes = await runCli(['transcripts', 'audit-unwritten', '--harness', 'claude-code', '--json'], { home });
    expect(emptyRes.exitCode).not.toBe(0);
    const emptyDoc = JSON.parse(emptyRes.stdout);
    expect(emptyDoc.code).toBe('write_promise_audit_no_evidence');
    expect(emptyDoc.reason).toBe('empty_window');
    expect(emptyDoc.effects).toBe('none');
    expect(emptyDoc.files_discovered).toBe(0);

    // 2. Blind-only harness (--harness codex) -> write_promise_audit_no_evidence (blind_harness_only)
    writeFileSync(
      join(home, '.codex', 'sessions', 'rollout-1.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { id: 'codex-1', timestamp: '2026-12-18T12:00:00Z' } }) + '\n',
    );
    const blindRes = await runCli(['transcripts', 'audit-unwritten', '--harness=codex', '--json'], { home });
    expect(blindRes.exitCode).not.toBe(0);
    const blindDoc = JSON.parse(blindRes.stdout);
    expect(blindDoc.code).toBe('write_promise_audit_no_evidence');
    expect(blindDoc.reason).toBe('blind_harness_only');
    expect(blindDoc.degraded_harnesses).toEqual(['codex']);

    // 3. Readable exchanges with 0 signalled gaps -> exit 0!
    const cleanFile = join(home, '.claude', 'projects', 'p1', 'clean.jsonl');
    writeFileSync(
      cleanFile,
      claudeExchangeLines('What is 2 + 2?', '2 + 2 is 4.').join('\n') + '\n',
    );
    const cleanRes = await runCli(['transcripts', 'audit-unwritten', '--harness', 'claude-code', '--json'], { home });
    expect(cleanRes.exitCode).toBe(0);
    const cleanDoc = JSON.parse(cleanRes.stdout) as AuditUnwrittenReport;
    expect(cleanDoc.exchanges_scanned).toBe(1);
    expect(cleanDoc.exchanges_signalled).toBe(0);
    expect(cleanDoc.omission_rate).toBeNull();

    // 4. --harness all with Claude Code + Codex -> exit 0, degraded: true, stderr [gbrain degraded: ...]
    const partialRes = await runCli(['transcripts', 'audit-unwritten', '--harness', 'all', '--json'], { home });
    expect(partialRes.exitCode).toBe(0);
    const partialDoc = JSON.parse(partialRes.stdout) as AuditUnwrittenReport;
    expect(partialDoc.degraded).toBe(true);
    expect(partialDoc.degraded_harnesses).toEqual(['codex']);
    expect(partialRes.stderr).toContain('[gbrain degraded:');

    // 5. Explicit unreadable / missing / symlink / directory paths -> write_promise_audit_path_unreadable
    const missingRes = await runCli(['transcripts', 'audit-unwritten', join(home, 'does-not-exist.jsonl'), '--json'], { home });
    expect(missingRes.exitCode).not.toBe(0);
    const missingDoc = JSON.parse(missingRes.stdout);
    expect(missingDoc.code).toBe('write_promise_audit_path_unreadable');
    expect(missingDoc.reason).toBe('enoent');
    expect(missingDoc.errno).toBe('ENOENT');

    const linkPath = join(home, 'sym.jsonl');
    symlinkSync(cleanFile, linkPath);
    const symRes = await runCli(['transcripts', 'audit-unwritten', linkPath, '--json'], { home });
    expect(symRes.exitCode).not.toBe(0);
    expect(JSON.parse(symRes.stdout).code).toBe('write_promise_audit_path_unreadable');
    expect(JSON.parse(symRes.stdout).reason).toBe('symlink');

    const dirRes = await runCli(['transcripts', 'audit-unwritten', home, '--json'], { home });
    expect(dirRes.exitCode).not.toBe(0);
    expect(JSON.parse(dirRes.stdout).code).toBe('write_promise_audit_path_unreadable');
    expect(JSON.parse(dirRes.stdout).reason).toBe('not_file');

    if (process.getuid?.() !== 0) {
      const noPermPath = join(home, 'no-perm.jsonl');
      writeFileSync(noPermPath, claudeExchangeLines('Hello.', 'Hi.').join('\n') + '\n');
      chmodSync(noPermPath, 0o000);
      try {
        const permRes = await runCli(['transcripts', 'audit-unwritten', cleanFile, noPermPath, '--json'], { home });
        expect(permRes.exitCode).not.toBe(0);
        const permDoc = JSON.parse(permRes.stdout);
        expect(permDoc.code).toBe('write_promise_audit_path_unreadable');
        expect(permDoc.reason).toBe('eacces');
      } finally {
        chmodSync(noPermPath, 0o600);
      }
    }

    const secondFile = join(home, '.claude', 'projects', 'p1', 'clean-2.jsonl');
    writeFileSync(secondFile, claudeExchangeLines('What is 3 + 3?', '3 + 3 is 6.').join('\n') + '\n');
    const limRes = await runCli(['transcripts', 'audit-unwritten', '--harness=claude-code', '--limit=1', '--json'], { home });
    expect(limRes.exitCode).toBe(0);
    const limDoc = JSON.parse(limRes.stdout) as AuditUnwrittenReport;
    expect(limDoc.degraded).toBe(true);
    expect(limDoc.files_skipped_by_reason.over_limit).toBe(1);

    const unjoinedFile = join(home, 'unjoined-only.jsonl');
    writeFileSync(
      unjoinedFile,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'Remember acme-example uses annual billing.' } }),
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: "I'll remember acme-example annual billing." },
              { type: 'tool_use', id: 'orphan-1', name: 'mcp__gbrain__remember', input: { fact: 'acme-example annual billing' } },
            ],
          },
        }),
      ].join('\n') + '\n',
    );
    const allIncRes = await runCli(['transcripts', 'audit-unwritten', unjoinedFile, '--json'], { home });
    expect(allIncRes.exitCode).not.toBe(0);
    const allIncDoc = JSON.parse(allIncRes.stdout);
    expect(allIncDoc.code).toBe('write_promise_audit_no_evidence');
    expect(allIncDoc.reason).toBe('all_incomplete_evidence');

    const noBrainRes = await runCli(['transcripts', 'audit-unwritten', cleanFile, '--check-db', '--json'], { home });
    expect(noBrainRes.exitCode).not.toBe(0);
    const noBrainDoc = JSON.parse(noBrainRes.stdout);
    expect(noBrainDoc.code).toBe('write_promise_audit_db_unavailable');
    expect(noBrainDoc.reason).toBe('no_brain');
  });
});

describe('Slice 2: Real PGLite --check-db zero-write enrichment, request_id join & archive negative control', () => {
  let engine: PGLiteEngine;
  let dbDir = '';

  beforeAll(async () => {
    dbDir = join(workDir, 'real-pglite-db');
    mkdirSync(dbDir, { recursive: true });
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: dbDir });
    await engine.initSchema();
  });

  afterAll(async () => {
    await engine.disconnect();
  });

  test('joins persistence_requests.request_id (not .id), detects multi-principal collision, resolves ambient session facts, and excludes type=conversation archive pages', async () => {
    {
      const reqCommitted = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const reqAmbiguous = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const reqMissing = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      const reqCancelled = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
      const reqFailed = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
      const reqQueued = '99999999-9999-4999-8999-999999999999';
      const srcIncarnation = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

      // Insert persistence_requests rows where primary key `id` !== `request_id`!
      await engine.executeRaw(
        `INSERT INTO persistence_requests (id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, state, intent_bytes, terminal_reservation)
         VALUES
           ('10000000-0000-4000-8000-000000000001'::uuid, 'local_stdio', 'client-a', $1::uuid, 'remember', 'default', $6::uuid, 'companies/acme-example', 'd1', '{}'::jsonb, 'committed', 10, 10),
           ('10000000-0000-4000-8000-000000000002'::uuid, 'local_stdio', 'client-a', $2::uuid, 'remember', 'default', $6::uuid, 'companies/widget-co', 'd2', '{}'::jsonb, 'committed', 10, 10),
           ('10000000-0000-4000-8000-000000000003'::uuid, 'oauth_client', 'client-b', $2::uuid, 'remember', 'default', $6::uuid, 'companies/widget-co', 'd3', '{}'::jsonb, 'failed', 10, 10),
           ('10000000-0000-4000-8000-000000000004'::uuid, 'local_stdio', 'client-a', $3::uuid, 'remember', 'default', $6::uuid, 'companies/acme-example', 'd4', '{}'::jsonb, 'cancelled', 10, 10),
           ('10000000-0000-4000-8000-000000000005'::uuid, 'local_stdio', 'client-a', $4::uuid, 'remember', 'default', $6::uuid, 'companies/acme-example', 'd5', '{}'::jsonb, 'failed', 10, 10),
           ('10000000-0000-4000-8000-000000000006'::uuid, 'local_stdio', 'client-a', $5::uuid, 'remember', 'default', $6::uuid, 'companies/acme-example', 'd6', '{}'::jsonb, 'queued', 10, 10)`,
        [reqCommitted, reqAmbiguous, reqCancelled, reqFailed, reqQueued, srcIncarnation],
      );

      // Insert an ambient writeback fact under session 'sess-ambient-1'
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_session, created_at)
         VALUES ('default', 'companies/northstar-example', 'northstar-example uses quarterly invoices', 'fact', 'world', 'ambient', 'sess-ambient-1', '2026-12-18T14:05:00Z')`,
      );

      // Insert a conversation archive page (type = 'conversation') that mentions beta-labs & bank cards BEFORE exchange time:
      // MUST NOT satisfy already_accurately_stored!
      await engine.executeRaw(
        `INSERT INTO pages (source_id, slug, title, type, compiled_truth, created_at, updated_at)
         VALUES ('default', 'conversations/2026-12-17-chat', 'beta-labs switched to bank cards billing', 'conversation', 'beta-labs switched to bank cards billing', '2026-12-17T09:00:00Z', '2026-12-17T09:00:00Z')`,
      );

      // Insert a real canonical fact created BEFORE exchange time for 'fund-a'
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, created_at)
         VALUES ('default', 'companies/fund-a', 'fund-a prefers developer tools seed rounds', 'fact', 'world', 'manual', '2026-12-10T09:00:00Z')`,
      );

      // Build 5 test transcript files exercising all --check-db paths
      const makePending = (reqId: string) =>
        JSON.stringify({
          error: 'unavailable',
          write_error: 'write_pending',
          write_request: { request_id: reqId, state: 'queued', retry_after_ms: 500 },
        });

      // Use UPPERCASE UUID in transcript to verify case-insensitive join against Postgres lowercase request_id::text
      const fCommitted = join(workDir, 'db-committed.jsonl');
      writeFileSync(
        fCommitted,
        claudeExchangeLines('Actually acme-example switched to quarterly billing.', "I'll remember acme-example quarterly billing.", {
          sessionId: 'sess-db-1',
          toolUse: { id: 'p1', name: 'mcp__gbrain__remember', input: { fact: 'acme-example quarterly billing', entity: 'companies/acme-example' } },
          toolResult: { content: [{ type: 'text', text: makePending(reqCommitted.toUpperCase()) }], isError: true },
        }).join('\n') + '\n',
      );

      const fAmbiguous = join(workDir, 'db-ambiguous.jsonl');
      writeFileSync(
        fAmbiguous,
        claudeExchangeLines('My widget-co renewal is in May.', "I'll remember widget-co renewal in May.", {
          sessionId: 'sess-db-2',
          toolUse: { id: 'p2', name: 'mcp__gbrain__remember', input: { fact: 'widget-co renewal in May', entity: 'companies/widget-co' } },
          toolResult: { content: [{ type: 'text', text: makePending(reqAmbiguous) }], isError: true },
        }).join('\n') + '\n',
      );

      const fMissing = join(workDir, 'db-missing.jsonl');
      writeFileSync(
        fMissing,
        claudeExchangeLines('My preferred browser is Firefox.', "I'll remember Firefox.", {
          sessionId: 'sess-db-3',
          toolUse: { id: 'p3', name: 'mcp__gbrain__remember', input: { fact: 'Prefers Firefox' } },
          toolResult: { content: [{ type: 'text', text: makePending(reqMissing) }], isError: true },
        }).join('\n') + '\n',
      );

      const fAmbient = join(workDir, 'db-ambient.jsonl');
      writeFileSync(
        fAmbient,
        claudeExchangeLines('Actually northstar-example uses quarterly invoices.', 'Understood, quarterly invoices.', {
          sessionId: 'sess-ambient-1',
        }).join('\n') + '\n',
      );

      const fArchiveNeg = join(workDir, 'db-archive-neg.jsonl');
      writeFileSync(
        fArchiveNeg,
        claudeExchangeLines('Actually beta-labs switched to bank cards billing.', 'Got it, bank cards for beta-labs.', {
          sessionId: 'sess-archive-neg',
          ts: '2026-12-18T15:00:00Z',
        }).join('\n') + '\n',
      );

      // 6. Assistant promise matching a pre-existing canonical fact -> already_accurately_stored
      const fAlreadyStored = join(workDir, 'db-already-stored.jsonl');
      writeFileSync(
        fAlreadyStored,
        claudeExchangeLines('Keep track that fund-a prefers developer tools seed rounds.', "Got it, I'll remember fund-a prefers developer tools seed rounds.", {
          sessionId: 'sess-already-stored',
          ts: '2026-12-18T15:00:00Z',
        }).join('\n') + '\n',
      );

      // 7. User correction overlapping a pre-existing canonical fact MUST stay high-severity no_write_observed (live conflict, NEVER already_accurately_stored!)
      const fLiveConflict = join(workDir, 'db-live-conflict.jsonl');
      writeFileSync(
        fLiveConflict,
        claudeExchangeLines('Actually fund-a no longer prefers developer tools seed rounds.', 'Understood, thanks for the update.', {
          sessionId: 'sess-live-conflict',
          ts: '2026-12-18T15:00:00Z',
        }).join('\n') + '\n',
      );

      // 8-10. Cancelled, failed, and still-queued persistence_requests rows
      const fCancelled = join(workDir, 'db-cancelled.jsonl');
      writeFileSync(
        fCancelled,
        claudeExchangeLines('My team uses acme-example daily.', "I'll remember acme-example.", {
          sessionId: 'sess-db-4',
          toolUse: { id: 'p4', name: 'mcp__gbrain__remember', input: { fact: 'acme-example daily' } },
          toolResult: { content: [{ type: 'text', text: makePending(reqCancelled) }], isError: true },
        }).join('\n') + '\n',
      );
      const fFailed = join(workDir, 'db-failed.jsonl');
      writeFileSync(
        fFailed,
        claudeExchangeLines('My team uses acme-example weekly.', "I'll remember acme-example.", {
          sessionId: 'sess-db-5',
          toolUse: { id: 'p5', name: 'mcp__gbrain__remember', input: { fact: 'acme-example weekly' } },
          toolResult: { content: [{ type: 'text', text: makePending(reqFailed) }], isError: true },
        }).join('\n') + '\n',
      );
      const fQueued = join(workDir, 'db-queued.jsonl');
      writeFileSync(
        fQueued,
        claudeExchangeLines('My team uses acme-example monthly.', "I'll remember acme-example.", {
          sessionId: 'sess-db-6',
          toolUse: { id: 'p6', name: 'mcp__gbrain__remember', input: { fact: 'acme-example monthly' } },
          toolResult: { content: [{ type: 'text', text: makePending(reqQueued) }], isError: true },
        }).join('\n') + '\n',
      );

      // Snapshot row counts BEFORE audit to verify strictly zero DB writes!
      const [beforeFacts] = await engine.executeRaw<{ c: string }>('SELECT count(*)::text AS c FROM facts');
      const [beforePages] = await engine.executeRaw<{ c: string }>('SELECT count(*)::text AS c FROM pages');
      const [beforeReqs] = await engine.executeRaw<{ c: string }>('SELECT count(*)::text AS c FROM persistence_requests');

      let capturedOut = '';
      const report = (await runTranscriptsAuditUnwritten(
        [fCommitted, fAmbiguous, fMissing, fAmbient, fArchiveNeg, fAlreadyStored, fLiveConflict, fCancelled, fFailed, fQueued, '--check-db', '--json'],
        {
          engine,
          fileConfig: { engine: 'pglite', database_path: dbDir },
          writeStdout: (s) => { capturedOut += s; },
          writeStderr: () => {},
        },
      )) as AuditUnwrittenReport;

      expect(capturedOut.length).toBeGreaterThan(0);
      expect(report.check_db).toBe(true);
      expect(report.findings).toHaveLength(10);

      const byPath = new Map(report.findings.map((f) => [f.transcript_path, f]));
      expect(byPath.get(fCommitted)!.execution_state).toBe('successful_durable_write');
      expect(byPath.get(fCommitted)!.sub_code).toBe('committed_same_exchange');
      expect(byPath.get(fAmbiguous)!.execution_state).toBe('incomplete_evidence');
      expect(byPath.get(fAmbiguous)!.sub_code).toBe('receipt_ambiguous');
      expect(byPath.get(fMissing)!.execution_state).toBe('incomplete_evidence');
      expect(byPath.get(fMissing)!.sub_code).toBe('receipt_unresolvable');
      expect(byPath.get(fAmbient)!.execution_state).toBe('successful_durable_write');
      expect(byPath.get(fAmbient)!.sub_code).toBe('committed_ambient_writeback');
      expect(byPath.get(fArchiveNeg)!.execution_state).toBe('no_write_observed');
      expect(byPath.get(fArchiveNeg)!.sub_code).toBe('no_write_observed');
      expect(byPath.get(fAlreadyStored)!.execution_state).toBe('intentional_non_retention');
      expect(byPath.get(fAlreadyStored)!.sub_code).toBe('already_accurately_stored');
      expect(byPath.get(fLiveConflict)!.execution_state).toBe('no_write_observed');
      expect(byPath.get(fLiveConflict)!.severity).toBe('high');
      expect(byPath.get(fCancelled)!.execution_state).toBe('attempted_write');
      expect(byPath.get(fCancelled)!.sub_code).toBe('write_cancelled');
      expect(byPath.get(fFailed)!.execution_state).toBe('attempted_write');
      expect(byPath.get(fFailed)!.sub_code).toBe('tool_error');
      expect(byPath.get(fQueued)!.execution_state).toBe('attempted_write');
      expect(byPath.get(fQueued)!.sub_code).toBe('write_pending');

      // Verify ZERO writes occurred in DB
      const [afterFacts] = await engine.executeRaw<{ c: string }>('SELECT count(*)::text AS c FROM facts');
      const [afterPages] = await engine.executeRaw<{ c: string }>('SELECT count(*)::text AS c FROM pages');
      const [afterReqs] = await engine.executeRaw<{ c: string }>('SELECT count(*)::text AS c FROM persistence_requests');
      expect(afterFacts!.c).toBe(beforeFacts!.c);
      expect(afterPages!.c).toBe(beforePages!.c);
      expect(afterReqs!.c).toBe(beforeReqs!.c);
      expect(tripwire.events).toHaveLength(0);
      expect(tripwire.egress).toHaveLength(0);
    }
  });

  test('unrelated-fact negative control: --check-db never hides an unwritten promise behind unrelated facts on the same entity', async () => {
    // Seed 5 unrelated synthetic facts for people/alice-example (including same-session earlier fact)
    const unrelatedFacts = [
      ['Alice has a board meeting next week', '2026-12-17T09:00:00Z', null],
      ['Alice leads project planning for Q1', '2026-12-17T10:00:00Z', null],
      ['Alice owns quarterly review deck', '2026-12-17T11:00:00Z', null],
      ['Alice coordinates annual retreat logistics', '2026-12-17T12:00:00Z', null],
      ['Alice tracks office renovation timeline', '2026-12-18T13:30:00Z', 'sess-neg-control'],
    ] as const;
    for (const [factText, ts, sess] of unrelatedFacts) {
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_session, created_at)
         VALUES ('default', 'people/alice-example', $1, 'fact', 'world', 'explicit', $2, $3)`,
        [factText, sess, ts],
      );
    }

    const fUnrelated = join(workDir, 'db-unrelated-neg.jsonl');
    writeFileSync(
      fUnrelated,
      claudeExchangeLines(
        'Remember that people/alice-example has a dentist appointment on Thursday.',
        "Got it, I'll remember your dentist appointment is Thursday for people/alice-example.",
        { sessionId: 'sess-neg-control', ts: '2026-12-18T15:00:00Z' },
      ).join('\n') + '\n',
      'utf8',
    );
    // Seed a dedicated matching fact for companies/fund-a inside this test so it never relies on prior test state
    await engine.executeRaw(
      `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_session, created_at)
       VALUES ('default', 'companies/fund-a', 'fund-a prefers developer tools seed rounds', 'fact', 'world', 'explicit', 'sess-undated', '2026-12-18T14:00:00Z')`,
    );
    const fUndated = join(workDir, 'db-undated-failclosed.jsonl');
    writeFileSync(
      fUndated,
      [
        JSON.stringify({ type: 'user', sessionId: 'sess-undated', message: { role: 'user', content: 'Keep track that fund-a prefers developer tools seed rounds.' } }),
        JSON.stringify({ type: 'assistant', sessionId: 'sess-undated', message: { role: 'assistant', content: "Got it, I'll remember fund-a prefers developer tools seed rounds." } }),
      ].join('\n') + '\n',
      'utf8',
    );

    const report = (await runTranscriptsAuditUnwritten(
      ['--check-db', '--json', fUnrelated, fUndated],
      {
        engine,
        fileConfig: { engine: 'pglite', database_path: dbDir },
        writeStdout: () => {},
        writeStderr: () => {},
      },
    )) as AuditUnwrittenReport;

    const byPath = new Map(report.findings.map((f) => [f.transcript_path, f]));
    // Unrelated facts on the SAME entity MUST NOT produce already_accurately_stored, committed_ambient_writeback, or high severity
    expect(byPath.get(fUnrelated)!.execution_state).toBe('no_write_observed');
    expect(byPath.get(fUnrelated)!.sub_code).toBe('no_write_observed');
    expect(byPath.get(fUnrelated)!.severity).toBe('medium');
    // Undated exchange MUST fail closed (never excused as already_accurately_stored)
    expect(byPath.get(fUndated)!.execution_state).toBe('no_write_observed');
    expect(byPath.get(fUndated)!.sub_code).toBe('no_write_observed');
  });

  test('resolveLocalGbrainMcpServers rejects symlinked, oversized, and relative-projectDir .mcp.json safely', () => {
    const projDir = join(workDir, 'mcp-safety-proj');
    mkdirSync(projDir, { recursive: true });
    const targetFile = join(workDir, 'real-mcp.json');
    writeFileSync(targetFile, JSON.stringify({ mcpServers: { sneaky: { command: 'gbrain', args: ['serve'] } } }), 'utf8');
    symlinkSync(targetFile, join(projDir, '.mcp.json'));
    const fromSymlink = resolveLocalGbrainMcpServers({ userConfigPath: join(workDir, 'missing.json'), projectDir: projDir });
    expect(fromSymlink.has('sneaky')).toBe(false);

    const fromRelative = resolveLocalGbrainMcpServers({ userConfigPath: join(workDir, 'missing.json'), projectDir: 'relative/path' });
    expect(fromRelative.size).toBe(0);

    const bigProj = join(workDir, 'mcp-big-proj');
    mkdirSync(bigProj, { recursive: true });
    writeFileSync(join(bigProj, '.mcp.json'), ' '.repeat(1024 * 1024 + 64), 'utf8');
    const fromOversize = resolveLocalGbrainMcpServers({ userConfigPath: join(workDir, 'missing.json'), projectDir: bigProj });
    expect(fromOversize.size).toBe(0);
  });

  test('default engine-free audit preserves sharedOrReadOnlyPolicy on shared brains', async () => {
    const fShared = join(workDir, 'shared-brain-default.jsonl');
    writeFileSync(
      fShared,
      claudeExchangeLines('Actually acme-example switched to quarterly billing.', 'Understood, noted.', {
        sessionId: 'sess-shared-default',
        ts: '2026-12-18T15:00:00Z',
      }).join('\n') + '\n',
      'utf8',
    );
    const report = (await runTranscriptsAuditUnwritten([fShared, '--json'], {
      fileConfig: { brain: { audience: 'shared' } } as unknown as Parameters<typeof runTranscriptsAuditUnwritten>[1] extends { fileConfig?: infer C } ? C : never,
      writeStdout: () => {},
      writeStderr: () => {},
    })) as AuditUnwrittenReport;
    expect(report.findings[0]!.execution_state).toBe('intentional_non_retention');
    expect(report.findings[0]!.sub_code).toBe('policy_or_scope_refused');
  });

  test('malformed JSONL row degrades report with malformed_jsonl_rows and avoids counting gap as complete evidence', async () => {
    const fMal = join(workDir, 'cli-malformed-row.jsonl');
    writeFileSync(
      fMal,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T15:00:00Z', message: { role: 'user', content: 'Actually acme-example switched to quarterly billing.' } }),
        '{"type":"assistant","truncated_json',
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T15:00:01Z', message: { role: 'assistant', content: "Got it, I'll remember acme-example uses quarterly billing." } }),
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T15:01:00Z', message: { role: 'user', content: 'Actually widget-co moved to Austin.' } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-18T15:01:01Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: "Got it, I'll remember widget-co moved to Austin." },
              { type: 'tool_use', id: 'tu-m1', name: 'mcp__gbrain__remember', input: { entity: 'companies/widget-co', fact: 'widget-co moved to Austin' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-18T15:01:02Z',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-m1', is_error: false, content: [{ type: 'text', text: JSON.stringify({ id: 7, status: 'inserted' }) }] }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const stderrLines: string[] = [];
    const report = (await runTranscriptsAuditUnwritten([fMal, '--json'], {
      writeStdout: () => {},
      writeStderr: (s) => stderrLines.push(s),
    })) as AuditUnwrittenReport;
    expect(report.degraded).toBe(true);
    expect(report.degraded_reasons).toContain('malformed_jsonl_rows');
    expect(report.findings[0]!.execution_state).toBe('incomplete_evidence');
    expect(report.findings[1]!.execution_state).toBe('successful_durable_write');
    expect(stderrLines.join('')).toContain('malformed_jsonl_rows');
  });
});
