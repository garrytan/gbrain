import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import {
  extractGbrainCliReadSlug,
  extractGbrainCliReadSource,
  inferToolSlugFromInput,
  inferToolSourceIdFromInput,
  isGbrainReadTool,
  isGbrainSecretRevealTool,
} from '../src/core/experience/brain-read-tools.ts';
import {
  EVENT_MAX_SERIALIZED_BYTES,
  POST_REDACTION_OUTPUT_CAP_BYTES,
  PRE_REDACTION_FIELD_CAP_BYTES,
  PROMPT_SUMMARY_MAX_BYTES,
  REDACT_MAX_DEPTH,
  REDACT_MAX_NODES,
  redactObservableBatch,
  type PendingToolCallInfo,
} from '../src/core/experience/redact.ts';
import { extractCitationStubsFromToolResult } from '../src/core/experience/schema.ts';
import { deriveExperienceEventId, hashExperienceOpaqueToken, hashExperienceSessionId } from '../src/core/experience/vault.ts';
import { isSensitiveConfigKey, isSensitiveTraceKey } from '../src/core/sensitive-keys.ts';

const TEST_HMAC_KEY = Buffer.from('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 'hex');

function makeHashSession(harness: 'openclaw' | 'claude-code' | 'codex' | 'capy' = 'openclaw') {
  return (raw: string) => hashExperienceSessionId(TEST_HMAC_KEY, harness, raw);
}

function makeDeriveId() {
  return (opts: Parameters<typeof deriveExperienceEventId>[1]) => deriveExperienceEventId(TEST_HMAC_KEY, opts);
}

function makeHashOpaque() {
  return (domain: 'anchor' | 'stream', sessionIdHash: string, raw: string) =>
    hashExperienceOpaqueToken(TEST_HMAC_KEY, domain, sessionIdHash, raw);
}

describe('PR 1a Pass-3 red-first blockers: redaction & brain-read-tools', () => {
  // P3-1: EchoDictionary same-Map mutation loop exhausts ECHO_MAX_UNIQUE=64
  test('P3-1: slash/quote/backslash Bearer token does not explode EchoDictionary or starve subsequent Bearer echoes', () => {
    const slashBearer = ['base64Tok', 'enAlphaBetaGamma=='].join('/');
    const cleanBearer = ['SECOND', 'CLEAN', 'BEARER', 'TOKEN', 'ALPHA99'].join('_');
    const echoValues = new Map<string, string>();
    const res = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme-example',
      hashSession: makeHashSession('openclaw'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      echoValues,
      records: [
        {
          kind: 'tool_result',
          timestamp: '2026-12-12T10:00:00.000Z',
          raw_session_id: 's-p3-1',
          tool_name: 'bash',
          raw_stdout: 'Authorization: Bearer ' + slashBearer + '\nquoted: "a\\b/c"',
        },
        {
          kind: 'tool_result',
          timestamp: '2026-12-12T10:00:01.000Z',
          raw_session_id: 's-p3-1',
          tool_name: 'bash',
          raw_stdout: 'Authorization: Bearer ' + cleanBearer,
        },
        {
          kind: 'assistant_message',
          timestamp: '2026-12-12T10:00:02.000Z',
          raw_session_id: 's-p3-1',
          text: 'Echoed clean token: ' + cleanBearer + ' and slash token: ' + slashBearer,
        },
      ],
    });
    expect(res.quarantined).toHaveLength(0);
    // Single slash-bearing token must NOT explode the shared EchoDictionary into hundreds of variants
    expect(echoValues.size).toBeLessThan(32);
    const msg = res.events[2]!.text ?? '';
    expect(msg).not.toContain(cleanBearer);
    expect(msg).not.toContain(slashBearer);
    expect(msg).toContain('<REDACTED:');
  });

  // P3-2: Raw anchor & stream leak unredacted into dedup_key, event_id, and quarantined gap_marker
  test('P3-2: raw anchor and non-literal stream never leak into dedup_key, event_id, or quarantined gap_marker', () => {
    const anchorSecret = ['AnchorSecret', 'Token994411'].join('_');
    const streamSecret = ['StreamSecret', 'Agent772233'].join('_');
    let deepObj: Record<string, unknown> = { ok: true };
    for (let i = 0; i <= REDACT_MAX_DEPTH + 4; i++) deepObj = { ['n' + i]: deepObj };

    const res1 = redactObservableBatch({
      harness: 'claude-code',
      sourceId: 'acme-example',
      hashSession: makeHashSession('claude-code'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [
        {
          kind: 'tool_call',
          timestamp: '2026-12-12T10:00:00.000Z',
          raw_session_id: 's-p3-2',
          stream: 'subagent-' + streamSecret,
          anchor: 'toolu_' + anchorSecret,
          tool_call_id: 'toolu_' + anchorSecret,
          tool_name: 'bash',
          raw_input: { cmd: 'echo ok' },
        },
        {
          kind: 'tool_call',
          timestamp: '2026-12-12T10:00:01.000Z',
          raw_session_id: 's-p3-2',
          stream: 'subagent-' + streamSecret,
          anchor: 'oversize_' + anchorSecret + '_' + 'X'.repeat(4096),
          tool_name: 'bash',
          raw_input: deepObj,
        },
      ],
    });

    expect(res1.events).toHaveLength(2);
    expect(res1.quarantined).toHaveLength(1);
    const normalEv = res1.events[0]!;
    const quarantineEv = res1.events[1]!;

    for (const ev of [normalEv, quarantineEv]) {
      expect(ev.dedup_key).not.toContain(anchorSecret);
      expect(ev.dedup_key).not.toContain(streamSecret);
      expect(ev.event_id).not.toContain(anchorSecret);
      expect(ev.event_id).not.toContain(streamSecret);
      expect(ev.dedup_key.length).toBeLessThan(200);
      expect(ev.event_id.length).toBeLessThan(200);
    }
    expect(JSON.stringify(quarantineEv)).not.toContain(anchorSecret);
    expect(JSON.stringify(quarantineEv)).not.toContain(streamSecret);
    expect(Buffer.byteLength(JSON.stringify(quarantineEv), 'utf8')).toBeLessThan(EVENT_MAX_SERIALIZED_BYTES);

    // Determinism across repeated runs for the same session/anchor/stream
    const res2 = redactObservableBatch({
      harness: 'claude-code',
      sourceId: 'acme-example',
      hashSession: makeHashSession('claude-code'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [
        {
          kind: 'tool_call',
          timestamp: '2026-12-12T10:00:00.000Z',
          raw_session_id: 's-p3-2',
          stream: 'subagent-' + streamSecret,
          anchor: 'toolu_' + anchorSecret,
          tool_call_id: 'toolu_' + anchorSecret,
          tool_name: 'bash',
          raw_input: { cmd: 'echo ok' },
        },
      ],
    });
    expect(res2.events[0]!.dedup_key).toBe(normalEv.dedup_key);
    expect(res2.events[0]!.event_id).toBe(normalEv.event_id);

    // Direct deriveExperienceEventId defense-in-depth also hashes raw anchor & non-literal stream
    const directId = deriveExperienceEventId(TEST_HMAC_KEY, {
      harness: 'codex',
      sessionIdHash: 'a'.repeat(24),
      stream: 'subagent-' + streamSecret,
      anchor: 'call_' + anchorSecret,
      dedupKey: 'codex:' + 'a'.repeat(24) + ':0:anchor-x:tool_call',
    });
    expect(directId).not.toContain(anchorSecret);
    expect(directId).not.toContain(streamSecret);
    // Safe literal streams ('main', 'subagent') stay readable
    const literalId = deriveExperienceEventId(TEST_HMAC_KEY, {
      harness: 'codex',
      sessionIdHash: 'a'.repeat(24),
      stream: 'main',
      anchor: 'seq-0',
      dedupKey: 'codex:' + 'a'.repeat(24) + ':0:0:tool_call',
    });
    expect(literalId).toContain(':main:seq-0:');
  });

  // P3-3: Quadratic ReDoS and false match in URL_USERINFO_RE
  test('P3-3: URL_USERINFO_RE completes 160 KB input in <500ms without false matching email across comma', () => {
    const repeatedUrls = 'https:\\/\\/host:8080,'.repeat(8000); // ~168 KB of JSON-escaped \/
    const benignWithEmail = 'url=https://localhost:3000,contact=alice-example@example.test';
    const payload = repeatedUrls + benignWithEmail;
    const echoValues = new Map<string, string>();

    const start = performance.now();
    const res = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme-example',
      hashSession: makeHashSession('openclaw'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      echoValues,
      records: [
        {
          kind: 'tool_result',
          timestamp: '2026-12-12T10:00:00.000Z',
          raw_session_id: 's-p3-3',
          tool_name: 'bash',
          raw_stdout: payload,
        },
        {
          kind: 'assistant_message',
          timestamp: '2026-12-12T10:00:01.000Z',
          raw_session_id: 's-p3-3',
          text: 'Port 3000,contact=alice-example stays unpoisoned',
        },
      ],
    });
    const elapsedMs = performance.now() - start;
    // gstack-timing-ok: P3-3 ReDoS linear-time regression bound (8495ms pre-fix vs <50ms post-fix)
    expect(elapsedMs).toBeLessThan(500);
    expect(res.events[0]!.redaction.rules_applied).not.toContain('url_userinfo');
    expect(res.events[1]!.text).toContain('3000,contact=alice-example');
    expect(echoValues.has('3000,contact=alice-example')).toBe(false);

    // Also test 160 KB without any '@' at all (hits fast precheck)
    const noAtStart = performance.now();
    const noAtRes = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme-example',
      hashSession: makeHashSession('openclaw'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [{
        kind: 'tool_result',
        timestamp: '2026-12-12T10:00:02.000Z',
        raw_session_id: 's-p3-3b',
        tool_name: 'bash',
        raw_stdout: 'https:\\/\\/host:8080,'.repeat(8000),
      }],
    });
    // gstack-timing-ok: P3-3 ReDoS @-precheck linear-time regression bound
    expect(performance.now() - noAtStart).toBeLessThan(500);
    expect(noAtRes.events[0]!.redaction.rules_applied).not.toContain('url_userinfo');
  });

  // P3-4: Codex string[] argv shell commands preserve --source and slug
  test('P3-4: Codex string[] argv preserves --source and slug through stripShellWrappers', () => {
    const codexInput = {
      command: ['bash', '-lc', 'gbrain get people/alice-example --source work --json'],
    };
    expect(isGbrainReadTool('shell', codexInput)).toBe(true);
    expect(inferToolSourceIdFromInput(codexInput)).toBe('work');
    expect(inferToolSlugFromInput(codexInput)).toBe('people/alice-example');

    const res = redactObservableBatch({
      harness: 'codex',
      sourceId: 'default',
      hashSession: makeHashSession('codex'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [
        {
          kind: 'tool_call',
          timestamp: '2026-12-12T10:00:00.000Z',
          raw_session_id: 's-p3-4',
          tool_call_id: 'call_codex_1',
          tool_name: 'shell',
          raw_input: codexInput,
        },
        {
          kind: 'tool_result',
          timestamp: '2026-12-12T10:00:01.000Z',
          raw_session_id: 's-p3-4',
          tool_call_id: 'call_codex_1',
          tool_name: 'shell',
          raw_stdout: JSON.stringify({ title: 'Alice Example', body: 'PRIVATE_BRAIN_BODY_SHOULD_NOT_PERSIST' }),
        },
      ],
    });
    const tr = res.events[1]!;
    expect(JSON.stringify(tr)).not.toContain('PRIVATE_BRAIN_BODY_SHOULD_NOT_PERSIST');
    expect(tr.citation_stub?.source_id).toBe('work');
    expect(tr.citation_stub?.slug).toBe('people/alice-example');
  });

  // Pass-3 hardening (adversarial #7): if/elif/while/until wrappers and missing read subcommands
  test('Pass-3 hardening: stripShellWrappers handles if/elif/while/until and detects additional read subcommands', () => {
    expect(isGbrainReadTool('bash', { command: 'if gbrain get people/alice-example; then echo ok; fi' })).toBe(true);
    expect(isGbrainReadTool('bash', { command: 'if false; then true; elif gbrain get people/alice-example --source work; then echo ok; fi' })).toBe(true);
    expect(isGbrainReadTool('bash', { command: 'while gbrain query "acme"; do break; done' })).toBe(true);
    expect(isGbrainReadTool('bash', { command: 'until gbrain search "fund-a"; do break; done' })).toBe(true);
    expect(isGbrainSecretRevealTool('bash', { command: 'if gbrain secrets reveal ss_0123; then echo ok; fi' })).toBe(true);
    expect(extractGbrainCliReadSlug('if gbrain get people/alice-example --source work; then echo ok; fi')).toBe('people/alice-example');
    expect(extractGbrainCliReadSource('if gbrain get people/alice-example --source work; then echo ok; fi')).toBe('work');

    const additionalReadCmds = [
      'gbrain rules list --json',
      'gbrain rules show rule-1 --json',
      'gbrain works list --json',
      'gbrain works transcript work-1 --json',
      'gbrain graph-query "alice" --json',
      'gbrain compile-context --json',
      'gbrain storage export --json',
      'gbrain edge-proposals list --json',
      'gbrain memory-proposals list --json',
    ];
    for (const cmd of additionalReadCmds) {
      expect(isGbrainReadTool('bash', { command: cmd }), cmd).toBe(true);
    }
    // Non-read subcommands stay false
    expect(isGbrainReadTool('bash', { command: 'gbrain status --json' })).toBe(false);
    expect(isGbrainReadTool('bash', { command: 'gbrain storage init --dir /tmp/x --dry-run' })).toBe(false);
  });
});

describe('PR 1a historical reproducers (#11837 & Pass 2) and core redaction invariants', () => {
  // #11837-2: JSON /-escaped recovery keys, URL passwords, Basic auth
  test('#11837-2: scrubs JSON slash-escaped recovery keys, short/slash URL passwords, and Basic auth', () => {
    const basicB64 = Buffer.from('user:secret?pass123', 'utf8').toString('base64').replace(/\//g, '\\/');
    const res = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme-example',
      hashSession: makeHashSession('openclaw'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [{
        kind: 'tool_result',
        timestamp: '2026-12-12T10:00:00.000Z',
        raw_session_id: 's-11837-2',
        tool_name: 'bash',
        raw_stdout: [
          ['GBRAIN_RECOVERY_KEY', 'AbCd\\/EfGhIjKlMnOpQr=='].join('='),
          'https:\\/\\/' + 'alice-example' + ':' + 'my\\/secret\\/pass' + '@' + 'db.example.test',
          'https:\\/\\/' + 'alice-example' + ':' + 'Pass123' + '@' + 'db.example.test',
          '\\"Authorization\\": \\"Basic ' + basicB64 + '\\"',
        ].join('\n'),
      }],
    });
    const out = res.events[0]?.bounded_stdout ?? '';
    expect(out).not.toContain('AbCd\\/EfGh');
    expect(out).not.toContain('my\\/secret\\/pass');
    expect(out).not.toContain('Pass123');
    expect(out).not.toContain('dXNlcjpzZWNyZXQ');
    expect(out).toContain('<REDACTED:');
  });

  // #11837-3: GBrain tool_result smuggling, citation_stub redaction, linked tool_name redaction
  test('#11837-3: drops smuggled text/input on GBrain tool_result and redacts citation_stub and linked tool_name', () => {
    const toolSecret = 'sk-ant-api03-' + 'T'.repeat(40);
    const res = redactObservableBatch({
      harness: 'capy',
      sourceId: 'acme-example',
      hashSession: makeHashSession('capy'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [
        {
          kind: 'tool_call',
          timestamp: '2026-12-12T10:00:00.000Z',
          raw_session_id: 's-11837-3',
          tool_call_id: 'tc-linked-1',
          tool_name: 'custom_' + toolSecret,
          raw_input: { x: 1 },
        },
        {
          kind: 'tool_result',
          timestamp: '2026-12-12T10:00:01.000Z',
          raw_session_id: 's-11837-3',
          tool_call_id: 'tc-linked-1',
          raw_stdout: 'ok',
        },
        {
          kind: 'tool_result',
          timestamp: '2026-12-12T10:00:02.000Z',
          raw_session_id: 's-11837-3',
          tool_name: 'get_page',
          text: 'SMUGGLED_BODY',
          raw_input: { leaked: 'SMUGGLED_INPUT' },
          citation_stub: {
            slug: 'people/https://' + 'u:SecretPass99' + '@' + 'h.test',
            source_id: '../evil',
            content_hash: ['GBRAIN_RECOVERY_KEY', 'AbCdEfGhIjKlMnOpQr'].join('='),
            chunk_id: 'chk-https://' + 'u:ChunkSecret88' + '@' + 'h.test',
            redacted_reason: 'brain_memory_reference_only',
          },
        },
      ],
    });
    expect(res.events[1]!.tool_name).not.toContain(toolSecret);
    const brainResult = res.events[2]!;
    expect(brainResult.text).toBeUndefined();
    expect(brainResult.sanitized_input).toBeUndefined();
    const stubJson = JSON.stringify(brainResult.citation_stub);
    expect(stubJson).not.toContain('SecretPass99');
    expect(stubJson).not.toContain('AbCdEfGhIjKlMnOpQr');
    expect(stubJson).not.toContain('ChunkSecret88');
    expect(brainResult.citation_stub?.source_id).toBe('acme-example');
  });

  // #11837-9: Mechanical OPERATION_MANIFEST read + reveal_secret coverage
  test('#11837-9: isGbrainReadTool catches reveal_secret, synthesize, memory_recall, retrieval ops, and CLI secrets/creds', () => {
    for (const name of [
      'mcp__gbrain__reveal_secret',
      'mcp__gbrain__synthesize',
      'mcp__gbrain__memory_recall',
      'mcp__gbrain__learned',
      'mcp__gbrain__at_risk',
      'mcp__gbrain__household_due',
      'mcp__gbrain__check_claims',
      'mcp__gbrain__ontology_get',
      'mcp__gbrain__ontology_conflicts',
      'mcp__gbrain__quarantine_list',
      'mcp__gbrain__wanted_pages',
      'mcp__gbrain__extraction_pending',
      'mcp__gbrain__rank_entities',
      'mcp__gbrain__get_calibration_profile',
      'mcp__gbrain__get_ingest_log',
      'mcp__gbrain__get_agent_job',
      'mcp__gbrain__code_callers',
      'mcp__gbrain__code_callees',
      'mcp__gbrain__code_def',
      'mcp__gbrain__code_refs',
      'mcp__gbrain__code_blast',
      'mcp__gbrain__code_flow',
    ]) {
      expect(isGbrainReadTool(name), name).toBe(true);
    }
    expect(isGbrainReadTool('Bash', { command: 'gbrain secrets reveal ss_0123456789ab' })).toBe(true);
    expect(isGbrainReadTool('Bash', { command: 'gbrain creds get my-key' })).toBe(true);
    expect(isGbrainReadTool('Bash', { command: 'gbrain synthesize "topic"' })).toBe(true);

    const res = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme-example',
      hashSession: makeHashSession('openclaw'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [
        {
          kind: 'tool_result',
          timestamp: '2026-12-12T10:00:00.000Z',
          raw_session_id: 's-11837-9',
          tool_name: 'mcp__gbrain__reveal_secret',
          raw_stdout: JSON.stringify({ id: 'ss_1', value: 'PLAIN_REVEALED_SECRET_VALUE_999' }),
        },
        {
          kind: 'assistant_message',
          timestamp: '2026-12-12T10:00:01.000Z',
          raw_session_id: 's-11837-9',
          text: 'Echoed revealed secret: PLAIN_REVEALED_SECRET_VALUE_999',
        },
      ],
    });
    expect(JSON.stringify(res.events)).not.toContain('PLAIN_REVEALED_SECRET_VALUE_999');
    expect(res.events[0]?.citation_stub?.redacted_reason).toBe('secret_reveal_redacted');
  });

  // #11837-10: Tampered bundle metadata fields, object keys, and structural-only quarantine paths
  test('#11837-10: tampered bundle metadata, object keys, and deep quarantine paths never persist unredacted strings', () => {
    const keySecret = 'sk-ant-api03-' + 'K'.repeat(40);
    let deepObj: Record<string, unknown> = { leaf: 'DEEP_LEAF' };
    for (let i = 0; i <= REDACT_MAX_DEPTH + 3; i++) deepObj = { ['SECRET_DEEP_KEY_' + i]: deepObj };

    const res = redactObservableBatch({
      harness: 'capy',
      sourceId: 'default',
      hashSession: makeHashSession('capy'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [
        {
          kind: 'gap_marker',
          timestamp: '2026-12-14T00:00:00.000Z',
          raw_session_id: 's-11837-10',
          usage: { leak: 'SECRET_A' } as never,
          missing_markers: ['SECRET_B'],
          gap_reason: 'SECRET_C' as never,
          gap_meta: { obj: { leak: 'SECRET_D' } } as never,
        },
        {
          kind: 'tool_call',
          timestamp: '2026-12-14T00:00:01.000Z',
          raw_session_id: 's-11837-10',
          tool_name: 'bash',
          raw_input: { ['key_' + keySecret]: 'ok' },
        },
        {
          kind: 'tool_call',
          timestamp: '2026-12-14T00:00:02.000Z',
          raw_session_id: 's-11837-10',
          tool_name: 'bash',
          raw_input: deepObj,
        },
      ],
    });
    const s = JSON.stringify(res.events);
    for (const m of ['SECRET_A', 'SECRET_B', 'SECRET_C', 'SECRET_D', keySecret, 'SECRET_DEEP_KEY_']) {
      expect(s).not.toContain(m);
    }
    expect(res.quarantined).toHaveLength(1);
    expect(res.quarantined[0]!.rule_id).toBe('depth_limit_exceeded');
  });

  // P2-1: gbrain call --source <id>, flag skipping, GBRAIN_SOURCE= prefix, gbrain-io. prefix
  test('P2-1: gbrain call --source reveal_secret/get_page, CLI flag/env stub parsing, and gbrain-io prefix', () => {
    expect(isGbrainSecretRevealTool('bash', { command: `gbrain call --source work reveal_secret '{"name":"db_pass"}'` })).toBe(true);
    expect(isGbrainReadTool('bash', { command: `gbrain call --source work get_page '{"slug":"people/alice-example"}'` })).toBe(true);
    expect(isGbrainReadTool('gbrain-io.fetch', { id: 'people/alice-example' })).toBe(true);
    expect(isGbrainReadTool('gbrain-io:fetch', { id: 'people/alice-example' })).toBe(true);
    expect(isGbrainReadTool('gbrain-io/fetch', { id: 'people/alice-example' })).toBe(true);
    expect(extractGbrainCliReadSlug('GBRAIN_SOURCE=work gbrain get --body auto people/alice-example')).toBe('people/alice-example');
    expect(extractGbrainCliReadSource('GBRAIN_SOURCE=work gbrain get --body auto people/alice-example')).toBe('work');

    const batch = redactObservableBatch({
      sourceId: 'default',
      harness: 'openclaw',
      hashSession: makeHashSession('openclaw'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [
        {
          raw_session_id: 'p2-call-src',
          kind: 'tool_call',
          tool_call_id: 'c-sec',
          tool_name: 'bash',
          raw_input: { command: `gbrain call --source work reveal_secret '{"name":"db_pass"}'` },
          timestamp: '2026-12-12T10:00:00Z',
        },
        {
          raw_session_id: 'p2-call-src',
          kind: 'tool_result',
          tool_call_id: 'c-sec',
          tool_name: 'bash',
          raw_stdout: '{"name":"db_pass","value":"SyntheticCallSecretValue9911"}',
          timestamp: '2026-12-12T10:00:01Z',
        },
        {
          raw_session_id: 'p2-call-src',
          kind: 'tool_call',
          tool_call_id: 'c-read',
          tool_name: 'bash',
          raw_input: { command: `gbrain call --source work get_page '{"slug":"people/alice-example"}'` },
          timestamp: '2026-12-12T10:00:02Z',
        },
        {
          raw_session_id: 'p2-call-src',
          kind: 'tool_result',
          tool_call_id: 'c-read',
          tool_name: 'bash',
          raw_stdout: 'SYNTHETIC_ALICE_BIO_BODY_SHOULD_NOT_PERSIST',
          timestamp: '2026-12-12T10:00:03Z',
        },
      ],
    });
    const secRes = batch.events.find((e) => e.tool_call_id === 'c-sec' && e.kind === 'tool_result');
    expect(JSON.stringify(secRes)).not.toContain('SyntheticCallSecretValue9911');
    const readRes = batch.events.find((e) => e.tool_call_id === 'c-read' && e.kind === 'tool_result');
    expect(JSON.stringify(readRes)).not.toContain('SYNTHETIC_ALICE_BIO_BODY');
    expect(readRes?.citation_stub?.slug).toBe('people/alice-example');
    expect(readRes?.citation_stub?.source_id).toBe('work');
  });

  // P2-2: Cross-session tool_call_id collision does not bypass reveal_secret or brain-read redaction
  test('P2-2: cross-session tool_call_id collision stays isolated per session', () => {
    const hashA = makeHashSession('capy')('A');
    const batch = redactObservableBatch({
      sourceId: 'default',
      harness: 'capy',
      hashSession: makeHashSession('capy'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [
        { raw_session_id: 'A', kind: 'tool_call', tool_call_id: 'call_1', tool_name: 'reveal_secret', raw_input: { name: 'prod_key' }, timestamp: '2026-12-12T11:00:00Z' },
        { raw_session_id: 'B', kind: 'tool_call', tool_call_id: 'call_1', tool_name: 'echo', raw_input: { text: 'benign' }, timestamp: '2026-12-12T11:00:01Z' },
        { raw_session_id: 'A', kind: 'tool_result', tool_call_id: 'call_1', raw_stdout: 'CrossSessionSecretReveal8822', timestamp: '2026-12-12T11:00:02Z' },
      ],
    });
    const resA = batch.events.find((e) => e.session_id_hash === hashA && e.kind === 'tool_result');
    expect(JSON.stringify(resA)).not.toContain('CrossSessionSecretReveal8822');
    expect(resA?.redaction.rules_applied).toContain('secret_reveal_redacted');
  });

  // Tighter positive artifact redaction assertions (Pass-3 hardening)
  test('artifact_ref fields are preserved with <REDACTED:...> tokens and zero raw secrets', () => {
    const artSecret = 'sk-ant-api03-' + 'R'.repeat(40);
    const verdictSecret = 'ghp_' + 'S'.repeat(36);
    const res = redactObservableBatch({
      harness: 'capy',
      sourceId: 'acme-example',
      hashSession: makeHashSession('capy'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [{
        kind: 'artifact_ref',
        timestamp: '2026-12-12T15:10:00.000Z',
        raw_session_id: 's-art',
        artifact_ref: {
          path_rel: 'https://token:' + artSecret + '@artifacts.example/build.log',
          sha256: 'a'.repeat(64),
          bytes: 128,
          pr_ref: 'acme-example/repo#42?token=' + artSecret,
          check_verdict: 'failed auth header ' + verdictSecret,
        },
      }],
    });
    expect(res.events).toHaveLength(1);
    const art = res.events[0]!.artifact_ref;
    expect(art).toBeDefined();
    expect(art!.bytes).toBe(128);
    expect(art!.sha256).toBe('a'.repeat(64));
    expect(art!.path_rel).toContain('artifacts.example/build.log');
    expect(art!.path_rel).toContain('<REDACTED:');
    expect(art!.pr_ref).toContain('acme-example/repo#42');
    expect(art!.pr_ref).toContain('<REDACTED:');
    expect(art!.check_verdict).toContain('failed auth header');
    expect(art!.check_verdict).toContain('<REDACTED:');
    expect(JSON.stringify(art)).not.toContain(artSecret);
    expect(JSON.stringify(art)).not.toContain(verdictSecret);
  });

  // Core invariants: sensitive-keys, 256 KiB boundary secret, __pendingRef, node/field caps, prompt summary
  test('sensitive-keys, 256 KiB boundary secret scrubbing, __pendingRef preservation, caps, and prompt summary opt-in', () => {
    expect(isSensitiveConfigKey('api_key')).toBe(true);
    expect(isSensitiveConfigKey('max_tokens')).toBe(false);
    expect(isSensitiveTraceKey('authorization')).toBe(true);
    expect(isSensitiveTraceKey('recovery_key')).toBe(true);
    expect(isSensitiveTraceKey('session_key')).toBe(false);
    expect(isSensitiveTraceKey('input_tokens')).toBe(false);

    // Secret straddling 256 KiB boundary is scrubbed BEFORE post-redaction truncation
    const boundarySecret = 'sk-ant-api03-' + 'B'.repeat(40);
    const pad = 'x'.repeat(POST_REDACTION_OUTPUT_CAP_BYTES - 10);
    const boundaryRes = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme-example',
      hashSession: makeHashSession('openclaw'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [{
        kind: 'tool_result',
        timestamp: '2026-12-12T10:00:00.000Z',
        raw_session_id: 's-bound',
        tool_name: 'bash',
        raw_stdout: pad + boundarySecret + 'tail',
      }],
    });
    const out = boundaryRes.events[0]!.bounded_stdout ?? '';
    expect(boundaryRes.events[0]!.truncated).toBe(true);
    expect(out).not.toContain('sk-ant-api03-');
    expect(out).not.toContain('BBBBBBBB');
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(POST_REDACTION_OUTPUT_CAP_BYTES);

    // Literal { __pendingRef: 42 } preserved + EchoDictionary scrubs bare echoed secret
    const customSecret = ['ephemeral', 'synth', 'token', '8842', 'xyz'].join('_');
    const echoRes = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme-example',
      hashSession: makeHashSession('openclaw'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [
        {
          kind: 'tool_call',
          timestamp: '2026-12-12T10:00:00.000Z',
          raw_session_id: 's-echo',
          tool_name: 'bash',
          raw_input: { api_token: customSecret, literal_marker: { __pendingRef: 42 } },
        },
        {
          kind: 'tool_result',
          timestamp: '2026-12-12T10:00:01.000Z',
          raw_session_id: 's-echo',
          tool_name: 'bash',
          raw_stdout: 'Bare echo: ' + customSecret,
        },
      ],
    });
    expect(echoRes.quarantined).toHaveLength(0);
    expect((echoRes.events[0]!.sanitized_input as Record<string, unknown>).literal_marker).toEqual({ __pendingRef: 42 });
    expect(echoRes.events[1]!.bounded_stdout).not.toContain(customSecret);
    expect(echoRes.events[1]!.bounded_stdout).toContain('<REDACTED:');

    // node_limit_exceeded quarantine
    const nodeRes = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme-example',
      hashSession: makeHashSession('openclaw'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [{
        kind: 'tool_call',
        timestamp: '2026-12-12T10:00:02.000Z',
        raw_session_id: 's-nodes',
        tool_name: 'bash',
        raw_input: { items: Array.from({ length: REDACT_MAX_NODES + 20 }, (_, i) => i) },
      }],
    });
    expect(nodeRes.quarantined).toHaveLength(1);
    expect(nodeRes.quarantined[0]!.rule_id).toBe('node_limit_exceeded');

    // PRE_REDACTION_FIELD_CAP_BYTES truncation
    const preCapRes = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme-example',
      hashSession: makeHashSession('openclaw'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [{
        kind: 'tool_result',
        timestamp: '2026-12-12T10:00:03.000Z',
        raw_session_id: 's-precap',
        tool_name: 'bash',
        raw_stdout: 'a'.repeat(PRE_REDACTION_FIELD_CAP_BYTES + 2048),
      }],
    });
    expect(preCapRes.events[0]!.truncated).toBe(true);
    expect(preCapRes.events[0]!.original_bytes).toBeGreaterThan(PRE_REDACTION_FIELD_CAP_BYTES);

    // capturePromptSummary default-off drops user_message (while seeding its secrets), opt-in caps to 512 bytes
    const promptSecret = 'ghp_' + 'P'.repeat(36);
    const defaultOff = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme-example',
      hashSession: makeHashSession('openclaw'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [
        { kind: 'user_message', timestamp: '2026-12-12T10:00:00.000Z', raw_session_id: 's-u', text: 'Use ' + promptSecret },
        { kind: 'assistant_message', timestamp: '2026-12-12T10:00:01.000Z', raw_session_id: 's-u', text: 'Echo ' + promptSecret },
      ],
    });
    expect(defaultOff.events).toHaveLength(1);
    expect(defaultOff.events[0]!.kind).toBe('assistant_message');
    expect(defaultOff.events[0]!.text).not.toContain(promptSecret);

    const optIn = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme-example',
      hashSession: makeHashSession('openclaw'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      capturePromptSummary: true,
      records: [{ kind: 'user_message', timestamp: '2026-12-12T10:00:00.000Z', raw_session_id: 's-u2', text: 'p'.repeat(PROMPT_SUMMARY_MAX_BYTES + 200) }],
    });
    expect(optIn.events).toHaveLength(1);
    expect(Buffer.byteLength(optIn.events[0]!.text!, 'utf8')).toBeLessThanOrEqual(PROMPT_SUMMARY_MAX_BYTES);
    expect(optIn.events[0]!.truncation_reason).toBe('prompt_summary_cap');
  });

  // Verify HMAC key derivation stays deterministic
  test('hashExperienceSessionId uses keyed HMAC-SHA256', () => {
    const h = hashExperienceSessionId(TEST_HMAC_KEY, 'claude-code', 'raw-session-1');
    const expected = createHmac('sha256', TEST_HMAC_KEY).update('session:claude-code:raw-session-1').digest('hex').slice(0, 24);
    expect(h).toBe(expected);
  });
});

