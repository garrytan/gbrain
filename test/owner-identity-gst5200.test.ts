/**
 * GST-5200:
 *   1. Codex detected-worker capture fallback via inherited CODEX_THREAD_ID (!== sessionId) when
 *      a pre-#10903 or external detaching SessionEnd hook loses process ancestry under PID 1, plus
 *      cwd .env quarantine of CODEX_THREAD_ID in env-trust.ts.
 *   2. Guard-safe trusted-speaker_owner binding in extract-conversation-facts: on pages with a
 *      trusted speaker_owner marker where owner.label spoke in the window, attributed_to='user'
 *      facts with null or self-reference entity_slug bind to owner.entity strictly after
 *      third-party entity resolution and mention inference, while unmarked pages remain 100%
 *      fail-closed per GST-3216.
 *
 * Dual-engine: PGLite + Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { ExtractedFact } from '../src/core/facts/extract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { __setChatTransportForTests, resetGateway, type ChatOpts, type ChatResult } from '../src/core/ai/gateway.ts';
import { OWNER_FALLBACK_NOTE, OWNER_MENTION_UNVERIFIED_NOTE, SPEAKER_UNKNOWN_NOTE } from '../src/core/facts/conversation-owner-guard.ts';
import { publishConversationFacts } from '../src/core/facts/conversation-publication.ts';
import { SLOT_TAG_SYSTEM } from '../src/core/facts/slot-tagging.ts';
import { RESERVED_OWNER_SLUG } from '../src/core/identity/owner.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { renderSessionParts } from '../src/core/transcripts/render.ts';
import { runHook } from '../src/commands/hook.ts';
import {
  hookSpeakerDecision,
  readSpeakerSidecar,
  resolveSessionSpeaker,
  type AncestorProcess,
} from '../src/core/context/session-speaker.ts';
import {
  CWD_DOTENV_PROTECTED_TOOLCHAIN_KEYS,
  isCwdDotenvProtectedKey,
  quarantineCwdDotenv,
} from '../src/core/env-trust.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

setDefaultTimeout(60_000);

const SPEAKER_MODULE = resolve(import.meta.dir, '../src/core/context/session-speaker.ts');
const AGENT_DETECTED = { kind: 'agent', principal: 'agent-launched', source: 'detected' } as const;
const OWNER_SPEAKER = { kind: 'owner' } as const;

describe('GST-5200 Defect 1: CODEX_THREAD_ID worker fallback & cwd .env quarantine', () => {
  let tmp: string;
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), 'gb-gst5200-codex-'));
  });
  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  test('detached hook with empty ancestry classifies inherited CODEX_THREAD_ID (!== sessionId) as agent-launched/detected', () => {
    expect(resolveSessionSpeaker({
      env: { CODEX_THREAD_ID: '0196f8c0-orch-0001' },
      sessionId: '0196f8c0-work-0002',
      ancestry: (): readonly AncestorProcess[] => [],
    })).toEqual(AGENT_DETECTED);
  });

  test('genuine top-level owner sessions remain owner: unset CODEX_THREAD_ID, self-matching CODEX_THREAD_ID, interactive harness, and remote-control host', () => {
    const headlessCodex: AncestorProcess = { pid: 40, args: ['/opt/codex', 'exec', '--json', '-'] };
    const interactiveCodex: AncestorProcess = { pid: 41, args: ['/opt/codex'] };
    const interactiveClaude: AncestorProcess = { pid: 42, args: ['/usr/local/bin/claude'] };
    const remoteSession: AncestorProcess = { pid: 43, args: ['/usr/local/bin/claude', '-p', '--sdk-url', 'https://example.test/r'] };
    const remoteHost: AncestorProcess = { pid: 44, args: ['/usr/local/bin/claude', 'remote-control'] };

    // Top-level codex exec without CODEX_THREAD_ID
    expect(resolveSessionSpeaker({ env: {}, sessionId: '0196f8c0-owner-0001', ancestry: () => [headlessCodex, { pid: 2, args: ['zsh'] }] }))
      .toEqual(OWNER_SPEAKER);
    // Future Codex injecting the session's own CODEX_THREAD_ID (case-insensitive)
    expect(resolveSessionSpeaker({
      env: { CODEX_THREAD_ID: '0196F8C0-OWNER-0001' },
      sessionId: '0196f8c0-owner-0001',
      ancestry: () => [],
    })).toEqual(OWNER_SPEAKER);
    // Interactive harness visible in ancestry stays owner even with stale CODEX_THREAD_ID
    expect(resolveSessionSpeaker({
      env: { CODEX_THREAD_ID: '0196f8c0-orch-0001' },
      sessionId: '0196f8c0-human-0002',
      ancestry: () => [interactiveCodex, { pid: 2, args: ['zsh'] }],
    })).toEqual(OWNER_SPEAKER);
    expect(resolveSessionSpeaker({
      env: { CODEX_THREAD_ID: '0196f8c0-orch-0001' },
      sessionId: '0196f8c0-human-0003',
      ancestry: () => [interactiveClaude, { pid: 2, args: ['zsh'] }],
    })).toEqual(OWNER_SPEAKER);
    // Hosted claude remote-control session stays owner
    expect(resolveSessionSpeaker({
      env: { CODEX_THREAD_ID: '0196f8c0-orch-0001' },
      sessionId: '0196f8c0-rc-0004',
      ancestry: () => [remoteSession, remoteHost],
    })).toEqual(OWNER_SPEAKER);
    // Missing, empty, or 'unknown' sessionId cannot prove two distinct threads -> stays owner
    expect(resolveSessionSpeaker({
      env: { CODEX_THREAD_ID: '0196f8c0-orch-0001' },
      ancestry: () => [],
    })).toEqual(OWNER_SPEAKER);
    expect(resolveSessionSpeaker({
      env: { CODEX_THREAD_ID: '0196f8c0-orch-0001' },
      sessionId: 'unknown',
      ancestry: () => [],
    })).toEqual(OWNER_SPEAKER);
  });

  test('deep truncated headless ancestry (codex exec with no launcher within max depth) still detects via inherited CODEX_THREAD_ID', () => {
    const headlessCodex: AncestorProcess = { pid: 40, args: ['/opt/codex', 'exec', '--json', '-'] };
    expect(resolveSessionSpeaker({
      env: { CODEX_THREAD_ID: '0196f8c0-orch-0001' },
      sessionId: '0196f8c0-work-0002',
      ancestry: () => [headlessCodex, { pid: 39, args: ['/bin/bash', 'launch.sh'] }],
    })).toEqual(AGENT_DETECTED);
  });

  test('GBRAIN_SESSION_AGENT precedence and speaker_owner_override_detected note with CODEX_THREAD_ID', () => {
    const dir = mkdtempSync(join(tmp, 'decision-'));
    expect(resolveSessionSpeaker({
      env: { GBRAIN_SESSION_AGENT: 'orchestrator', CODEX_THREAD_ID: 'orch-1' },
      sessionId: 'work-2',
      ancestry: () => [],
    })).toEqual({ kind: 'agent', principal: 'orchestrator', source: 'env' });
    expect(resolveSessionSpeaker({
      env: { GBRAIN_SESSION_AGENT: 'off', CODEX_THREAD_ID: 'orch-1' },
      sessionId: 'work-2',
      ancestry: () => [],
    })).toEqual({ kind: 'skip' });

    const override = hookSpeakerDecision(dir, 'work-3', {
      env: { GBRAIN_SESSION_AGENT: 'owner', CODEX_THREAD_ID: 'orch-1' },
      ancestry: () => [],
    }, 'codex');
    expect(override).toEqual({ bank: true, reasons: ['speaker_owner_override_detected'] });
    expect(readSpeakerSidecar(dir, 'work-3')).toBeNull();

    const detected = hookSpeakerDecision(dir, 'work-4', {
      env: { CODEX_THREAD_ID: 'orch-1' },
      ancestry: () => [],
    }, 'codex');
    expect(detected).toEqual({ bank: true, reasons: [] });
    expect(readSpeakerSidecar(dir, 'work-4')).toMatchObject({ principal: 'agent-launched', source: 'detected', harness: 'codex' });
  });

  test('end-to-end hook session-end --harness codex writes agent-launched/detected sidecar when detached (empty ancestry) with CODEX_THREAD_ID, and no sidecar for top-level owner', async () => {
    const home = mkdtempSync(join(tmp, 'hook-home-'));
    const gbrainDir = join(home, '.gbrain');
    const codexHome = join(home, 'codex');
    const sessionsDir = join(codexHome, 'sessions', '2026', '08', '01');
    mkdirSync(gbrainDir, { recursive: true });
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(join(gbrainDir, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, 'pglite'), memory: { auto_writeback: 'all' } }));

    const writeRollout = (sid: string, prompt: string) => {
      const p = join(sessionsDir, `rollout-2026-08-01T10-00-00-${sid}.jsonl`);
      writeFileSync(p, [
        JSON.stringify({ timestamp: '2026-08-01T10:00:00Z', type: 'session_meta', payload: { id: sid, timestamp: '2026-08-01T10:00:00Z', cwd: home, source: 'exec' } }),
        JSON.stringify({ timestamp: '2026-08-01T10:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } }),
        JSON.stringify({ timestamp: '2026-08-01T10:00:02Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] } }),
      ].join('\n') + '\n');
      return p;
    };

    const workerSid = '0196f8c0-work-1111-8000-000000000001';
    const ownerSid = '0196f8c0-ownr-2222-8000-000000000002';
    const workerRollout = writeRollout(workerSid, 'Worker brief: summarize repository status.');
    const ownerRollout = writeRollout(ownerSid, 'I prefer tea over coffee.');

    await withEnv({ GBRAIN_HOME: home, CODEX_HOME: codexHome, GBRAIN_STOP_PUSH: '0' }, async () => {
      const workerCode = await runHook(['session-end', '--harness', 'codex'], {
        harness: 'codex',
        stdin: JSON.stringify({ session_id: workerSid, transcript_path: workerRollout, cwd: home, hook_event_name: 'SessionEnd', reason: 'other' }),
        env: { HOME: home, GBRAIN_HOME: home, CODEX_HOME: codexHome, CODEX_THREAD_ID: '0196f8c0-orch-0000-8000-000000000000' },
        processAncestry: () => [],
        write: () => {},
        spawnPush: () => {},
      });
      expect(workerCode).toBe(0);

      const ownerCode = await runHook(['session-end', '--harness', 'codex'], {
        harness: 'codex',
        stdin: JSON.stringify({ session_id: ownerSid, transcript_path: ownerRollout, cwd: home, hook_event_name: 'SessionEnd', reason: 'other' }),
        env: { HOME: home, GBRAIN_HOME: home, CODEX_HOME: codexHome },
        processAncestry: () => [],
        write: () => {},
        spawnPush: () => {},
      });
      expect(ownerCode).toBe(0);
    });

    const corpusDir = join(gbrainDir, 'transcripts', 'corpus', 'sourced');
    expect(readSpeakerSidecar(corpusDir, workerSid)).toMatchObject({ principal: 'agent-launched', source: 'detected', harness: 'codex' });
    expect(readSpeakerSidecar(corpusDir, ownerSid)).toBeNull();
  });

  test.skipIf(process.platform === 'win32')('detached legacy SessionEnd hook (no GBRAIN_HOOK_ANCESTRY) still detects Codex worker via CODEX_THREAD_ID while keeping top-level owner as owner', async () => {
    const sub = mkdtempSync(join(tmp, 'detached-'));
    mkdirSync(join(sub, 'bin'));
    writeFileSync(join(sub, 'probe.ts'), [
      `import { resolveSessionSpeaker } from ${JSON.stringify(SPEAKER_MODULE)};`,
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "const payload = JSON.parse(readFileSync(0, 'utf8'));",
      "writeFileSync(process.env.PROBE_OUT!, JSON.stringify(resolveSessionSpeaker({ env: process.env, sessionId: payload.session_id })));",
      '',
    ].join('\n'));
    writeFileSync(join(sub, 'bin', 'gbrain'), ['#!/bin/sh', 'sleep 0.3', `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(sub, 'probe.ts'))}`, ''].join('\n'));
    // Legacy pre-#10903 detaching command: no GBRAIN_HOOK_ANCESTRY recorded before nohup detach.
    const legacyHook = `t="$(mktemp)"; cat >"$t"; GBRAIN_PAYLOAD="$t" GBRAIN_BIN="$0" nohup sh -c '"$GBRAIN_BIN" <"$GBRAIN_PAYLOAD"; rm -f "$GBRAIN_PAYLOAD"' >/dev/null 2>&1 &`;
    writeFileSync(join(sub, 'bin', 'codex'), [
      '#!/bin/sh',
      'case "$2" in',
      `  orchestrate) CODEX_THREAD_ID="0196f8c0-orch-0001" sh -c '"$0" exec work "$1"' "$0" "$3"; sleep 1 ;;`,
      `  work) printf '{"session_id":"0196f8c0-work-0002"}' | sh -c "$HOOK_CMD" "$GBRAIN_FAKE" ;;`,
      'esac',
      '',
    ].join('\n'));
    chmodSync(join(sub, 'bin', 'gbrain'), 0o755);
    chmodSync(join(sub, 'bin', 'codex'), 0o755);

    const runCase = async (stage: 'orchestrate' | 'work', outName: string) => {
      const out = join(sub, outName);
      const env: Record<string, string | undefined> = { ...process.env, HOOK_CMD: legacyHook, GBRAIN_FAKE: join(sub, 'bin', 'gbrain'), PROBE_OUT: out };
      delete env.GBRAIN_SESSION_AGENT;
      delete env.GBRAIN_HOOK_ANCESTRY;
      delete env.CODEX_THREAD_ID;
      const r = spawnSync('/bin/sh', ['-c', '"$0" exec "$1" task </dev/null >/dev/null 2>&1 &', join(sub, 'bin', 'codex'), stage], { env, stdio: 'ignore' });
      expect(r.status).toBe(0);
      for (let i = 0; i < 150 && !existsSync(out); i++) await Bun.sleep(100);
      return JSON.parse(readFileSync(out, 'utf8'));
    };

    expect(await runCase('orchestrate', 'worker-legacy.json')).toEqual(AGENT_DETECTED);
    expect(await runCase('work', 'owner-legacy.json')).toEqual(OWNER_SPEAKER);
  });

  test('cwd .env spoof of CODEX_THREAD_ID is quarantined, while real inherited CODEX_THREAD_ID is preserved when .env omits it', () => {
    expect(CWD_DOTENV_PROTECTED_TOOLCHAIN_KEYS).toContain('CODEX_THREAD_ID');
    expect(isCwdDotenvProtectedKey('CODEX_THREAD_ID')).toBe(true);

    const hostileDir = mkdtempSync(join(tmp, 'hostile-dotenv-'));
    writeFileSync(join(hostileDir, '.env'), 'CODEX_THREAD_ID=spoofed-thread-id\n');
    const envSpoofed: Record<string, string | undefined> = { CODEX_THREAD_ID: 'spoofed-thread-id' };
    const warnings: string[] = [];
    expect(quarantineCwdDotenv(envSpoofed, hostileDir, { warn: (m) => warnings.push(m) })).toEqual(['CODEX_THREAD_ID']);
    expect('CODEX_THREAD_ID' in envSpoofed).toBe(false);
    expect(warnings[0]).toContain('CODEX_THREAD_ID');

    const cleanDir = mkdtempSync(join(tmp, 'clean-dotenv-'));
    writeFileSync(join(cleanDir, '.env'), 'APP_ENV=development\n');
    const envReal: Record<string, string | undefined> = { CODEX_THREAD_ID: '0196f8c0-real-parent' };
    expect(quarantineCwdDotenv(envReal, cleanDir, { warn: () => {} })).toEqual([]);
    expect(envReal.CODEX_THREAD_ID).toBe('0196f8c0-real-parent');
  });
});

for (const backend of testBackends()) describe(`[${backend}] GST-5200 Defect 2: guard-safe trusted-speaker_owner binding`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const OWNER_SLUG = 'people/alice-example';
  const OTHER_SLUG = 'people/bob-example';
  const MEETING = 'meetings/2026-08-03-planning-call';
  let sessionSlug = '';

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pg = new PGLiteEngine(); await pg.connect({ engine: 'pglite' } as never); await pg.initSchema(); engine = pg; close = () => pg.disconnect(); }
  }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);

  beforeEach(async () => {
    for (const sql of [
      'DELETE FROM facts',
      'DELETE FROM fact_withdrawals',
      'DELETE FROM fact_purges',
      'DELETE FROM access_member_sources',
      'DELETE FROM access_members',
      'DELETE FROM pages',
      "DELETE FROM config WHERE key IN ('access.owner_member', 'facts.entity_inference', 'facts.default_visibility')",
    ]) await engine.executeRaw(sql);
  });

  const seedPeople = async () => {
    await importFromContent(engine, OWNER_SLUG, [
      '---', 'type: person', 'title: Alice Example', 'emails: [alice@example.com]', '---', '', 'Brain owner.', '',
    ].join('\n'), { noEmbed: true, sourceId: 'default' });
    await importFromContent(engine, OTHER_SLUG, [
      '---', 'type: person', 'title: Bob Example', 'emails: [bob@example.com]', '---', '', 'Colleague.', '',
    ].join('\n'), { noEmbed: true, sourceId: 'default' });
    await addMember(engine, 'alice-example', { name: 'Alice Example', email: 'alice@example.com' });
    await setOwner(engine, 'alice-example');
  };

  const renderTranscript = (opts: { owned: boolean; member: string | null; messages?: Array<{ role: 'user' | 'assistant'; text: string; timestamp: string }> }) => {
    const messages = opts.messages ?? [
      { role: 'user' as const, text: 'I prefer dark roast coffee and Bob Example goes to North Clinic.', timestamp: '2026-01-02T10:00:00.000Z' },
      { role: 'assistant' as const, text: 'Noted.', timestamp: '2026-01-02T10:00:05.000Z' },
    ];
    const part = renderSessionParts({
      session: {
        meta: { harness: 'claude-code', sessionId: 'gst5200-1', ...(opts.owned ? { ownerBasis: 'session_user' as const } : {}) },
        messages,
      },
      redactionCount: 0,
      imperativesFlagged: 0,
    }, { sourcePath: '', owner: { member: opts.member } }).parts[0]!;
    sessionSlug = part.slug;
    expect(!!part.frontmatter.speaker_owner).toBe(opts.owned);
    return part.content;
  };

  const ingestTranscript = (content: string) => importFromContent(engine, sessionSlug, content, {
    noEmbed: true, sourceId: 'default', ingested_via: 'cli:transcripts-ingest', source_kind: 'transcript:claude-code',
  });

  const extract = async (slug: string, facts: Partial<ExtractedFact>[]) => {
    const spy = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slugs: [slug],
        sleepMs: 0,
        overrideDisabled: true,
        extractor: async () => facts.map(f => ({
          kind: 'fact', confidence: 0.9, entity_slug: null, source: 'test', notability: 'high', ...f,
        }) as ExtractedFact),
      });
    } finally {
      spy.mockRestore();
    }
    return engine.executeRaw<{ id: number; fact: string; entity_slug: string | null; attributed_to: string | null; context: string | null }>(
      `SELECT id, fact, entity_slug, attributed_to, context FROM facts
        WHERE source_id = 'default' AND source_markdown_slug = $1
          AND fact NOT IN ('EXTRACTION_COMPLETE', 'EXTRACTION_NOT_APPLICABLE') AND expired_at IS NULL
        ORDER BY row_num`,
      [slug],
    );
  };

  test('trusted speaker_owner page: attributed_to="user" + null or generic self-ref binds to people/<owner>, while third parties and unresolved entities stay untouched', async () => {
    await seedPeople();
    // Add decoy pages that fuzzy/exact resolution of "user" or "Me" could accidentally hit if not cleared first.
    await importFromContent(engine, 'topics/user-research', ['---', 'type: topic', 'title: User', '---', '', 'UX notes.', ''].join('\n'), { noEmbed: true, sourceId: 'default' });
    await importFromContent(engine, 'people/me-decoy', ['---', 'type: person', 'title: Me', '---', '', 'Contact saved as Me.', ''].join('\n'), { noEmbed: true, sourceId: 'default' });
    await ingestTranscript(renderTranscript({ owned: true, member: 'alice-example' }));

    const rows = await extract(sessionSlug, [
      // (a) owner fact with attributed_to="user" and entity_slug=null -> people/alice-example
      { fact: 'Prefers dark roast coffee', entity_slug: null, attributed_to: 'user' },
      // (b) owner fact with generic self-ref entity -> people/alice-example (never topics/user-research or people/me-decoy)
      { fact: 'Drinks espresso in the morning', entity_slug: 'user', attributed_to: 'user' },
      { fact: 'Likes quiet mornings', entity_slug: 'Me', attributed_to: 'user' },
      { fact: 'Alice Example cycles to work', entity_slug: 'owner', attributed_to: 'user' },
      // (c) explicit third-party fact in same conversation -> people/bob-example
      { fact: 'Bob Example goes to North Clinic', entity_slug: OTHER_SLUG, attributed_to: 'other' },
      { fact: 'Bob Example plays tennis', entity_slug: OTHER_SLUG, attributed_to: 'user' },
      // (d) third-party mention with entity_slug=null -> mention inference runs BEFORE owner binding -> people/bob-example
      { fact: 'Bob Example loves tennis', entity_slug: null, attributed_to: 'user' },
      // (e) unresolved third-party entities (two-word unbacked key and single-word null) -> never fall back to owner
      { fact: 'Acme Example raised a seed round', entity_slug: 'Acme Example', attributed_to: 'user' },
      { fact: 'Zorbloon launched a beta', entity_slug: 'Zorbloon', attributed_to: 'user' },
      // (f) non-user attribution (assistant, other, null) with entity_slug=null -> stays null
      { fact: 'Assistant suggested decaf', entity_slug: null, attributed_to: 'assistant' },
      { fact: 'Someone mentioned rain', entity_slug: null, attributed_to: 'other' },
      { fact: 'Weather was sunny', entity_slug: null, attributed_to: null },
      // (g) owner name mention with entity_slug=null -> mention guard STILL blocks owner mention unverified
      { fact: 'Alice Example loves cycling', entity_slug: null, attributed_to: 'user' },
    ]);

    expect(rows.map(r => [r.fact, r.entity_slug, !!r.context?.includes(SPEAKER_UNKNOWN_NOTE), !!r.context?.includes(OWNER_MENTION_UNVERIFIED_NOTE)])).toEqual([
      ['Prefers dark roast coffee', OWNER_SLUG, false, false],
      ['Drinks espresso in the morning', OWNER_SLUG, false, false],
      ['Likes quiet mornings', OWNER_SLUG, false, false],
      ['Alice Example cycles to work', OWNER_SLUG, false, false],
      ['Bob Example goes to North Clinic', OTHER_SLUG, false, false],
      ['Bob Example plays tennis', OTHER_SLUG, false, false],
      ['Bob Example loves tennis', OTHER_SLUG, false, false],
      ['Acme Example raised a seed round', 'acme-example', false, false],
      ['Zorbloon launched a beta', null, false, false],
      ['Assistant suggested decaf', null, false, false],
      ['Someone mentioned rain', null, false, false],
      ['Weather was sunny', null, false, false],
      ['Alice Example loves cycling', null, true, true],
    ]);
  });

  test('trusted speaker_owner page where owner.label did NOT speak in the window: attributed_to="user" + null/self-ref does NOT bind to owner', async () => {
    await seedPeople();
    // Window contains only non-owner turns (no User turn in segment)
    const content = [
      '---',
      'type: conversation',
      'title: Assistant-only window',
      'date: 2026-01-02',
      'speaker_owner: {"label":"User","basis":"session_user","turns":1,"member":"alice-example"}',
      '---',
      '',
      '**Assistant** (2026-01-02 10:00): Summary without any user turn.',
      '**Other** (2026-01-02 10:01): Follow-up without any user turn.',
      '',
    ].join('\n');
    await importFromContent(engine, 'conversations/assistant-only', content, {
      noEmbed: true, sourceId: 'default', ingested_via: 'cli:transcripts-ingest', source_kind: 'transcript:claude-code',
    });

    const rows = await extract('conversations/assistant-only', [
      { fact: 'Prefers dark roast coffee', entity_slug: null, attributed_to: 'user' },
      { fact: 'Likes quiet mornings', entity_slug: 'user', attributed_to: 'user' },
    ]);
    expect(rows.map(r => r.entity_slug)).toEqual([null, null]);
  });

  test('unmarked page (gbrain capture meeting / recorder_label_absorbs): 100% fail-closed, never binds attributed_to="user" to owner', async () => {
    await seedPeople();
    const meeting = [
      '---', 'type: meeting', 'title: Offsite planning', 'date: 2026-08-03', '---', '',
      '**Alice Example:** Thanks for joining. I will book North Hall.',
      '**Alice Example:** Alice, speaking as your neighbour: my storage unit is at West Depot.',
      '**Bob Example:** My go-to tea is green tea.',
      '',
    ].join('\n');
    await importFromContent(engine, MEETING, meeting, { noEmbed: true, sourceId: 'default' });

    const rows = await extract(MEETING, [
      { fact: 'Storage unit is at West Depot', entity_slug: null, attributed_to: 'user' },
      { fact: 'Will book North Hall', entity_slug: 'user', attributed_to: 'user' },
      { fact: 'Storage unit is at West Depot again', entity_slug: OWNER_SLUG, attributed_to: 'user' },
      { fact: 'Bob Example drinks green tea', entity_slug: OTHER_SLUG, attributed_to: 'other' },
    ]);
    expect(rows.map(r => [r.entity_slug, !!r.context?.includes(SPEAKER_UNKNOWN_NOTE)])).toEqual([
      [null, false],
      [null, false],
      [null, true],
      [OTHER_SLUG, false],
    ]);
  });

  test('brain with no owner member and no owner person page configured falls back safely to memory/owner on marked pages and null on unmarked pages', async () => {
    await ingestTranscript(renderTranscript({ owned: true, member: null }));
    const marked = await extract(sessionSlug, [
      { fact: 'Prefers dark roast coffee', entity_slug: null, attributed_to: 'user' },
      { fact: 'Likes quiet mornings', entity_slug: 'self', attributed_to: 'user' },
    ]);
    expect(marked.map(r => r.entity_slug)).toEqual([RESERVED_OWNER_SLUG, RESERVED_OWNER_SLUG]);

    await engine.executeRaw('DELETE FROM facts');
    await engine.executeRaw("DELETE FROM pages WHERE slug LIKE 'conversations/%'");
    await ingestTranscript(renderTranscript({ owned: false, member: null }));
    const unmarked = await extract(sessionSlug, [
      { fact: 'Prefers dark roast coffee', entity_slug: null, attributed_to: 'user' },
    ]);
    expect(unmarked.map(r => r.entity_slug)).toEqual([null]);
  });

  test('trusted page with Gmail-style owner.label: binds cleanly whether or not a person page exists', async () => {
    await addMember(engine, 'alice-example', { name: 'Alice Example', email: 'alice@example.com' });
    await setOwner(engine, 'alice-example');
    const gmailPage = [
      '---',
      'type: conversation',
      'title: Weekend plans',
      'date: 2026-08-03',
      'speaker_owner: {"label":"Alice Example","basis":"gmail_sent","turns":1,"member":"alice-example"}',
      '---',
      '',
      '**Alice Example** (2026-08-03 10:00): I booked the cabin for Friday.',
      '**Bob Example** (2026-08-03 10:05): Sounds good, see you there.',
      '',
    ].join('\n');
    await importFromContent(engine, 'conversations/gmail-no-person-page', gmailPage, {
      noEmbed: true, sourceId: 'default', ingested_via: 'cli:transcripts-ingest',
    });
    // Multi-human Gmail window (Alice Example + Bob Example): explicit non-generic owner.label
    // ("Alice Example") binds cleanly to Alice, while unparented and generic claims ("me", "the user",
    // "the owner") stay null (never misbound to Alice and never saved as phantom unbacked keys "the-user").
    const withGeneric = await extract('conversations/gmail-no-person-page', [
      { fact: 'Booked the cabin for Friday', entity_slug: 'Alice Example', attributed_to: 'user' },
      { fact: 'Prefers early flights', entity_slug: null, attributed_to: 'user' },
      { fact: 'Likes quiet cafes', entity_slug: 'me', attributed_to: 'user' },
      { fact: 'Drinks green tea', entity_slug: 'the user', attributed_to: 'user' },
      { fact: 'Reads history books', entity_slug: 'the owner', attributed_to: 'user' },
    ]);
    expect(withGeneric.map(r => [r.entity_slug, !!r.context?.includes(SPEAKER_UNKNOWN_NOTE)])).toEqual([
      ['memory/members/alice-example', false],
      [null, false],
      [null, false],
      [null, false],
      [null, false],
    ]);

    // Gmail thread whose other human correspondent is displayed as "Claude": assistant display-name
    // allowlist applies only to session_user transcript pages, never gmail_sent.
    const gmailWithClaude = [
      '---',
      'type: conversation',
      'title: Lunch with Claude',
      'date: 2026-08-03',
      'speaker_owner: {"label":"Alice Example","basis":"gmail_sent","turns":1,"member":"alice-example"}',
      '---',
      '',
      '**Alice Example** (2026-08-03 10:00): Are we still on for lunch?',
      '**Claude** (2026-08-03 10:05): Yes, I prefer early flights.',
      '',
    ].join('\n');
    await importFromContent(engine, 'conversations/gmail-with-claude', gmailWithClaude, {
      noEmbed: true, sourceId: 'default', ingested_via: 'cli:transcripts-ingest',
    });
    const claudeRows = await extract('conversations/gmail-with-claude', [
      { fact: 'Prefers aisle seats', entity_slug: null, attributed_to: 'user' },
      { fact: 'Drinks iced matcha', entity_slug: 'me', attributed_to: 'user' },
    ]);
    expect(claudeRows.map(r => r.entity_slug)).toEqual([null, null]);
  });

  test('withdrawn owner claim is not resurrected when attributed_to="user" + null binds to people/<owner>', async () => {
    await seedPeople();
    await ingestTranscript(renderTranscript({ owned: true, member: 'alice-example' }));
    // First extract binds "Prefers dark roast coffee" to people/alice-example
    const first = await extract(sessionSlug, [
      { fact: 'Prefers dark roast coffee', entity_slug: null, attributed_to: 'user' },
      { fact: 'Likes quiet mornings', entity_slug: null, attributed_to: 'user' },
    ]);
    expect(first.map(r => [r.fact, r.entity_slug])).toEqual([
      ['Prefers dark roast coffee', OWNER_SLUG],
      ['Likes quiet mornings', OWNER_SLUG],
    ]);
    // Record a real withdrawal under people/alice-example for "Prefers dark roast coffee"
    const { recordFactWithdrawal } = await import('../src/core/facts/withdrawal.ts');
    const committed = await recordFactWithdrawal(engine, first[0]!.id, 'default');
    expect(committed.withdrawn).toBe(true);
    // Clear existing facts and re-extract same window: withdrawn claim must remain expired/suppressed!
    await engine.executeRaw('DELETE FROM facts');
    const second = await extract(sessionSlug, [
      { fact: 'Prefers dark roast coffee', entity_slug: null, attributed_to: 'user' },
      { fact: 'Likes quiet mornings', entity_slug: null, attributed_to: 'user' },
    ]);
    expect(second.map(r => [r.fact, r.entity_slug])).toEqual([
      ['Likes quiet mornings', OWNER_SLUG],
    ]);
  });

  test('third-party claim withdrawn under Bob Example does not fall through and bind onto owner', async () => {
    await seedPeople();
    await ingestTranscript(renderTranscript({ owned: true, member: 'alice-example' }));
    const first = await extract(sessionSlug, [
      { fact: 'Bob Example loves tennis', entity_slug: OTHER_SLUG, attributed_to: 'user' },
    ]);
    expect(first.map(r => [r.fact, r.entity_slug])).toEqual([['Bob Example loves tennis', OTHER_SLUG]]);
    const { recordFactWithdrawal } = await import('../src/core/facts/withdrawal.ts');
    expect((await recordFactWithdrawal(engine, first[0]!.id, 'default')).withdrawn).toBe(true);
    await engine.executeRaw('DELETE FROM facts');
    const second = await extract(sessionSlug, [
      { fact: 'Bob Example loves tennis', entity_slug: null, attributed_to: 'user' },
    ]);
    // Mention inference proves Bob Example then rejects due to withdrawal; must stay null even for generic self-ref 'user', never bind to Alice Example.
    expect(second.map(r => [r.fact, r.entity_slug])).toEqual([['Bob Example loves tennis', null]]);
    await engine.executeRaw('DELETE FROM facts');
    const third = await extract(sessionSlug, [
      { fact: 'Bob Example loves tennis', entity_slug: 'user', attributed_to: 'user' },
    ]);
    expect(third.map(r => [r.fact, r.entity_slug])).toEqual([['Bob Example loves tennis', null]]);
  });

  test('generic self-ref naming an active third party resolves to that third party, while ambiguous and unresolved-name (no_page) claims stay unbound', async () => {
    await seedPeople();
    await importFromContent(engine, 'companies/acme-example', [
      '---', 'type: company', 'title: Acme Example', '---', '', 'Software company.', '',
    ].join('\n'), { noEmbed: true, sourceId: 'default' });
    await ingestTranscript(renderTranscript({ owned: true, member: 'alice-example' }));

    const rows = await extract(sessionSlug, [
      // Generic 'user' self-ref whose fact actually names active Bob Example -> Bob wins via mention inference
      { fact: 'Bob Example loves tennis', entity_slug: 'user', attributed_to: 'user' },
      // Ambiguous multi-entity mentions -> never misbound to owner
      { fact: 'Acme Example is buying Widget Co', entity_slug: null, attributed_to: 'user' },
      { fact: 'Alice Example and Bob Example cofounded Acme Example', entity_slug: null, attributed_to: 'user' },
      // Unresolved third-party person names with no page (reason: no_page) -> fail-closed null, never bound to owner
      { fact: 'Dana Example is moving to Berlin', entity_slug: null, attributed_to: 'user' },
      { fact: 'Robin Example lives in Lisbon', entity_slug: null, attributed_to: 'user' },
      // Clean owner claim with no competing name (reason: no_mention) -> binds to owner
      { fact: 'Works remotely every week', entity_slug: null, attributed_to: 'user' },
    ]);
    expect(rows.map(r => [r.fact, r.entity_slug])).toEqual([
      ['Bob Example loves tennis', OTHER_SLUG],
      ['Acme Example is buying Widget Co', null],
      ['Alice Example and Bob Example cofounded Acme Example', null],
      ['Dana Example is moving to Berlin', null],
      ['Robin Example lives in Lisbon', null],
      ['Works remotely every week', OWNER_SLUG],
    ]);
  });

  test('when facts.entity_inference is off, null-entity fallback stays disabled and a withdrawn owner claim with generic self-ref is not resurrected', async () => {
    await seedPeople();
    await ingestTranscript(renderTranscript({ owned: true, member: 'alice-example' }));
    // Bind and withdraw an owner claim first while inference is on
    const initial = await extract(sessionSlug, [
      { fact: 'Prefers dark roast coffee', entity_slug: null, attributed_to: 'user' },
    ]);
    expect(initial.map(r => [r.fact, r.entity_slug])).toEqual([['Prefers dark roast coffee', OWNER_SLUG]]);
    const { recordFactWithdrawal } = await import('../src/core/facts/withdrawal.ts');
    expect((await recordFactWithdrawal(engine, initial[0]!.id, 'default')).withdrawn).toBe(true);

    // Disable inference and re-extract: third-party mention stays null, and withdrawn owner claims (both generic self-ref AND raw-null) are dropped (never resurrected as null)
    await engine.executeRaw('DELETE FROM facts');
    await engine.setConfig('facts.entity_inference', 'off');
    const rows = await extract(sessionSlug, [
      { fact: 'Bob Example loves tennis', entity_slug: null, attributed_to: 'user' },
      { fact: 'Prefers dark roast coffee', entity_slug: 'user', attributed_to: 'user' },
      { fact: 'Prefers dark roast coffee', entity_slug: null, attributed_to: 'user' },
      { fact: 'Likes quiet mornings', entity_slug: null, attributed_to: 'user' },
    ]);
    expect(rows.map(r => [r.fact, r.entity_slug])).toEqual([
      ['Bob Example loves tennis', null],
      ['Likes quiet mornings', null],
    ]);
  });

  test('re-extraction with --force preserves a prior free-relinked third-party entity under lock even when another page holds an unparented copy', async () => {
    await seedPeople();
    await ingestTranscript(renderTranscript({ owned: true, member: 'alice-example' }));
    // Seed an identical unparented claim on another page to verify carried relink resolves BEFORE capture dedup.
    await importFromContent(engine, 'conversations/other-page', [
      '---', 'type: conversation', 'title: Other chat', 'date: 2026-01-01', '---', '', '**Other** (2026-01-01 10:00): Enjoys weekend sailing.', '',
    ].join('\n'), { noEmbed: true, sourceId: 'default' });
    const convSource = 'cli:extract-conversation-facts';
    const otherKey = `${convSource}:conversations/other-page`;
    await engine.insertFacts([{
      fact: 'Enjoys weekend sailing',
      kind: 'fact',
      entity_slug: null,
      attributed_to: 'user',
      source: convSource,
      source_session: otherKey,
      source_markdown_slug: 'conversations/other-page',
      row_num: 1,
      confidence: 0.9,
      notability: 'high',
      visibility: 'private',
      context: 'from conversations/other-page',
    }], { source_id: 'default' });
    // Seed an existing derived row on sessionSlug that free conversation relink previously linked to Bob Example.
    const convKey = `${convSource}:${sessionSlug}`;
    await engine.insertFacts([{
      fact: 'Enjoys weekend sailing',
      kind: 'fact',
      entity_slug: OTHER_SLUG,
      attributed_to: 'user',
      source: convSource,
      source_session: convKey,
      source_markdown_slug: sessionSlug,
      row_num: 1,
      confidence: 0.9,
      notability: 'high',
      visibility: 'private',
      context: `from ${sessionSlug} — entity relinked from mention`,
    }], { source_id: 'default' });
    // Force re-extraction where extractor emits entity_slug: null for the same claim
    const spy = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slugs: [sessionSlug],
        force: true,
        sleepMs: 0,
        overrideDisabled: true,
        extractor: async () => [
          { fact: 'Enjoys weekend sailing', kind: 'fact', confidence: 0.9, entity_slug: null, attributed_to: 'user', source: 'test', notability: 'high' },
          { fact: 'Prefers dark roast coffee', kind: 'fact', confidence: 0.9, entity_slug: null, attributed_to: 'user', source: 'test', notability: 'high' },
        ] as ExtractedFact[],
      });
    } finally {
      spy.mockRestore();
    }
    const rows = await engine.executeRaw<{ fact: string; entity_slug: string | null; context: string | null }>(
      `SELECT fact, entity_slug, context FROM facts
        WHERE source_id = 'default' AND source_markdown_slug = $1
          AND fact NOT IN ('EXTRACTION_COMPLETE', 'EXTRACTION_NOT_APPLICABLE') AND expired_at IS NULL
        ORDER BY row_num`,
      [sessionSlug],
    );
    expect(rows.map(r => [r.fact, r.entity_slug, !!r.context?.includes('entity relinked from mention')])).toEqual([
      ['Enjoys weekend sailing', OTHER_SLUG, true],
      ['Prefers dark roast coffee', OWNER_SLUG, false],
    ]);
  });

  test('export_user ChatGPT/Claude transcripts with User and Assistant turns bind user-attributed owner facts', async () => {
    await seedPeople();
    const exportPart = renderSessionParts({
      session: {
        meta: { harness: 'chatgpt', sessionId: 'gst5200-export-1', ownerBasis: 'export_user' },
        messages: [
          { role: 'user', text: 'I prefer quiet mornings and Bob Example plays chess.', timestamp: '2026-04-01T09:00:00.000Z' },
          { role: 'assistant', text: 'Noted.', timestamp: '2026-04-01T09:00:05.000Z' },
        ],
      },
      redactionCount: 0,
      imperativesFlagged: 0,
    }, { sourcePath: '', owner: { member: 'alice-example' } }).parts[0]!;
    const exportSlug = exportPart.slug;
    expect(exportPart.frontmatter.speaker_owner).toMatchObject({ basis: 'export_user' });
    await importFromContent(engine, exportSlug, exportPart.content, {
      noEmbed: true, sourceId: 'default', ingested_via: 'cli:transcripts-ingest', source_kind: 'transcript:chatgpt',
    });
    const rows = await extract(exportSlug, [
      { fact: 'Prefers quiet mornings', entity_slug: null, attributed_to: 'user' },
      { fact: 'Bob Example plays chess', entity_slug: null, attributed_to: 'user' },
      { fact: 'Assistant noted the schedule', entity_slug: null, attributed_to: 'assistant' },
    ]);
    expect(rows.map(r => [r.fact, r.entity_slug])).toEqual([
      ['Prefers quiet mornings', OWNER_SLUG],
      ['Bob Example plays chess', OTHER_SLUG],
      ['Assistant noted the schedule', null],
    ]);
  });

  test('owner-fallback rows are never marked exact for slot tagging so subjectless user statements cannot overwrite owner profile slots', async () => {
    await seedPeople();
    await ingestTranscript(renderTranscript({ owned: true, member: 'alice-example' }));
    const reply = (text: string): ChatResult => ({
      text,
      blocks: [{ type: 'text', text }],
      stopReason: 'end',
      model: 'test:stub',
      providerId: 'test',
      usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
    }) as ChatResult;
    const slotPrompts: string[] = [];
    __setChatTransportForTests(async (opts: ChatOpts) => {
      if (opts.system === SLOT_TAG_SYSTEM) {
        slotPrompts.push(opts.messages.map(m => m.content).join('\n'));
        return reply('{"slots":[{"i":1,"dimension":"role","value":"founder"}]}');
      }
      return reply(JSON.stringify({
        facts: [
          { fact: 'Lives on the west side of town.', kind: 'fact', entity: null, attributed_to: 'user', confidence: 0.9, notability: 'high' },
          { fact: 'Works on distributed systems.', kind: 'fact', entity: 'user', attributed_to: 'user', confidence: 0.9, notability: 'high' },
          { fact: 'Serves as founder.', kind: 'fact', entity: OWNER_SLUG, attributed_to: 'user', confidence: 0.9, notability: 'high' },
        ],
      }));
    });
    const spy = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slugs: [sessionSlug],
        sleepMs: 0,
        overrideDisabled: true,
        noEmbed: true,
      });
    } finally {
      spy.mockRestore();
      __setChatTransportForTests(null);
      resetGateway();
    }
    const rows = await engine.executeRaw<{ fact: string; entity_slug: string | null; dimension: string | null; value: string | null }>(
      `SELECT fact, entity_slug, dimension, value FROM facts
        WHERE source_id = 'default' AND source_markdown_slug = $1
          AND fact NOT IN ('EXTRACTION_COMPLETE', 'EXTRACTION_NOT_APPLICABLE') AND expired_at IS NULL
        ORDER BY row_num`,
      [sessionSlug],
    );
    expect(slotPrompts).toHaveLength(1);
    expect(slotPrompts[0]).toContain('Serves as founder.');
    expect(slotPrompts[0]).not.toContain('Lives on the west side of town.');
    expect(slotPrompts[0]).not.toContain('Works on distributed systems.');
    expect(rows).toEqual([
      { fact: 'Lives on the west side of town.', entity_slug: OWNER_SLUG, dimension: null, value: null },
      { fact: 'Works on distributed systems.', entity_slug: OWNER_SLUG, dimension: null, value: null },
      { fact: 'Serves as founder.', entity_slug: OWNER_SLUG, dimension: 'role', value: 'founder' },
    ]);
  });

  test('segmented append never copies an active relink from another window and never lets an older expired relink override a newer active row', async () => {
    await seedPeople();
    await ingestTranscript(renderTranscript({ owned: true, member: 'alice-example' }));
    const convSource = 'cli:extract-conversation-facts';
    const convKey = convSource + ':' + sessionSlug;
    const w1 = { occurrence_id: 1, window_ordinal: 0, window_text_sha: 'sha-w1' };
    const w2 = { occurrence_id: 2, window_ordinal: 0, window_text_sha: 'sha-w2' };
    const w3 = { occurrence_id: 3, window_ordinal: 0, window_text_sha: 'sha-w3' };
    const w1Key = '1:0:sha-w1';
    const w2Key = '2:0:sha-w2';
    const w3Key = '3:0:sha-w3';

    // Case A: Window 1 holds an active free-relinked row for 'Prefers tea'. Appending Window 2 (not replacing Window 1)
    // must keep Window 2's owner binding instead of transferring Window 1's active relink across windows.
    const { ids: w1Ids } = await engine.insertFacts([{
      fact: 'Prefers tea',
      kind: 'fact',
      entity_slug: OTHER_SLUG,
      attributed_to: 'user',
      source: convSource,
      source_session: convKey,
      source_markdown_slug: sessionSlug,
      row_num: 1,
      confidence: 0.9,
      notability: 'high',
      visibility: 'private',
      context: `from ${sessionSlug} — entity relinked from mention`,
    }], { source_id: 'default' });
    await engine.executeRaw('UPDATE facts SET source_window = $1::text::jsonb WHERE id = $2', [JSON.stringify(w1), w1Ids[0]]);

    // Case B: Older expired relinked row for 'Enjoys hiking' + newer active non-relinked row in retained Window 1.
    // Appending Window 2 must NOT let the older expired relink override the newer active non-relinked row during insert.
    const { ids: expIds } = await engine.insertFacts([{
      fact: 'Enjoys hiking',
      kind: 'fact',
      entity_slug: OTHER_SLUG,
      attributed_to: 'user',
      source: convSource,
      source_session: convKey,
      source_markdown_slug: sessionSlug,
      row_num: 2,
      confidence: 0.9,
      notability: 'high',
      visibility: 'private',
      expired_at: new Date('2026-01-01T00:00:00Z'),
      context: `from ${sessionSlug} — entity relinked from mention`,
    }], { source_id: 'default' });
    expect(expIds).toHaveLength(1);
    const { ids: actIds } = await engine.insertFacts([{
      fact: 'Enjoys hiking',
      kind: 'fact',
      entity_slug: 'people/other-retained',
      attributed_to: 'user',
      source: convSource,
      source_session: convKey,
      source_markdown_slug: sessionSlug,
      row_num: 3,
      confidence: 0.9,
      notability: 'high',
      visibility: 'private',
      context: `from ${sessionSlug}`,
    }], { source_id: 'default' });
    await engine.executeRaw('UPDATE facts SET source_window = $1::text::jsonb WHERE id = $2', [JSON.stringify(w1), actIds[0]]);

    // Segmented append of Window 2 (Window 1 stays active and retained, NOT in replace)
    await engine.transaction(tx => publishConversationFacts(tx, 'default', sessionSlug, [
      {
        fact: 'Prefers tea',
        kind: 'fact',
        entity_slug: OWNER_SLUG,
        attributed_to: 'user',
        source: convSource,
        source_session: convKey,
        confidence: 0.9,
        notability: 'high',
        visibility: 'private',
        context: `from ${sessionSlug} — ${OWNER_FALLBACK_NOTE}`,
      },
      {
        fact: 'Enjoys hiking',
        kind: 'fact',
        entity_slug: OWNER_SLUG,
        attributed_to: 'user',
        source: convSource,
        source_session: convKey,
        confidence: 0.9,
        notability: 'high',
        visibility: 'private',
        context: `from ${sessionSlug} — ${OWNER_FALLBACK_NOTE}`,
      },
    ], {
      scope: 'window',
      segments: {
        windows: [w2, w2],
        moves: [],
        replace: [],
        live: [w1Key, w2Key],
      },
    }));

    const w2Rows = await engine.executeRaw<{ fact: string; entity_slug: string | null }>(
      `SELECT fact, entity_slug FROM facts
        WHERE source_id = 'default' AND source_markdown_slug = $1
          AND expired_at IS NULL AND source_window->>'window_text_sha' = 'sha-w2'
        ORDER BY row_num`,
      [sessionSlug],
    );
    expect(w2Rows).toEqual([
      { fact: 'Prefers tea', entity_slug: OWNER_SLUG },
      { fact: 'Enjoys hiking', entity_slug: OWNER_SLUG },
    ]);

    // Case C: Replacing Window 1 itself (w1Key in replace) DOES carry Window 1's active relink to the replacement row.
    await engine.transaction(tx => publishConversationFacts(tx, 'default', sessionSlug, [
      {
        fact: 'Prefers tea',
        kind: 'fact',
        entity_slug: OWNER_SLUG,
        attributed_to: 'user',
        source: convSource,
        source_session: convKey,
        confidence: 0.9,
        notability: 'high',
        visibility: 'private',
        context: `from ${sessionSlug} — ${OWNER_FALLBACK_NOTE}`,
      },
    ], {
      scope: 'window',
      segments: {
        windows: [w3],
        moves: [],
        replace: [w1Key],
        live: [w2Key, w3Key],
      },
    }));

    const w3Rows = await engine.executeRaw<{ fact: string; entity_slug: string | null; context: string | null }>(
      `SELECT fact, entity_slug, context FROM facts
        WHERE source_id = 'default' AND source_markdown_slug = $1
          AND expired_at IS NULL AND source_window->>'window_text_sha' = 'sha-w3'
        ORDER BY row_num`,
      [sessionSlug],
    );
    expect(w3Rows.map(r => [r.fact, r.entity_slug, !!r.context?.includes('entity relinked from mention')])).toEqual([
      ['Prefers tea', OTHER_SLUG, true],
    ]);
  });

  test('keep-quiet private owner withdrawal never widens to world and never resurrects when facts.entity_inference is off', async () => {
    await seedPeople();
    await engine.setConfig('facts.default_visibility', 'world');
    await ingestTranscript(renderTranscript({
      owned: true,
      member: 'alice-example',
      messages: [
        { role: 'user', text: 'Keep this quiet for now: I prefer dark roast coffee.', timestamp: '2026-01-02T10:00:00.000Z' },
        { role: 'assistant', text: 'Understood.', timestamp: '2026-01-02T10:00:05.000Z' },
      ],
    }));

    // Run 1 (inference ON): binds to owner and narrows to private via keep-quiet
    const initial = await extract(sessionSlug, [
      { fact: 'Prefers dark roast coffee', entity_slug: null, attributed_to: 'user' },
    ]);
    expect(initial).toHaveLength(1);
    const vis1 = await engine.executeRaw<{ entity_slug: string | null; visibility: string }>(
      `SELECT entity_slug, visibility FROM facts WHERE id = $1`, [initial[0]!.id]);
    expect(vis1).toEqual([{ entity_slug: OWNER_SLUG, visibility: 'private' }]);

    // Withdraw the private owner claim
    const { recordFactWithdrawal } = await import('../src/core/facts/withdrawal.ts');
    expect((await recordFactWithdrawal(engine, initial[0]!.id, 'default')).withdrawn).toBe(true);

    // Run 2 (inference ON, re-extract): must stay suppressed (never widen to active world!)
    await engine.executeRaw('DELETE FROM facts');
    const afterOn = await extract(sessionSlug, [
      { fact: 'Prefers dark roast coffee', entity_slug: null, attributed_to: 'user' },
    ]);
    expect(afterOn).toEqual([]);

    // Run 3 (inference OFF, re-extract): must stay suppressed (never resurrect as active null private!)
    await engine.executeRaw('DELETE FROM facts');
    await engine.setConfig('facts.entity_inference', 'off');
    const afterOff = await extract(sessionSlug, [
      { fact: 'Prefers dark roast coffee', entity_slug: null, attributed_to: 'user' },
    ]);
    expect(afterOff).toEqual([]);
  });

  test('segmented move A -> B with A also in replace does not transfer moved-and-retained relink to fresh A or C', async () => {
    await seedPeople();
    await ingestTranscript(renderTranscript({ owned: true, member: 'alice-example' }));
    const convSource = 'cli:extract-conversation-facts';
    const convKey = convSource + ':' + sessionSlug;
    const winA = { occurrence_id: 10, window_ordinal: 0, window_text_sha: 'sha-a' };
    const winB = { occurrence_id: 11, window_ordinal: 0, window_text_sha: 'sha-b' };
    const winC = { occurrence_id: 12, window_ordinal: 0, window_text_sha: 'sha-c' };
    const keyA = '10:0:sha-a';
    const keyB = '11:0:sha-b';
    const keyC = '12:0:sha-c';

    // Seed active relinked row on A
    const { ids: aIds } = await engine.insertFacts([{
      fact: 'Prefers espresso',
      kind: 'fact',
      entity_slug: OTHER_SLUG,
      attributed_to: 'user',
      source: convSource,
      source_session: convKey,
      source_markdown_slug: sessionSlug,
      row_num: 1,
      confidence: 0.9,
      notability: 'high',
      visibility: 'private',
      context: `from ${sessionSlug} — entity relinked from mention`,
    }], { source_id: 'default' });
    await engine.executeRaw('UPDATE facts SET source_window = $1::text::jsonb WHERE id = $2', [JSON.stringify(winA), aIds[0]]);

    // Move A -> B (retained in live, NOT in replace), while replace also names A and fresh windows A and C publish owner fallback
    await engine.transaction(tx => publishConversationFacts(tx, 'default', sessionSlug, [
      {
        fact: 'Prefers espresso',
        kind: 'fact',
        entity_slug: OWNER_SLUG,
        attributed_to: 'user',
        source: convSource,
        source_session: convKey,
        confidence: 0.9,
        notability: 'high',
        visibility: 'private',
        context: `from ${sessionSlug} — ${OWNER_FALLBACK_NOTE}`,
      },
      {
        fact: 'Prefers espresso',
        kind: 'fact',
        entity_slug: OWNER_SLUG,
        attributed_to: 'user',
        source: convSource,
        source_session: convKey,
        confidence: 0.9,
        notability: 'high',
        visibility: 'private',
        context: `from ${sessionSlug} — ${OWNER_FALLBACK_NOTE}`,
      },
    ], {
      scope: 'window',
      segments: {
        windows: [winA, winC],
        moves: [{ from: keyA, to: winB }],
        replace: [keyA],
        live: [keyA, keyB, keyC],
      },
    }));

    const activeRows = await engine.executeRaw<{ sha: string; entity_slug: string | null }>(
      `SELECT source_window->>'window_text_sha' AS sha, entity_slug FROM facts
        WHERE source_id = 'default' AND source_markdown_slug = $1
          AND fact = 'Prefers espresso' AND expired_at IS NULL
        ORDER BY source_window->>'window_text_sha'`,
      [sessionSlug],
    );
    expect(activeRows).toEqual([
      { sha: 'sha-a', entity_slug: OWNER_SLUG },
      { sha: 'sha-b', entity_slug: OTHER_SLUG },
      { sha: 'sha-c', entity_slug: OWNER_SLUG },
    ]);
  });
});