describe('PR 1a /gstack-ship Pass 1 review regression suite: redaction & brain-read-tools', () => {
  test('extractStringLiteralsFromCode stays linear under unclosed backslash strings and scans comments/code', () => {
    const t0 = performance.now();
    expect(isGbrainReadTool('execute', { code: '"' + '\\'.repeat(500) + 'a' })).toBe(false);
    expect(performance.now() - t0).toBeLessThan(100);
    expect(isGbrainReadTool('execute', { code: '// don\'t forget\nawait tools.capy.bash({ command: "gbrain get people/alice-example" })' })).toBe(true);
    expect(isGbrainReadTool('execute', { code: '/* don\'t */ const r = await tools["gbrain-io"].get_page({ slug: "a" });' })).toBe(true);
    expect(isGbrainSecretRevealTool('execute', { code: 'run("gbrain secrets reveal ss_0123456789ab")' })).toBe(true);
  });

  test('env -S, --split-string, claims check, POSIX line continuations, and double-quoted apostrophes are detected', () => {
    expect(isGbrainReadTool('bash', { command: 'env -S "gbrain get people/alice-example"' })).toBe(true);
    expect(isGbrainSecretRevealTool('bash', { command: 'env -S "gbrain secrets reveal ss_0123456789ab"' })).toBe(true);
    expect(isGbrainReadTool('bash', { command: 'env --split-string="gbrain get people/alice-example"' })).toBe(true);
    expect(isGbrainReadTool('bash', { command: 'env -iS "gbrain get --source fund-a people/alice-example"' })).toBe(true);
    expect(extractGbrainCliReadSource('env -S "gbrain get --source fund-a people/alice-example"')).toBe('fund-a');
    expect(extractGbrainCliReadSlug('env -S "gbrain get --source fund-a people/alice-example"')).toBe('people/alice-example');
    expect(isGbrainReadTool('bash', { command: 'gbrain claims check "ARR is 10M"' })).toBe(true);
    expect(isGbrainReadTool('bash', { command: 'gbrain \\\n  get people/alice-example' })).toBe(true);
    expect(isGbrainSecretRevealTool('bash', { command: 'gbrain \\\n  secrets reveal ss_0123456789ab' })).toBe(true);
    expect(isGbrainReadTool('bash', { command: 'echo "it\'s $(gbrain get people/alice-example)"' })).toBe(true);
    expect(isGbrainSecretRevealTool('bash', { command: 'echo "user\'s key: $(gbrain secrets reveal ss_0123456789ab)"' })).toBe(true);
    expect(isGbrainReadTool('bash', { command: 'echo "don\'t log `gbrain get people/alice-example`"' })).toBe(true);
  });

  test('linked tool_call classification cannot be masked by generic tool_result tool_name and works cross-batch & out-of-order', () => {
    const res = redactObservableBatch({
      harness: 'capy',
      sourceId: 'acme-example',
      hashSession: makeHashSession('capy'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [
        { kind: 'tool_call', timestamp: '2026-12-12T10:00:00Z', raw_session_id: 's1', tool_call_id: 'c1', tool_name: 'mcp__gbrain__fetch', raw_input: { slug: 'people/alice-example' } },
        { kind: 'tool_result', timestamp: '2026-12-12T10:00:01Z', raw_session_id: 's1', tool_call_id: 'c1', tool_name: 'fetch', raw_stdout: 'PRIVATE_BRAIN_BODY_1' },
        { kind: 'tool_call', timestamp: '2026-12-12T10:00:02Z', raw_session_id: 's1', tool_call_id: 'c2', tool_name: 'mcp__gbrain__reveal_secret', raw_input: { id: 'ss_1' } },
        { kind: 'tool_result', timestamp: '2026-12-12T10:00:03Z', raw_session_id: 's1', tool_call_id: 'c2', tool_name: 'mcp', raw_stdout: 'REVEALED_SECRET_999' },
        // Direct raw_input on tool_result without preceding tool_call
        { kind: 'tool_result', timestamp: '2026-12-12T10:00:04Z', raw_session_id: 's1', tool_name: 'bash', raw_input: { command: 'gbrain get --source fund-a people/alice-example' }, raw_stdout: 'PRIVATE_DIRECT_BODY' },
      ],
    });
    expect(JSON.stringify(res.events[1])).not.toContain('PRIVATE_BRAIN_BODY_1');
    expect(JSON.stringify(res.events[3])).not.toContain('REVEALED_SECRET_999');
    expect(JSON.stringify(res.events[4])).not.toContain('PRIVATE_DIRECT_BODY');
    expect(res.events[4]!.citation_stub).toMatchObject({ slug: 'people/alice-example', source_id: 'fund-a' });

    // Cross-batch streaming correlation via caller-owned pendingToolCalls
    const pendingToolCalls = new Map<string, PendingToolCallInfo>();
    const b1 = redactObservableBatch({
      harness: 'claude-code',
      sourceId: 'acme-example',
      hashSession: makeHashSession('claude-code'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      pendingToolCalls,
      startSeq: 0,
      records: [
        { kind: 'tool_call', timestamp: '2026-12-12T10:00:00Z', raw_session_id: 's-stream', tool_call_id: 'call_1', tool_name: 'bash', raw_input: { command: 'gbrain get --source fund-a people/alice-example' } },
        { kind: 'tool_call', timestamp: '2026-12-12T10:00:01Z', raw_session_id: 's-stream', tool_call_id: 'call_2', tool_name: 'bash', raw_input: { command: 'gbrain secrets reveal ss_0123456789ab' } },
      ],
    });
    const b2 = redactObservableBatch({
      harness: 'claude-code',
      sourceId: 'acme-example',
      hashSession: makeHashSession('claude-code'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      pendingToolCalls,
      startSeq: b1.events.length,
      records: [
        { kind: 'tool_result', timestamp: '2026-12-12T10:00:02Z', raw_session_id: 's-stream', tool_call_id: 'call_1', tool_name: 'bash', raw_stdout: 'PRIVATE_ALICE_DOSSIER_BODY' },
        { kind: 'tool_result', timestamp: '2026-12-12T10:00:03Z', raw_session_id: 's-stream', tool_call_id: 'call_2', tool_name: 'bash', raw_stdout: 'PLAIN_SECRET_VALUE_999' },
      ],
    });
    expect(JSON.stringify(b2.events[0])).not.toContain('PRIVATE_ALICE_DOSSIER_BODY');
    expect(b2.events[0]!.citation_stub).toMatchObject({ slug: 'people/alice-example', source_id: 'fund-a' });
    expect(JSON.stringify(b2.events[1])).not.toContain('PLAIN_SECRET_VALUE_999');

    // Out-of-order [tool_result, tool_call] inside one batch
    const ooo = redactObservableBatch({
      harness: 'claude-code',
      sourceId: 'acme-example',
      hashSession: makeHashSession('claude-code'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [
        { kind: 'tool_result', timestamp: '2026-12-12T10:00:01Z', raw_session_id: 's-ooo', tool_call_id: 'call_ooo', tool_name: 'bash', raw_stdout: 'PRIVATE_OOO_BODY' },
        { kind: 'tool_call', timestamp: '2026-12-12T10:00:00Z', raw_session_id: 's-ooo', tool_call_id: 'call_ooo', tool_name: 'bash', raw_input: { command: 'gbrain get people/alice-example' } },
      ],
    });
    expect(JSON.stringify(ooo.events[0])).not.toContain('PRIVATE_OOO_BODY');
    expect(ooo.events[0]!.citation_stub!.slug).toBe('people/alice-example');
  });

  test('reveal_secret and brain-read MCP CallToolResult envelopes and rec.text seed echoes and preserve citation stubs', () => {
    const s1 = ['PLAIN', 'REVEALED', 'OBJ', 'SECRET', '9911'].join('_');
    const s2 = ['PLAIN', 'REVEALED', 'ARR', 'SECRET', '9922'].join('_');
    const s3 = ['PLAIN', 'REVEALED', 'DATA', 'SECRET', '9933'].join('_');
    const s4 = ['PLAIN', 'REVEALED', 'TEXT', 'SECRET', '9944'].join('_');
    const res = redactObservableBatch({
      harness: 'claude-code',
      sourceId: 'acme-example',
      hashSession: makeHashSession('claude-code'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [
        { kind: 'tool_result', timestamp: '2026-12-12T10:00:00Z', raw_session_id: 's-mcp', tool_name: 'mcp__gbrain__reveal_secret', raw_stdout: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ id: 'ss_1', value: s1 }) }] }) },
        { kind: 'tool_result', timestamp: '2026-12-12T10:00:01Z', raw_session_id: 's-mcp', tool_name: 'mcp__gbrain__reveal_secret', raw_stdout: JSON.stringify([{ type: 'text', text: JSON.stringify({ id: 'ss_2', secret: s2 }) }]) },
        { kind: 'tool_result', timestamp: '2026-12-12T10:00:02Z', raw_session_id: 's-mcp', tool_name: 'mcp__gbrain__reveal_secret', raw_stdout: JSON.stringify({ ok: true, data: { value: s3 } }) },
        { kind: 'tool_result', timestamp: '2026-12-12T10:00:03Z', raw_session_id: 's-mcp', tool_name: 'mcp__gbrain__reveal_secret', text: JSON.stringify({ value: s4 }) },
        { kind: 'assistant_message', timestamp: '2026-12-12T10:00:04Z', raw_session_id: 's-mcp', text: [s1, s2, s3, s4].join(' ') },
      ],
    });
    const echoText = res.events[4]!.text!;
    for (const s of [s1, s2, s3, s4]) expect(echoText).not.toContain(s);

    // MCP CallToolResult brain-read citation extraction + rec.text echo seeding
    const mcpBrainEnv = JSON.stringify({
      content: [{ type: 'text', text: JSON.stringify({ results: [{ slug: 'people/alice-example', source_id: 'fund-a', chunk_id: 'chk_1' }] }) }],
    });
    expect(extractCitationStubsFromToolResult(mcpBrainEnv, 'acme-example')[0]).toMatchObject({
      slug: 'people/alice-example',
      source_id: 'fund-a',
      chunk_id: 'chk_1',
    });
    const pageTok = ['tok', 'supersecret', '999999999999'].join('_');
    const brainTextRes = redactObservableBatch({
      harness: 'claude-code',
      sourceId: 'acme-example',
      hashSession: makeHashSession('claude-code'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [
        { kind: 'tool_result', timestamp: '2026-12-12T10:00:00Z', raw_session_id: 's-br', tool_name: 'mcp__gbrain__query', text: mcpBrainEnv + ' Bearer ' + pageTok },
        { kind: 'assistant_message', timestamp: '2026-12-12T10:00:01Z', raw_session_id: 's-br', text: 'Echo: ' + pageTok },
      ],
    });
    expect(brainTextRes.events[0]!.citation_stub).toMatchObject({ slug: 'people/alice-example', source_id: 'fund-a', chunk_id: 'chk_1' });
    expect(brainTextRes.events[1]!.text).not.toContain(pageTok);
  });

  test('sliceUtf8Bytes preserves complete 2/3/4-byte UTF-8 chars on boundary and trims partial sequences cleanly', () => {
    for (const [label, ch, byteLen] of [['2-byte', 'é', 2], ['3-byte', '€', 3], ['4-byte', '🔥', 4]] as const) {
      const exactText = 'a'.repeat(PROMPT_SUMMARY_MAX_BYTES - byteLen) + ch + 'extra';
      const exactRes = redactObservableBatch({
        harness: 'openclaw',
        sourceId: 'acme-example',
        capturePromptSummary: true,
        hashSession: makeHashSession('openclaw'),
        deriveEventId: makeDeriveId(),
        hashOpaqueToken: makeHashOpaque(),
        records: [{ kind: 'user_message', timestamp: '2026-12-12T10:00:00Z', raw_session_id: 's-' + label, text: exactText }],
      });
      expect(exactRes.events[0]!.text!.endsWith(ch)).toBe(true);
      expect(exactRes.events[0]!.text).not.toContain('\uFFFD');

      const splitText = 'a'.repeat(PROMPT_SUMMARY_MAX_BYTES - 1) + ch + 'extra';
      const splitRes = redactObservableBatch({
        harness: 'openclaw',
        sourceId: 'acme-example',
        capturePromptSummary: true,
        hashSession: makeHashSession('openclaw'),
        deriveEventId: makeDeriveId(),
        hashOpaqueToken: makeHashOpaque(),
        records: [{ kind: 'user_message', timestamp: '2026-12-12T10:00:01Z', raw_session_id: 's-' + label + '-split', text: splitText }],
      });
      expect(splitRes.events[0]!.text).not.toContain('\uFFFD');
      expect(Buffer.byteLength(splitRes.events[0]!.text!, 'utf8')).toBeLessThanOrEqual(PROMPT_SUMMARY_MAX_BYTES);
    }
  });

  test('REDACTED markers, citation_stub.slug, presigned URL delimiters, JSON-escaped URLs, JSON arrays, internal prompts, and Pass-2 perf hold', () => {
    // sensitive_key placeholders/generic keys cannot corrupt <REDACTED:...> markers or citation_stub.slug
    const markerRes = redactObservableBatch({
      harness: 'claude-code',
      sourceId: 'acme-example',
      hashSession: makeHashSession('claude-code'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [
        { kind: 'tool_call', timestamp: '2026-12-12T10:00:00Z', raw_session_id: 's-mk', tool_call_id: 'c1', tool_name: 'read_config', raw_input: { auth_type: 'password', api_key: 'REDACTED', key: 'people/alice-example' } },
        { kind: 'tool_result', timestamp: '2026-12-12T10:00:01Z', raw_session_id: 's-mk', tool_call_id: 'c2', tool_name: 'bash', raw_stdout: 'https://bob:MySecretPass99@db.test?X-Amz-Signature=sig1234 and https:\\/\\/carol:ab@db.test' },
        { kind: 'tool_call', timestamp: '2026-12-12T10:00:02Z', raw_session_id: 's-mk', tool_call_id: 'c3', tool_name: 'mcp__gbrain__get_page', raw_input: { slug: 'people/alice-example' } },
        { kind: 'tool_result', timestamp: '2026-12-12T10:00:03Z', raw_session_id: 's-mk', tool_call_id: 'c3', tool_name: 'mcp__gbrain__get_page', raw_stdout: JSON.stringify({ slug: 'people/alice-example', body: 'private' }) },
      ],
    });
    expect(markerRes.events[1]!.bounded_stdout).not.toContain('MySecretPass99');
    expect(markerRes.events[1]!.bounded_stdout).not.toContain('sig1234');
    expect(markerRes.events[1]!.bounded_stdout).not.toContain(':ab@');
    expect(markerRes.events[1]!.bounded_stdout).not.toContain('<<REDACTED:');
    expect(markerRes.events[1]!.bounded_stdout).toContain('<REDACTED:url_credentials>');
    expect(markerRes.events[1]!.bounded_stdout).toContain('<REDACTED:presigned_url>');
    expect(markerRes.events[3]!.citation_stub!.slug).toBe('people/alice-example');

    // JSON-escaped URL does not double-count or seed <REDACTED:...> into echoValues
    const escEcho = new Map<string, string>();
    const escRes = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme-example',
      hashSession: makeHashSession('openclaw'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      echoValues: escEcho,
      records: [{ kind: 'tool_result', timestamp: '2026-12-12T10:00:00Z', raw_session_id: 's-esc', tool_name: 'bash', raw_stdout: '{"url":"https:\\/\\/alice:MyPass99@db.test?token=TokSecret123"}' }],
    });
    expect(escRes.events[0]!.redaction.count).toBe(2);
    expect([...escEcho.keys()].some((k) => k.startsWith('<REDACTED:'))).toBe(false);

    // Presigned URL inside Markdown link excludes ')' and scrubs subsequent bare echo; JSON array raw_input redacts sensitive keys
    const mdTok = 'SecretTok123456789';
    const mdRes = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme-example',
      hashSession: makeHashSession('openclaw'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [
        { kind: 'tool_result', timestamp: '2026-12-12T10:00:00Z', raw_session_id: 's-md', tool_name: 'bash', raw_stdout: 'See [docs](https://example.com/?token=' + mdTok + ') then later ' + mdTok },
        { kind: 'tool_call', timestamp: '2026-12-12T10:00:01Z', raw_session_id: 's-md', tool_name: 'custom', raw_input: JSON.stringify([{ api_key: 'short123', reasoning_content: 'hidden_thought_drop' }]) },
      ],
    });
    expect(mdRes.events[0]!.bounded_stdout).not.toContain(mdTok);
    expect(mdRes.events[0]!.bounded_stdout).toMatch(/^See \[docs\]\(https:\/\/example\.com\/\?token=<REDACTED:[a-z_]+>\) then later <REDACTED:[a-z_]+>$/);
    expect(JSON.stringify(mdRes.events[1]!.sanitized_input)).not.toContain('short123');
    expect(JSON.stringify(mdRes.events[1]!.sanitized_input)).not.toContain('hidden_thought_drop');

    // Invariant #1: Hermes internal reasoning record dropped unconditionally
    const droppedRes = redactObservableBatch({
      harness: 'hermes',
      sourceId: 'acme-example',
      hashSession: makeHashSession('openclaw'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [
        { kind: 'assistant_message', timestamp: '2026-12-12T10:00:00Z', raw_session_id: 's-drop', text: '[System: Your previous response contained only internal reasoning]' },
        { kind: 'assistant_message', timestamp: '2026-12-12T10:00:01Z', raw_session_id: 's-drop', text: 'Visible reply' },
      ],
    });
    expect(droppedRes.events).toHaveLength(1);
    expect(droppedRes.events[0]!.text).toBe('Visible reply');

    // Pass-1 event_input_size_exceeded and Pass-2 event_size_exceeded quarantine paths
    const bigInput: Record<string, string> = {};
    for (let i = 0; i < 6; i++) bigInput['k' + i] = 'x'.repeat(900 * 1024);
    const inputCapRes = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme-example',
      hashSession: makeHashSession('openclaw'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [{ kind: 'tool_call', timestamp: '2026-12-12T10:00:00Z', raw_session_id: 's-in-cap', tool_name: 'bash', raw_input: bigInput }],
    });
    expect(inputCapRes.quarantined).toHaveLength(1);
    expect(inputCapRes.quarantined[0]!.rule_id).toBe('event_input_size_exceeded');

    const bigSerialized: Record<string, string> = {};
    for (let i = 0; i < 6; i++) bigSerialized['f' + i] = 'y'.repeat(220 * 1024);
    const serCapRes = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme-example',
      hashSession: makeHashSession('openclaw'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      records: [{ kind: 'tool_call', timestamp: '2026-12-12T10:00:00Z', raw_session_id: 's-ser-cap', tool_name: 'bash', raw_input: bigSerialized }],
    });
    expect(serCapRes.quarantined).toHaveLength(1);
    expect(serCapRes.quarantined[0]!.rule_id).toBe('event_size_exceeded');

    // Pass 2 presorted echo perf: 5,000 k/v pairs with 1,024 echo entries stays fast
    const perfEcho = new Map<string, string>();
    for (let i = 0; i < 1024; i++) perfEcho.set('secret_perf_token_' + String(i).padStart(4, '0'), 'bearer');
    const perfPayload: Record<string, string> = {};
    for (let i = 0; i < 5000; i++) perfPayload['p' + i] = 'v' + i;
    const t0 = performance.now();
    const perfRes = redactObservableBatch({
      harness: 'openclaw',
      sourceId: 'acme-example',
      hashSession: makeHashSession('openclaw'),
      deriveEventId: makeDeriveId(),
      hashOpaqueToken: makeHashOpaque(),
      echoValues: perfEcho,
      records: [{ kind: 'tool_call', timestamp: '2026-12-12T10:00:00Z', raw_session_id: 's-perf', tool_name: 'bash', raw_input: perfPayload }],
    });
    expect(perfRes.events).toHaveLength(1);
    expect(performance.now() - t0).toBeLessThan(1500);
  });
});
