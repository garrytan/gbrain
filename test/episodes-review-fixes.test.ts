import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { opaqueId } from '../src/core/episodes/identity.ts';
import { readOpenClawFile } from '../src/core/episodes/openclaw-file.ts';
import { readOpenClawGateway } from '../src/core/episodes/openclaw-gateway.ts';
import { loadFixture, portableSlice } from '../src/core/episodes/portable.ts';
import { enableEpisodes, episodeStatus, importFixture, queryEpisodes } from '../src/core/episodes/service.ts';
import { episodesDue, historicalSlice, previewEpisodes, syncDueEpisodes } from '../src/core/episodes/sync.ts';
import { projectEpisodes } from '../src/core/episodes/projection.ts';
import { episodesStepStatus, isEpisodesWarningCode } from '../src/core/episodes/schedule.ts';
import { EPISODE_REMOVAL_SCHEMA_SQL } from '../src/core/episodes/removal-schema.ts';
import { GatewayTransportError } from '../src/core/transcripts/openclaw-gateway.ts';
import { rewriteEpisodeQuerySourceFlag } from '../src/cli/commands/episodes.ts';
import type { EpisodePolicy, EpisodeRead, EpisodeScope } from '../src/core/episodes/types.ts';
import { parseBunJUnitXml } from '../src/core/episodes/report-xml.ts';
import { defaultTerms, sanitizeEvent } from '../src/core/episodes/validate.ts';
import { readWorker } from '../src/core/episodes/workers.ts';
import { episodeRefusal } from '../src/mcp/episode-admission.ts';
import { disabledOpsForPublishGates, episodesCallerEligible } from '../src/mcp/publish-gates.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

const SCOPE: EpisodeScope = { source_id: 'build', tenant: 'lab', project: 'demo', room: 'dev' };
const dirs: string[] = [];
let sharedHome: string;
let sharedEngine: PGLiteEngine;
let disconnectedEngine: PGLiteEngine;
let reopenEngineA: PGLiteEngine;
let reopenEngineB: PGLiteEngine;

function tempDir(prefix = 'gb-ep-rev-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

beforeAll(async () => {
  sharedHome = mkdtempSync(join(tmpdir(), 'gb-ep-rev-db-'));
  sharedEngine = new PGLiteEngine();
  await sharedEngine.connect({ database_path: join(sharedHome, '.gbrain', 'brain.pglite') });
  await sharedEngine.initSchema();
  disconnectedEngine = new PGLiteEngine();
  reopenEngineA = new PGLiteEngine();
  reopenEngineB = new PGLiteEngine();
});

beforeEach(async () => {
  await resetPgliteState(sharedEngine);
  await sharedEngine.executeRaw("INSERT INTO sources (id, name) VALUES ('build', 'build'), ('build-b', 'build-b') ON CONFLICT (id) DO NOTHING");
});

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { force: true, recursive: true });
});

afterAll(async () => {
  await sharedEngine.disconnect();
  rmSync(sharedHome, { force: true, recursive: true });
});

function eligibleAuth(overrides: Partial<AuthInfo> = {}): AuthInfo {
  return {
    token: 'synthetic',
    principal: { kind: 'oauth_client', id: 'reader' },
    clientId: 'reader',
    clientName: 'Reader',
    scopes: ['read'],
    sourceId: 'build',
    allowedSources: ['build'],
    hasSourceGrant: true,
    allowedOperations: ['episode_query', 'whoami'],
    privatePages: { mode: 'granted_sources', sources: ['build'] },
    expiresAt: Math.floor(Date.now() / 1000) + 1800,
    ...overrides,
  };
}

describe('Pre-landing review critical regression suite', () => {
  test('#1 validate.ts + readers: openclaw-file content_blocks/runtime/error_code, agentrun harness/error, and capy sha256 artifact_hash survive sanitizeEvent unredacted', async () => {
    const dir = tempDir();

    // 1a. openclaw-file toolResult with array content + exitCode + closed errorCode
    const ocPath = join(dir, 'session.jsonl');
    writeFileSync(ocPath, [
      JSON.stringify({ type: 'session', version: 3, id: 'sess-1', timestamp: '2026-01-01T00:00:00Z' }),
      JSON.stringify({
        type: 'message', id: 'm1', timestamp: '2026-01-01T00:00:01Z',
        message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }] },
      }),
      JSON.stringify({
        type: 'message', id: 'm2', timestamp: '2026-01-01T00:00:02Z',
        message: {
          role: 'toolResult', toolCallId: 'c1', toolName: 'bash', isError: true,
          exitCode: 1, errorCode: 'tool_error', content: [{ type: 'text', text: 'boom' }],
        },
      }),
      JSON.stringify({
        type: 'compaction', id: 'c2', timestamp: '2026-01-01T00:00:03Z',
        tokensBefore: 12000,
      }),
    ].join('\n') + '\n');
    const ocReq: EpisodeRead = {
      scope: SCOPE,
      input: { id: 'oc', origin: 'openclaw-file', producer: 'oc', principal: 'p1', path: ocPath },
      cursor: {},
      live: false,
      dictionary: [...defaultTerms],
      maxEvents: 50,
      maxBytes: 1048576,
      since: '2026-01-01T00:00:00Z',
      until: '2026-01-02T00:00:00Z',
      deadline: Date.now() + 5000,
    };
    const ocSlice = await readOpenClawFile(ocReq);
    const toolRes = ocSlice.events.find(e => e.kind === 'tool_result');
    expect(toolRes).toBeDefined();
    const sanOc = sanitizeEvent(toolRes, ocReq);
    expect(sanOc).not.toBeNull();
    expect(sanOc!.redacted).toBe(false);
    expect(sanOc!.runtime).toBe('openclaw');
    expect(sanOc!.error_code).toBe('tool_error');
    expect(sanOc!.result).toEqual({ exit_code: 1, content_blocks: 1 });
    const cp = ocSlice.events.find(e => e.kind === 'compaction');
    expect(cp).toBeDefined();
    const sanCp = sanitizeEvent(cp, ocReq);
    expect(sanCp).not.toBeNull();
    expect(sanCp!.redacted).toBe(false);
    expect(sanCp!.result).toEqual({ tokens_before: 12000 });

    // 1b. worker-capy message attachment with sha256:-prefixed uppercase contentSha
    const capyPath = join(dir, 'capy.json');
    const upperSha = 'SHA256:' + 'AB'.repeat(32);
    writeFileSync(capyPath, JSON.stringify({
      items: [{
        id: '01JMSG0000005',
        source: 'assistant',
        createdAt: '2026-01-01T00:01:00Z',
        attachments: [{ file: { fileId: 'file-1', contentSha: upperSha } }],
      }],
      cursor: null,
      beforeCursor: null,
    }));
    const capyReq: EpisodeRead = {
      scope: SCOPE,
      input: { id: 'capy', origin: 'capy', producer: 'capy', principal: 'p1', path: capyPath },
      cursor: {},
      live: false,
      dictionary: [...defaultTerms],
      maxEvents: 50,
      maxBytes: 1048576,
      since: '2026-01-01T00:00:00Z',
      until: '2026-01-02T00:00:00Z',
      deadline: Date.now() + 5000,
    };
    const capySlice = await readWorker(capyReq);
    const art = capySlice.events.find(e => e.kind === 'artifact');
    expect(art).toBeDefined();
    expect(art!.artifact_hash).toBe('ab'.repeat(32));
    const sanArt = sanitizeEvent(art, capyReq);
    expect(sanArt).not.toBeNull();
    expect(sanArt!.redacted).toBe(false);
    expect(sanArt!.artifact_hash).toBe('ab'.repeat(32));

    // 1c. defaultTerms covers openclaw/agentrun/capy closed harnesses and error codes
    const termSet = new Set(defaultTerms);
    for (const expected of ['openclaw', 'claude-code', 'claude-agent-sdk', 'tool_error', 'rate_limited', 'stream_unavailable', 'execution_failed']) {
      expect(termSet.has(expected)).toBe(true);
    }
  });

  test('#2 publish-gates.ts: tools/list discovery and episodeRefusal agree on attest-configured credentials with and without x-qm-actor', async () => {
    await sharedEngine.setConfig('mcp.publish_episodes', 'true');
    const authWithAttest = eligibleAuth({
      attest: { system: 'qm', ops: ['episode_query'], sources: ['build'] },
    });
    expect(episodesCallerEligible(authWithAttest, { transport: 'http' })).toBe(false);
    const disabled = await disabledOpsForPublishGates(sharedEngine, null, {
      transport: 'http', auth: authWithAttest, checkCaller: true,
    });
    const refusal = await episodeRefusal(
      sharedEngine,
      { remote: true, transport: 'http', sourceId: 'build', auth: authWithAttest },
      operationsByName.episode_query,
      false,
    );
    expect(disabled.has('episode_query')).toBe(true);
    expect(Boolean(refusal)).toBe(true);
    expect(disabled.has('episode_query')).toBe(Boolean(refusal));
  });

  test('#3 worker-common.ts: subdirectory sorting before a multi-slice file advances cursor without generation_changed', async () => {
    const dir = tempDir();
    mkdirSync(join(dir, '00-subdir'));
    writeFileSync(join(dir, '01-events.json'), JSON.stringify({
      items: [
        { id: '01JMSG0000001', source: 'tool', callId: 'toolu_1', calls: [{ tool: 'bash', durationMs: 10 }, { tool: 'read', durationMs: 12 }], createdAt: '2026-01-01T00:01:00Z' },
      ],
      cursor: null,
      beforeCursor: null,
    }));
    const baseReq: EpisodeRead = {
      scope: SCOPE,
      input: { id: 'capy', origin: 'capy', producer: 'capy', principal: 'p1', path: dir },
      cursor: {},
      live: false,
      dictionary: [...defaultTerms],
      maxEvents: 1,
      maxBytes: 1048576,
      since: '2026-01-01T00:00:00Z',
      until: '2026-01-02T00:00:00Z',
      deadline: Date.now() + 5000,
    };
    const s1 = await readWorker(baseReq);
    expect(s1.retry).toBeUndefined();
    expect(s1.events.length).toBe(1);
    expect(s1.more).toBe(true);
    const s2 = await readWorker({ ...baseReq, cursor: s1.cursor });
    expect(s2.retry).toBeUndefined();
    expect(s2.gaps.generation_changed).toBeUndefined();
    expect(s2.events.length).toBe(1);
  });

  test('#4 openclaw-gateway.ts: oversized responses return bytes=0 and discovery respects maxEvents', async () => {
    const req: EpisodeRead = {
      scope: SCOPE,
      input: { id: 'gw', origin: 'openclaw-gateway', producer: 'gw', principal: 'p1', session_key: 'root-key' },
      cursor: {},
      live: false,
      dictionary: [...defaultTerms],
      maxEvents: 2,
      maxBytes: 2048,
      since: '2026-01-01T00:00:00Z',
      until: '2026-01-02T00:00:00Z',
      deadline: Date.now() + 5000,
    };

    // 4a. Oversized sessions.list returns bytes: 0
    const oversizedTransport = {
      async call(method: string) {
        if (method === 'audit.activity.list') return { events: [] };
        if (method === 'sessions.list') return { sessions: [{ key: 'k', pad: 'x'.repeat(4096) }], hasMore: false };
        return {};
      },
    };
    const sA1 = await readOpenClawGateway(req, { transport: oversizedTransport });
    const sA2 = await readOpenClawGateway({ ...req, cursor: sA1.cursor }, { transport: oversizedTransport });
    const sOver = await readOpenClawGateway({ ...req, cursor: sA2.cursor }, { transport: oversizedTransport });
    expect(sOver.gaps.sessions_list_oversized).toBe(1);
    expect(sOver.bytes).toBeLessThanOrEqual(req.maxBytes);
    expect(sOver.bytes).toBe(0);

    // 4a-ii. Oversized sessions.list during cold-resume returns bytes: 0
    const baseSweep = (sA1.cursor as { sweep: Record<string, unknown> }).sweep;
    const coldResumeOver = await readOpenClawGateway({
      ...req,
      cursor: {
        ...sA1.cursor,
        sweep: {
          ...baseSweep,
          phase: 'audit_run',
          activeKeyHash: 'a'.repeat(24),
          activeDepth: 1,
          activeToken: 'corrupt-token',
          listOffset: 0,
        },
      },
    }, { transport: oversizedTransport });
    expect(coldResumeOver.gaps.sessions_list_oversized).toBe(1);
    expect(coldResumeOver.bytes).toBe(0);
    expect(coldResumeOver.retry).toBeUndefined();
    expect(coldResumeOver.more).toBe(true);
    expect((coldResumeOver.cursor as { sweep?: { phase?: string } }).sweep?.phase).toBe('discover');

    // 4a-iii. Oversized chat.history during history phase returns bytes: 0
    const oversizedHistoryTransport = {
      async call(method: string) {
        if (method === 'chat.history') return { messages: [{ id: 'm1', pad: 'y'.repeat(4096) }], hasMore: false };
        return {};
      },
    };
    const histOver = await readOpenClawGateway({
      ...req,
      cursor: {
        ...sA1.cursor,
        sweep: {
          ...baseSweep,
          phase: 'history',
        },
      },
    }, { transport: oversizedHistoryTransport });
    expect(histOver.gaps.chat_history_oversized).toBe(1);
    expect(histOver.bytes).toBe(0);
    expect(histOver.more).toBe(false);

    // 4b. Discovery with 5 child sessions respects maxEvents=2 and paginates with more=true
    const fiveChildrenTransport = {
      async call(method: string) {
        if (method === 'audit.activity.list') return { events: [] };
        if (method === 'sessions.list') {
          return {
            sessions: Array.from({ length: 5 }, (_, i) => {
              const childSessionKey = `child-${i + 1}`;
              return {
                key: childSessionKey,
                parentSessionKey: 'root-key',
                sessionId: `sid-${i + 1}`,
                createdAt: `2026-01-01T00:0${i}:00Z`,
              };
            }),
            hasMore: false,
          };
        }
        return {};
      },
    };
    const d0a = await readOpenClawGateway(req, { transport: fiveChildrenTransport });
    const d0b = await readOpenClawGateway({ ...req, cursor: d0a.cursor }, { transport: fiveChildrenTransport });
    const d1 = await readOpenClawGateway({ ...req, cursor: d0b.cursor }, { transport: fiveChildrenTransport });
    expect(d1.events.length).toBeLessThanOrEqual(2);
    expect(d1.events.length).toBe(2);
    expect(d1.more).toBe(true);
    expect(d1.gaps).toEqual({});
    const d2 = await readOpenClawGateway({ ...req, cursor: d1.cursor }, { transport: fiveChildrenTransport });
    expect(d2.events.length).toBe(2);
    expect(d2.more).toBe(true);
    expect(d2.gaps).toEqual({});
    const d3 = await readOpenClawGateway({ ...req, cursor: d2.cursor }, { transport: fiveChildrenTransport });
    expect(d3.events.length).toBe(1);
    expect(d3.gaps).toEqual({});
  });

  test('#5 ops/episodes.ts: date-only YYYY-MM-DD since/until normalize cleanly instead of returning invalid_query_since/until', async () => {
    const home = tempDir();
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const f = join(home, 'events.jsonl');
      writeFileSync(f, '');
      const policy: EpisodePolicy = {
        ...SCOPE,
        dictionary: [...defaultTerms],
        readers: ['oauth_client:reader'],
        inputs: [{ id: 'a', origin: 'portable', producer: 'p', principal: 'p1', path: f }],
      };
      await enableEpisodes(sharedEngine, policy);
      writeFileSync(f, JSON.stringify({
        schema_version: 'engineering-event/v1',
        ...SCOPE,
        event_id: 'e1',
        producer_stream: 'a',
        seq: 1,
        occurred_at: '2026-01-02T12:00:00Z',
        kind: 'tool_result',
        status: 'ok',
        provenance: 'observed',
        run_id: 'r1',
        tool: 'bash',
        cited_event_ids: [],
        unknown_fields: [],
      }) + '\n');
      await historicalSlice(sharedEngine, policy, '2026-01-01T00:00:00Z', '2026-01-05T00:00:00Z', true);
      await sharedEngine.setConfig('mcp.publish_episodes', 'true');
      const res = await dispatchToolCall(
        sharedEngine,
        'episode_query',
        { source_id: 'build', project: 'demo', view: 'timeline', since: '2026-01-01', until: '2026-01-03' },
        { remote: true, transport: 'http', sourceId: 'build', auth: eligibleAuth() },
      );
      expect(res.isError).not.toBe(true);
      const body = JSON.parse(res.content[0]!.text);
      expect(body.gaps?.invalid_query_since).toBeUndefined();
      expect(body.gaps?.invalid_query_until).toBeUndefined();
      expect(body.items.map((i: { event_id: string }) => i.event_id)).toEqual(['e1']);
    });
  });

  test('#6 portable.ts: trailing EOF line without newline completes in historical mode and stops hot-polling in live mode', async () => {
    const dir = tempDir();
    const f = join(dir, 'no-newline.jsonl');
    const line = JSON.stringify({
      schema_version: 'engineering-event/v1',
      ...SCOPE,
      event_id: 'e1',
      producer_stream: 'a',
      seq: 1,
      occurred_at: '2026-01-01T12:00:00Z',
      kind: 'tool_result',
      status: 'ok',
      provenance: 'observed',
      run_id: 'r1',
      tool: 'bash',
      cited_event_ids: [],
      unknown_fields: [],
    });
    writeFileSync(f, line); // intentionally no trailing newline
    const reqBase: EpisodeRead = {
      scope: SCOPE,
      input: { id: 'a', origin: 'portable', producer: 'p', principal: 'p1', path: f },
      cursor: {},
      live: false,
      dictionary: [...defaultTerms],
      maxEvents: 10,
      maxBytes: 65536,
      since: '2026-01-01T00:00:00Z',
      until: '2026-01-02T00:00:00Z',
      deadline: Date.now() + 5000,
    };
    const hist = await portableSlice(reqBase);
    expect(hist.events.length).toBe(1);
    expect(hist.more).toBe(false);

    const live = await portableSlice({ ...reqBase, live: true });
    expect(live.events.length).toBe(0);
    expect(live.more).toBe(false);
  });

  test('#7 sync.ts: due() skips corrupt local policy files and picks earliest due enrollment', async () => {
    const home = tempDir();
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const fA = join(home, 'a.jsonl');
      const fB = join(home, 'b.jsonl');
      writeFileSync(fA, '');
      writeFileSync(fB, '');
      const policyA: EpisodePolicy = {
        ...SCOPE,
        source_id: 'build',
        dictionary: [...defaultTerms],
        readers: [],
        inputs: [{ id: 'a', origin: 'portable', producer: 'p', principal: 'p1', path: fA }],
      };
      const policyB: EpisodePolicy = {
        ...SCOPE,
        source_id: 'build-b',
        dictionary: [...defaultTerms],
        readers: [],
        inputs: [{ id: 'b', origin: 'portable', producer: 'p', principal: 'p1', path: fB }],
      };
      await enableEpisodes(sharedEngine, policyA);
      await enableEpisodes(sharedEngine, policyB);
      // Plant a corrupt policy file sorting first in episode-inputs/
      writeFileSync(join(home, '.gbrain', 'episode-inputs', '00000000-0000-0000-0000-000000000000.json'), '{not valid json');
      // Make build-b due earlier than build
      await sharedEngine.executeRaw(
        "UPDATE episode_enrollments SET state = jsonb_set(state, '{inputs,a,due}', '2000'::jsonb) WHERE source_incarnation = (SELECT incarnation FROM sources WHERE id = 'build')",
      );
      await sharedEngine.executeRaw(
        "UPDATE episode_enrollments SET state = jsonb_set(state, '{inputs,b,due}', '1000'::jsonb) WHERE source_incarnation = (SELECT incarnation FROM sources WHERE id = 'build-b')",
      );
      expect(await episodesDue(sharedEngine, new Date(5000))).toBe(true);
      const res = await syncDueEpisodes(sharedEngine, new Date(5000), Date.now() + 5000);
      expect(res.code).not.toBe('not_due');
      expect((res as { input?: string }).input).toBe('b');

      // DB/engine errors during due() must propagate rather than silently returning not_due
      await expect(episodesDue(disconnectedEngine, new Date(5000))).rejects.toThrow();
    });
  });

  test('#8 MF-1 historical import cap-hit durably persists retained_events_limit gap across store reopen and loadFixture preserves policy limits', async () => {
    const home = tempDir('gb-ep-mf1-');
    const dbPath = join(home, '.gbrain', 'reopen.pglite');
    await withEnv({ GBRAIN_HOME: home }, async () => {
      await reopenEngineA.connect({ database_path: dbPath });
      await reopenEngineA.initSchema();
      await reopenEngineA.executeRaw("INSERT INTO sources (id, name) VALUES ('build', 'build') ON CONFLICT (id) DO NOTHING");

      const f = join(home, 'hist.jsonl');
      const makeLine = (i: number, sourceId = 'build') => JSON.stringify({
        schema_version: 'engineering-event/v1',
        ...SCOPE,
        source_id: sourceId,
        event_id: `e${i}`,
        producer_stream: 'a',
        seq: i,
        occurred_at: `2026-01-01T00:00:${String(i).padStart(2, '0')}Z`,
        kind: 'tool_result',
        status: 'ok',
        provenance: 'observed',
        run_id: 'r1',
        tool: 'bash',
        cited_event_ids: [],
        unknown_fields: [],
      });
      writeFileSync(f, Array.from({ length: 15 }, (_, idx) => makeLine(idx + 1)).join('\n') + '\n');
      const policy: EpisodePolicy = {
        ...SCOPE,
        retained_events: 20,
        dictionary: [...defaultTerms],
        readers: [],
        inputs: [{ id: 'a', origin: 'portable', producer: 'p', principal: 'p1', path: f }],
      };
      await enableEpisodes(reopenEngineA, policy);

      // Batch 0 control: first batch over cap (30 > 20) on empty partition throws episodes_limit and leaves incomplete coverage
      const fOver = join(home, 'hist-over.jsonl');
      writeFileSync(fOver, Array.from({ length: 30 }, (_, idx) => makeLine(idx + 1, 'build-b')).join('\n') + '\n');
      const policyOver: EpisodePolicy = {
        ...SCOPE,
        source_id: 'build-b',
        retained_events: 20,
        dictionary: [...defaultTerms],
        readers: [],
        inputs: [{ id: 'a', origin: 'portable', producer: 'p', principal: 'p1', path: fOver }],
      };
      await reopenEngineA.executeRaw("INSERT INTO sources (id, name) VALUES ('build-b', 'build-b') ON CONFLICT (id) DO NOTHING");
      await enableEpisodes(reopenEngineA, policyOver);
      await expect(
        historicalSlice(reopenEngineA, policyOver, '2026-01-01T00:00:00Z', '2026-01-01T00:00:59Z', true),
      ).rejects.toMatchObject({ code: 'episodes_limit' });
      const qOver = await queryEpisodes(reopenEngineA, { source_id: 'build-b', project: 'demo', view: 'timeline' });
      expect(qOver.partial).toBe(true);
      expect((qOver.gaps as Record<string, number>).retained_events_limit).toBeGreaterThanOrEqual(1);
      expect((qOver.coverage as { complete: boolean; retained_events_reached: boolean; observed: number })).toMatchObject({
        observed: 0,
        retained_events_reached: true,
        complete: false,
      });

      // Batch 1 (15 <= 20): complete: true
      await historicalSlice(reopenEngineA, policy, '2026-01-01T00:00:00Z', '2026-01-01T00:00:15Z', true);
      const q1 = await queryEpisodes(reopenEngineA, { source_id: 'build', project: 'demo', view: 'timeline' });
      expect((q1.coverage as { complete: boolean; retained_events_reached: boolean }).complete).toBe(true);
      expect((q1.coverage as { retained_events_reached: boolean }).retained_events_reached).toBe(false);

      // Batch 2 (10 more -> 25 > 20): must throw episodes_limit AND durably record retained_events_limit gap
      writeFileSync(f, Array.from({ length: 25 }, (_, idx) => makeLine(idx + 1)).join('\n') + '\n');
      await expect(
        historicalSlice(reopenEngineA, policy, '2026-01-01T00:00:16Z', '2026-01-01T00:00:30Z', true),
      ).rejects.toMatchObject({ code: 'episodes_limit' });

      // Close and REOPEN store on a fresh engine handle to verify durability
      await reopenEngineA.disconnect();
      await reopenEngineB.connect({ database_path: dbPath });
      try {
        const st = await episodeStatus(reopenEngineB, { source_id: 'build', project: 'demo' }) as {
          count: number;
          inputs: Array<{ id: string; gaps: Record<string, number> }>;
        };
        expect(st.count).toBe(15);
        expect(st.inputs[0]!.gaps.retained_events_limit).toBeGreaterThanOrEqual(1);

        const q2 = await queryEpisodes(reopenEngineB, { source_id: 'build', project: 'demo', view: 'timeline' });
        expect(q2.partial).toBe(true);
        expect((q2.gaps as Record<string, number>).retained_events_limit).toBeGreaterThanOrEqual(1);
        expect((q2.coverage as { complete: boolean; retained_events_reached: boolean; retained_events_limit: number })).toMatchObject({
          retained_events_limit: 20,
          retained_events_reached: true,
          complete: false,
        });
      } finally {
        await reopenEngineB.disconnect();
      }

      // loadFixture must preserve retained_events & daily_events from manifest
      const fxDir = join(home, 'fx');
      mkdirSync(fxDir);
      writeFileSync(join(fxDir, 'events.jsonl'), JSON.stringify({
        schema_version: 'engineering-event/v1',
        ...SCOPE,
        event_id: 'e1',
        producer_stream: 'main',
        seq: 1,
        occurred_at: '2026-01-01T00:00:01Z',
        kind: 'tool_result',
        status: 'ok',
        provenance: 'observed',
        run_id: 'r1',
        tool: 'bash',
        cited_event_ids: [],
        unknown_fields: [],
      }) + '\n');
      writeFileSync(join(fxDir, 'fixture.json'), JSON.stringify({
        schema_version: 'engineering-fixture/v1',
        source_id: 'build',
        project: 'demo',
        tenant: 'lab',
        room: 'dev',
        from: '2026-01-01T00:00:00Z',
        until: '2026-01-02T00:00:00Z',
        file: 'events.jsonl',
        dictionary: [],
        retained_events: 105000,
        daily_events: 100000,
        releases: [{ event_id: 'e1', producer_stream: 'main', first_available_at: '2026-01-01T00:00:02Z' }],
      }));
      const fx = await loadFixture(join(fxDir, 'fixture.json'), 'build', 'demo', '2026-01-02T00:00:00Z');
      expect(fx.policy.retained_events).toBe(105000);
      expect(fx.policy.daily_events).toBe(100000);

      // importFixture on second batch exceeding retained_events records retained_events_limit gap too
      writeFileSync(join(fxDir, 'events.jsonl'), Array.from({ length: 120 }, (_, i) => JSON.stringify({
        schema_version: 'engineering-event/v1',
        ...SCOPE,
        event_id: `e${i + 1}`,
        producer_stream: 'main',
        seq: i + 1,
        occurred_at: '2026-01-01T00:00:01Z',
        kind: 'tool_result',
        status: 'ok',
        provenance: 'observed',
        run_id: 'r1',
        tool: 'bash',
        cited_event_ids: [],
        unknown_fields: [],
      })).join('\n') + '\n');
      writeFileSync(join(fxDir, 'fixture.json'), JSON.stringify({
        schema_version: 'engineering-fixture/v1',
        source_id: 'build',
        project: 'demo',
        tenant: 'lab',
        room: 'dev',
        from: '2026-01-01T00:00:00Z',
        until: '2026-01-02T00:00:00Z',
        file: 'events.jsonl',
        dictionary: [],
        retained_events: 105,
        releases: Array.from({ length: 120 }, (_, i) => ({
          event_id: `e${i + 1}`,
          producer_stream: 'main',
          first_available_at: '2026-01-01T00:00:02Z',
        })),
      }));
      const fxCap = await loadFixture(join(fxDir, 'fixture.json'), 'build', 'demo', '2026-01-02T00:00:00Z');
      const r1 = await importFixture(sharedEngine, fxCap);
      expect(r1.more).toBe(true);
      await expect(importFixture(sharedEngine, fxCap, r1.receipt)).rejects.toMatchObject({ code: 'episodes_limit' });
      const qFx = await queryEpisodes(sharedEngine, { source_id: 'build', project: 'demo', view: 'timeline' });
      expect(qFx.partial).toBe(true);
      expect((qFx.gaps as Record<string, number>).retained_events_limit).toBeGreaterThanOrEqual(1);
      expect((qFx.coverage as { complete: boolean; retained_events_reached: boolean }).complete).toBe(false);
    });
  });

  test('#9 MF-2 undated (occurred_at: null) reversals and disputes stay fail-closed under --until with explicit ordering uncertainty (no synthetic timestamps)', async () => {
    const { projectEpisodes } = await import('../src/core/episodes/projection.ts');
    const baseObs = {
      schema_version: 'engineering-event/v1' as const,
      ...SCOPE,
      input_id: 'main',
      origin: 'portable' as const,
      producer: 'prod-main',
      principal: 'p-main',
      worker_id: 'w1',
      verifier: false,
      redacted: false,
      cited_event_ids: [] as string[],
      unknown_fields: [] as string[],
      first_available_at: '2026-01-01T10:00:00Z',
    };
    const rows = [
      {
        ...baseObs,
        event_id: 'fx1',
        producer_stream: 'main',
        seq: 1,
        occurred_at: '2026-01-01T09:00:00Z',
        kind: 'correction' as const,
        status: 'passed' as const,
        provenance: 'observed' as const,
        run_id: 'r1',
        tool: 'bash',
        test_id: 't1',
        applicability: 'always',
      },
      {
        ...baseObs,
        event_id: 'vf1',
        producer_stream: 'check',
        producer: 'prod-check',
        principal: 'p-check',
        worker_id: 'w2',
        verifier: true,
        seq: 1,
        occurred_at: '2026-01-01T09:05:00Z',
        kind: 'verification' as const,
        status: 'passed' as const,
        provenance: 'observed' as const,
        run_id: 'r2',
        test_id: 't1',
        target_id: 'fx1',
        verdict: 'supports' as const,
        applicability: 'always',
      },
      {
        ...baseObs,
        event_id: 'rn1',
        producer_stream: 'main',
        seq: 2,
        occurred_at: null,
        kind: 'correction' as const,
        status: 'reverted' as const,
        provenance: 'observed' as const,
        run_id: 'r3',
        target_id: 'fx1',
        reason: 'reverted',
        first_available_at: '2026-01-01T12:00:00Z',
      },
    ];

    // Under --until (both after and before first_available_at — no synthetic timestamp substitution):
    // fx1 MUST remain reverted (fail-closed) and explicit uncertainty gap must surface.
    for (const until of ['2026-01-01T13:00:00Z', '2026-01-01T11:00:00Z']) {
      const res = projectEpisodes(rows, { source_id: 'build', project: 'demo', view: 'timeline', until }, '2026-01-02T00:00:00Z');
      const fx = res.items.find(i => i.event_id === 'fx1');
      expect(fx).toBeDefined();
      expect(fx!.evidence_eligibility).toBe('reverted');
      expect(fx!.reverted).toBe(true);
      expect(fx!.reverted_by_event_ids).toEqual(['rn1']);
      expect(res.partial).toBe(true);
      expect(res.gaps.undated_reversal_uncertain_order).toBeGreaterThanOrEqual(1);
    }

    // Undated contradicting verification also stays fail-closed under --until with explicit uncertainty gap
    const disputeRows = [
      rows[0]!,
      rows[1]!,
      {
        ...baseObs,
        event_id: 'ds1',
        producer_stream: 'check',
        producer: 'prod-check',
        principal: 'p-check',
        worker_id: 'w2',
        verifier: true,
        seq: 2,
        occurred_at: null,
        kind: 'verification' as const,
        status: 'failed' as const,
        provenance: 'observed' as const,
        run_id: 'r4',
        test_id: 't1',
        target_id: 'fx1',
        verdict: 'contradicts' as const,
        first_available_at: '2026-01-01T12:00:00Z',
      },
    ];
    const dRes = projectEpisodes(disputeRows, { source_id: 'build', project: 'demo', view: 'timeline', until: '2026-01-01T13:00:00Z' }, '2026-01-02T00:00:00Z');
    const fxD = dRes.items.find(i => i.event_id === 'fx1');
    expect(fxD!.evidence_eligibility).toBe('disputed');
    expect(fxD!.disputed).toBe(true);
    expect(dRes.partial).toBe(true);
    expect(dRes.gaps.undated_dispute_uncertain_order).toBeGreaterThanOrEqual(1);

    // Control: undated supporting verification MUST NOT grant eligibility under --until (stays unverified)
    const undatedSupportRows = [
      rows[0]!,
      { ...rows[1]!, occurred_at: null },
    ];
    const sRes = projectEpisodes(undatedSupportRows, { source_id: 'build', project: 'demo', view: 'timeline', until: '2026-01-01T13:00:00Z' }, '2026-01-02T00:00:00Z');
    const fxS = sRes.items.find(i => i.event_id === 'fx1');
    expect(fxS!.evidence_eligibility).toBe('unverified');
  });

  test('#10 openclaw-file.ts: unterminated oversized record terminates without more:true spin and detects subsequent truncation/rotation', async () => {
    const dir = tempDir('gb-ep-oc-over-');
    const ocPath = join(dir, 'session.jsonl');
    const header = JSON.stringify({ type: 'session', version: 3, id: 's-over', timestamp: '2026-01-01T00:00:00Z' });
    const hugeUnterminated = '{"type":"message","pad":"' + 'x'.repeat(70000) + '"';
    writeFileSync(ocPath, header + '\n' + hugeUnterminated); // no trailing newline

    const baseReq: EpisodeRead = {
      scope: SCOPE,
      input: { id: 'oc', origin: 'openclaw-file', producer: 'oc', principal: 'p1', path: ocPath },
      cursor: {},
      live: false,
      dictionary: [...defaultTerms],
      maxEvents: 50,
      maxBytes: 1048576,
      since: '2026-01-01T00:00:00Z',
      until: '2026-01-02T00:00:00Z',
      deadline: Date.now() + 5000,
    };

    // Historical mode must record oversized_record once and return more: false
    const hist = await readOpenClawFile(baseReq);
    expect(hist.gaps.oversized_record).toBe(1);
    expect(hist.more).toBe(false);

    // Live mode must NOT spin with more: true at EOF, and must detect file rotation after oversized discard
    const live1 = await readOpenClawFile({ ...baseReq, live: true });
    expect(live1.gaps.oversized_record).toBe(1);
    expect(live1.more).toBe(false);

    // Replace file with a smaller rotated session (new header, smaller size) -> must NOT stay wedged
    const rotatedHeader = JSON.stringify({ type: 'session', version: 3, id: 's-rotated', timestamp: '2026-01-01T01:00:00Z' });
    const msg = JSON.stringify({
      type: 'message', id: 'm1', timestamp: '2026-01-01T01:00:01Z',
      message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }] },
    });
    writeFileSync(ocPath, rotatedHeader + '\n' + msg + '\n');
    const live2 = await readOpenClawFile({ ...baseReq, live: true, cursor: live1.cursor });
    expect(live2.events.length).toBeGreaterThanOrEqual(1);
  });

  test('#11 worker-common.ts: live multi-file directory preserves incomplete trailing record in file 1 without advancing past it', async () => {
    const dir = tempDir('gb-ep-wc-tail-');
    const line1 = JSON.stringify({ run_id: 'ar-run-1', status: 'running' });
    const partialLine2 = '{"run_id":"ar-run-2","status":"completed"'; // incomplete JSONL tail without newline
    writeFileSync(join(dir, '01-stream.jsonl'), line1 + '\n' + partialLine2);
    writeFileSync(join(dir, '02-next.json'), JSON.stringify({ run_id: 'ar-run-3', status: 'completed' }));

    const baseReq: EpisodeRead = {
      scope: SCOPE,
      input: { id: 'ar', origin: 'agentrun', producer: 'agentrun', principal: 'p1', path: dir },
      cursor: {},
      live: true,
      dictionary: [...defaultTerms],
      maxEvents: 50,
      maxBytes: 1048576,
      since: '2026-01-01T00:00:00Z',
      until: '2026-01-02T00:00:00Z',
      deadline: Date.now() + 5000,
    };

    const s1 = await readWorker(baseReq);
    // Must process line1 from 01-stream.jsonl and pause there (NOT advance to 02-next.json and drop partialLine2)
    expect(s1.events.length).toBe(1);
    expect(s1.more).toBe(false);
    expect((s1.cursor as { activeFile?: { name: string } }).activeFile?.name).toMatch(/^id-[a-f0-9]{32}$/);

    // Finish writing partialLine2 + newline -> next poll must recover ar-run-2 AND then read 02-next.json
    writeFileSync(join(dir, '01-stream.jsonl'), line1 + '\n' + partialLine2 + '}\n');
    const s2 = await readWorker({ ...baseReq, cursor: s1.cursor });
    expect(s2.events.length).toBe(2);
  });

  test('#12 worker-capy.ts: multi-slice SSE pagination defers sseCommittedCalls mutation until chunk finishes', async () => {
    const dir = tempDir('gb-ep-sse-');
    const ssePath = join(dir, 'stream.sse');
    const sse = [
      'event: turn/start',
      'data: ' + JSON.stringify({ turn: 1 }),
      '',
      'event: tool_call',
      'data: ' + JSON.stringify({ callId: 'call-1', name: 'bash' }),
      '',
      'event: run',
      'data: ' + JSON.stringify({ phase: 'end' }),
      '',
      'event: transcript',
      'data: ' + JSON.stringify({ id: 'm-1', source: 'tool', callId: 'call-1', calls: [{ tool: 'bash', durationMs: 5 }], createdAt: '2026-01-01T00:01:00Z' }),
      '',
      'event: transcript',
      'data: ' + JSON.stringify({ id: 'm-2', source: 'tool', callId: 'call-2', calls: [{ tool: 'read', durationMs: 7 }], createdAt: '2026-01-01T00:01:05Z' }),
      '',
    ].join('\n');
    writeFileSync(ssePath, sse);

    const baseReq: EpisodeRead = {
      scope: SCOPE,
      input: { id: 'capy', origin: 'capy', producer: 'capy', principal: 'p1', path: ssePath },
      cursor: {},
      live: false,
      dictionary: [...defaultTerms],
      maxEvents: 1,
      maxBytes: 1048576,
      since: '2026-01-01T00:00:00Z',
      until: '2026-01-02T00:00:00Z',
      deadline: Date.now() + 5000,
    };

    const full = await readWorker({ ...baseReq, maxEvents: 50 });
    const paginated: string[] = [];
    let cur: Record<string, unknown> = {};
    for (let i = 0; i < 10; i++) {
      const sl = await readWorker({ ...baseReq, cursor: cur });
      paginated.push(...sl.events.map(e => e.event_id + ':' + (e.result?.provisional ? 'p' : 'c')));
      cur = sl.cursor;
      if (!sl.more) break;
    }
    const expected = full.events.map(e => e.event_id + ':' + (e.result?.provisional ? 'p' : 'c'));
    expect(paginated).toEqual(expected);
  });

  test('#13 sync.ts: previewEpisodes samples pre-existing dated events and live sync does not drop events newer than slice start', async () => {
    const dir = tempDir('gb-ep-preview-');
    const portPath = join(dir, 'events.jsonl');
    writeFileSync(
      portPath,
      JSON.stringify({
        schema_version: 'engineering-event/v1',
        ...SCOPE,
        event_id: 'ev1',
        producer_stream: 'p',
        seq: 1,
        occurred_at: '2026-01-01T00:00:00Z',
        kind: 'tool_result',
        status: 'ok',
        provenance: 'observed',
        run_id: 'r1',
        tool: 'bash',
        cited_event_ids: [],
        unknown_fields: [],
      }) + '\n',
    );
    const policy: EpisodePolicy = {
      ...SCOPE,
      retention_days: 30,
      retained_events: 1000,
      retained_bytes: 1048576,
      dictionary: [...defaultTerms],
      readers: [],
      inputs: [{ id: 'p', origin: 'portable', producer: 'portable', principal: 'p1', path: portPath }],
    };
    const prev = await previewEpisodes(policy);
    expect(prev.count).toBe(1);
    expect(prev.gaps.out_of_range).toBeUndefined();

    const ocPath = join(dir, 'live.jsonl');
    const futureIso = new Date(Date.now() + 5_000).toISOString();
    writeFileSync(
      ocPath,
      JSON.stringify({ type: 'session', id: 'sess-live', timestamp: '2026-01-01T00:00:00Z' }) + '\n' +
      JSON.stringify({ type: 'message', id: 'm1', timestamp: futureIso, message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', isError: true } }) + '\n',
    );
    const home = tempDir('gb-ep-live-home-');
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const livePolicy: EpisodePolicy = {
        ...policy,
        inputs: [{ id: 'oc', origin: 'openclaw-file', producer: 'openclaw', principal: 'p1', path: ocPath }],
      };
      await enableEpisodes(sharedEngine, livePolicy);
      await syncDueEpisodes(sharedEngine, new Date(Date.now() + 120_000), Date.now() + 10_000);
      const q = await queryEpisodes(sharedEngine, { source_id: SCOPE.source_id, project: SCOPE.project, view: 'timeline' });
      expect(Array.isArray(q.items) ? q.items.length : 0).toBeGreaterThanOrEqual(1);
    });
  });

  test('#14 openclaw-file.ts: line-boundary split before a >4 KiB record preserves more=true and reads remaining records', async () => {
    const dir = tempDir('gb-ep-oc-4k-');
    const filePath = join(dir, 'big-lines.jsonl');
    const pad = 'x'.repeat(6000);
    const l1 = JSON.stringify({ type: 'session', id: 'sess-4k', timestamp: '2026-01-01T00:00:00Z' });
    const l2 = JSON.stringify({ type: 'message', id: 'm1', timestamp: '2026-01-01T00:01:00Z', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', isError: true } });
    const l3 = JSON.stringify({
      type: 'message',
      id: 'm2',
      timestamp: '2026-01-01T00:02:00Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: pad },
          { type: 'toolCall', id: 'c2', name: 'bash' },
          { type: 'toolCall', id: 'c3', name: 'read' },
        ],
      },
    });
    writeFileSync(filePath, [l1, l2, l3].join('\n') + '\n');
    const req: EpisodeRead = {
      scope: SCOPE,
      input: { id: 'oc', origin: 'openclaw-file', producer: 'openclaw', principal: 'p1', path: filePath },
      cursor: {},
      live: false,
      dictionary: [...defaultTerms],
      maxEvents: 3,
      maxBytes: 1048576,
      since: '2026-01-01T00:00:00Z',
      until: '2026-01-02T00:00:00Z',
      deadline: Date.now() + 5000,
    };
    const s1 = await readOpenClawFile(req);
    expect(s1.events.length).toBe(2);
    expect(s1.more).toBe(true);
    const s2 = await readOpenClawFile({ ...req, cursor: s1.cursor });
    expect(s2.events.length).toBe(2);
  });

  test('#15 projection-verify.ts: dispute propagation expands experiment_id targets so supporting verification is disputed and ineligible', () => {
    const base = {
      schema: 'engineering-event/v1' as const,
      source_id: SCOPE.source_id,
      tenant: SCOPE.tenant,
      project: SCOPE.project,
      room: SCOPE.room,
      origin: 'portable' as const,
      producer: 'p-a',
      principal: 'p1',
      provenance: 'observed' as const,
    };
    const rows = [
      { ...base, event_id: 'exp-attempt-1', kind: 'experiment_attempt' as const, experiment_id: 'exp-42', status: 'passed' as const, occurred_at: '2026-01-01T00:01:00Z' },
      { ...base, event_id: 'ver-contra-1', producer: 'verifier-ind', principal: 'verifier-1', kind: 'verification' as const, target_id: 'exp-42', verdict: 'contradicts' as const, status: 'failed' as const, occurred_at: '2026-01-01T00:02:00Z' },
      { ...base, event_id: 'ver-support-1', producer: 'verifier-ind-2', principal: 'verifier-2', kind: 'verification' as const, target_id: 'exp-42', verdict: 'supports' as const, status: 'passed' as const, occurred_at: '2026-01-01T00:01:30Z' },
    ];
    const proj = projectEpisodes(rows.map((ev, i) => ({
      ...ev,
      variant_hash: 'v' + String(i),
      revision: i + 1,
      verifier: ev.producer.startsWith('verifier-'),
    })) as unknown as import('../src/core/episodes/types.ts').EpisodeObservation[], { source_id: SCOPE.source_id, project: SCOPE.project, view: 'timeline' }, '2026-01-01T00:05:00Z');
    const support = proj.items.find(i => i.event_id === 'ver-support-1');
    expect(support).toBeDefined();
    expect(support?.disputed).toBe(true);
    expect(support?.evidence_eligibility).toBe('disputed');
    const eligibleOnly = projectEpisodes(rows.map((ev, i) => ({
      ...ev,
      variant_hash: 'v' + String(i),
      revision: i + 1,
      verifier: ev.producer.startsWith('verifier-'),
    })) as unknown as import('../src/core/episodes/types.ts').EpisodeObservation[], { source_id: SCOPE.source_id, project: SCOPE.project, view: 'timeline', eligibility: 'eligible' }, '2026-01-01T00:05:00Z');
    expect(eligibleOnly.items.find(i => i.event_id === 'ver-support-1')).toBeUndefined();
  });

  test('#16 openclaw-gateway.ts: transport oversized error on sessions.list degrades with sessions_list_oversized instead of stalling', async () => {
    const req: EpisodeRead = {
      scope: SCOPE,
      input: { id: 'gw', origin: 'openclaw-gateway', producer: 'openclaw', principal: 'p1', session_key: 'root-key' },
      cursor: {},
      live: false,
      dictionary: [...defaultTerms],
      maxEvents: 10,
      maxBytes: 1048576,
      since: '2026-01-01T00:00:00Z',
      until: '2026-01-02T00:00:00Z',
      deadline: Date.now() + 5000,
    };
    const oversizedTransport = {
      async call(method: string) {
        if (method === 'audit.activity.list') return { events: [] };
        if (method === 'sessions.list') {
          throw new GatewayTransportError({ kind: 'oversized', method: 'sessions.list' });
        }
        return {};
      },
    };
    const s1 = await readOpenClawGateway(req, { transport: oversizedTransport });
    const s2 = await readOpenClawGateway({ ...req, cursor: s1.cursor }, { transport: oversizedTransport });
    const s3 = await readOpenClawGateway({ ...req, cursor: s2.cursor }, { transport: oversizedTransport });
    expect(s3.gaps.sessions_list_oversized).toBe(1);
    expect(s3.retry).toBeUndefined();
    expect(s3.more).toBe(false);
  });

  test('#17 removal-schema + schedule + episodeRefusal requestMeta hardening', async () => {
    expect(EPISODE_REMOVAL_SCHEMA_SQL).toContain('REVOKE ALL ON episode_source_cleanup_claims FROM PUBLIC;');
    expect(isEpisodesWarningCode('not_due')).toBe(false);
    expect(isEpisodesWarningCode('episodes_partial')).toBe(false);
    expect(episodesStepStatus({ due: true, ran: true, more: false, code: 'not_due' })).toEqual({ status: 'skipped', reason: 'not_due' });
    expect(rewriteEpisodeQuerySourceFlag(['--dry-run', '--source', 'build', '--term', '--source', '--', '--source'])).toEqual(['--dry-run', '--source-id', 'build', '--term', '--source', '--', '--source']);
    const op = operationsByName['episode_query'];
    await sharedEngine.setConfig('mcp.publish_episodes', 'true');
    const okMeta = await episodeRefusal(
      sharedEngine,
      {
        transport: 'http',
        sourceId: 'build',
        onBehalfOf: { requestMeta: { progressToken: 1, session_id: 's1' } },
        auth: eligibleAuth(),
      },
      op,
    );
    expect(okMeta).toBeUndefined();
    const refMeta = await episodeRefusal(
      sharedEngine,
      {
        transport: 'http',
        sourceId: 'build',
        onBehalfOf: { requestMeta: { on_behalf_of: ['alice'] } },
        auth: eligibleAuth(),
      },
      op,
    );
    expect(refMeta?.code).toBe('episodes_unavailable');
    const refMalformed = await episodeRefusal(
      sharedEngine,
      {
        transport: 'http',
        sourceId: 'build',
        onBehalfOf: { requestMeta: 'bad' },
        auth: eligibleAuth(),
      },
      op,
    );
    expect(refMalformed?.code).toBe('episodes_unavailable');
  });

  test('#18 worker-capy + worker-agentrun: pinned frameChunkBytes preserves committed SSE transcript events and tail parse gaps across multi-slice pagination', async () => {
    const capyDir = tempDir('gb-ep-capy-pin-');
    writeFileSync(
      join(capyDir, '01-init.json'),
      JSON.stringify({
        items: [{
          id: 'sub_01INIT',
          threadId: 'jam_01PIN',
          parentId: 'jam_01PIN',
          subagentPath: '1',
          taskPath: '1',
          projectId: 'proj_01PIN',
          title: 'p'.repeat(450),
          status: 'done',
          archived: false,
          createdAt: '2026-12-01T10:00:00.000Z',
          updatedAt: '2026-12-01T10:00:05.000Z',
        }],
        cursor: null,
      }),
    );
    const ssePrefix = [
      'event: run',
      'data: {"phase":"start"}',
      '',
      'event: turn',
      'data: {"phase":"start"}',
      '',
      'event: tool_call',
      'data: {"callId":"toolu_01PIN1","name":"bash","text":"x"}',
      '',
      'event: tool_call',
      'data: {"callId":"toolu_01PIN2","name":"read","text":"y"}',
      '',
      'event: turn',
      'data: {"phase":"end","outcome":"settled"}',
      '',
    ].join('\n') + '\n';
    const sseTail = [
      'id: 01JEVPIN0000001',
      'event: transcript',
      'data: {"id":"toolu_01PIN1","source":"tool","tool":"bash","text":"committed","createdAt":"2026-12-01T12:34:56.000Z"}',
      '',
      'event: transcript',
      'data: {broken-json-tail',
      '',
    ].join('\n') + '\n';
    writeFileSync(join(capyDir, '02-live.sse'), ssePrefix + sseTail);
    const initSize = Buffer.byteLength(
      JSON.stringify({
        items: [{
          id: 'sub_01INIT',
          threadId: 'jam_01PIN',
          parentId: 'jam_01PIN',
          subagentPath: '1',
          taskPath: '1',
          projectId: 'proj_01PIN',
          title: 'p'.repeat(450),
          status: 'done',
          archived: false,
          createdAt: '2026-12-01T10:00:00.000Z',
          updatedAt: '2026-12-01T10:00:05.000Z',
        }],
        cursor: null,
      }),
    );
    const capyMaxBytes = initSize + Buffer.byteLength(ssePrefix);
    let capyCursor: Record<string, unknown> = {};
    const capyEvents: import('../src/core/episodes/types.ts').EpisodeEvent[] = [];
    const capyGaps: Record<string, number> = {};
    for (let step = 0; step < 10; step++) {
      const slice = await readWorker({
        scope: SCOPE,
        input: { id: 'in-capy-pin', origin: 'capy', producer: 'capy', principal: 'p1', path: capyDir },
        cursor: capyCursor,
        dictionary: [...defaultTerms, 'bash', 'read'],
        maxBytes: capyMaxBytes,
        maxEvents: 3,
        deadline: Date.now() + 30_000,
        since: '',
        until: '',
        live: false,
      });
      capyEvents.push(...slice.events);
      for (const [k, v] of Object.entries(slice.gaps)) capyGaps[k] = (capyGaps[k] ?? 0) + v;
      capyCursor = slice.cursor;
      if (!slice.more) break;
    }
    const committedTool = capyEvents.find(
      (ev) => ev.kind === 'tool_call' && ev.occurred_at === '2026-12-01T12:34:56.000Z',
    );
    expect(committedTool).toBeDefined();
    expect(capyGaps.malformed_record ?? 0).toBeGreaterThanOrEqual(1);

    const arDir = tempDir('gb-ep-ar-pin-');
    const padJson = JSON.stringify({
      run_id: 'ar_pad_01',
      status: 'completed',
      pending: null,
      prompt: 'z'.repeat(350),
    });
    writeFileSync(join(arDir, '01-pad.json'), padJson);
    const arPrefix = [
      JSON.stringify({ run_id: 'ar_run_1', status: 'running', pending: null, updated_at: '2026-12-01T10:00:01.000Z' }),
      JSON.stringify({ run_id: 'ar_run_2', status: 'running', pending: null, updated_at: '2026-12-01T10:00:02.000Z' }),
      JSON.stringify({ run_id: 'ar_run_3', status: 'completed', pending: null, updated_at: '2026-12-01T10:00:03.000Z' }),
    ].join('\n') + '\n';
    const arTail = [
      '{malformed-agentrun-tail',
      JSON.stringify({ run_id: 'ar_run_4', status: 'completed', pending: null, updated_at: '2026-12-01T10:00:04.000Z' }),
    ].join('\n') + '\n';
    writeFileSync(join(arDir, '02-events.jsonl'), arPrefix + arTail);
    const arMaxBytes = Buffer.byteLength(padJson) + Buffer.byteLength(arPrefix);
    let arCursor: Record<string, unknown> = {};
    const arEvents: import('../src/core/episodes/types.ts').EpisodeEvent[] = [];
    const arGaps: Record<string, number> = {};
    for (let step = 0; step < 10; step++) {
      const slice = await readWorker({
        scope: SCOPE,
        input: { id: 'in-ar-pin', origin: 'agentrun', producer: 'agentrun', principal: 'p1', path: arDir },
        cursor: arCursor,
        dictionary: [...defaultTerms],
        maxBytes: arMaxBytes,
        maxEvents: 2,
        deadline: Date.now() + 30_000,
        since: '',
        until: '',
        live: false,
      });
      arEvents.push(...slice.events);
      for (const [k, v] of Object.entries(slice.gaps)) arGaps[k] = (arGaps[k] ?? 0) + v;
      arCursor = slice.cursor;
      if (!slice.more) break;
    }
    expect(arGaps.malformed_record ?? 0).toBeGreaterThanOrEqual(1);
    expect(arEvents.length).toBeGreaterThanOrEqual(5);
  });

  test('#19 p5 red-team + adversarial fixes: partial line-1 headerHash, rawCallId supersession, Object.hasOwn maps, and cross-slice discardingOversized drain', async () => {
    const ocDir = tempDir('gb-ep-oc-hdr-');
    const ocFile = join(ocDir, 'session.jsonl');
    const line1Full = JSON.stringify({ type: 'session', id: 'sess-live-1', timestamp: '2026-12-01T10:00:00.000Z' });
    writeFileSync(ocFile, line1Full.slice(0, 20));
    const ocBaseReq: EpisodeRead = {
      scope: SCOPE,
      input: { id: 'in-oc-hdr', origin: 'openclaw-file', producer: 'openclaw', principal: 'p1', path: ocFile },
      cursor: {},
      dictionary: [...defaultTerms, 'bash'],
      maxBytes: 65536,
      maxEvents: 50,
      deadline: Date.now() + 30_000,
      since: '',
      until: '',
      live: true,
    };
    const oc1 = await readOpenClawFile(ocBaseReq);
    expect(oc1.retry).toBeUndefined();
    const line2 = JSON.stringify({
      type: 'message',
      id: 'm1',
      timestamp: '2026-12-01T10:00:01.000Z',
      message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc1', name: 'bash', arguments: {} }] },
    });
    writeFileSync(ocFile, line1Full + '\n' + line2 + '\n');
    const oc2 = await readOpenClawFile({ ...ocBaseReq, cursor: oc1.cursor });
    expect(oc2.retry).toBeUndefined();
    expect(oc2.events.length).toBeGreaterThanOrEqual(1);
    const line3 = JSON.stringify({
      type: 'message',
      id: 'm2',
      timestamp: '2026-12-01T10:00:02.000Z',
      message: { role: 'toolResult', toolCallId: 'tc1', toolName: 'bash', isError: false, content: [] },
    });
    writeFileSync(ocFile, line1Full + '\n' + line2 + '\n' + line3 + '\n');
    const oc3 = await readOpenClawFile({ ...ocBaseReq, cursor: oc2.cursor });
    expect(oc3.retry).toBeUndefined();
    expect(oc3.gaps.unprovable_generation ?? 0).toBe(0);
    expect(oc3.events.length).toBeGreaterThanOrEqual(1);

    const supDir = tempDir('gb-ep-capy-sup-');
    const supSse = join(supDir, 'stream.sse');
    const supPart1 = [
      'event: run',
      'data: {"phase":"start"}',
      '',
      'event: turn',
      'data: {"phase":"start"}',
      '',
      'event: tool_call',
      'data: {"callId":"call-sup-42","name":"bash","text":"x"}',
      '',
    ].join('\n') + '\n';
    const supPart2 = [
      'id: 01JEVSUP0001',
      'event: transcript',
      'data: {"id":"msg-distinct-99","callId":"call-sup-42","source":"tool","tool":"bash","text":"done","createdAt":"2026-12-01T12:00:00.000Z"}',
      '',
    ].join('\n') + '\n';
    writeFileSync(supSse, supPart1);
    const supReq: EpisodeRead = {
      scope: SCOPE,
      input: { id: 'in-capy-sup', origin: 'capy', producer: 'capy', principal: 'p1', path: supSse },
      cursor: {},
      dictionary: [...defaultTerms, 'bash'],
      maxBytes: 65536,
      maxEvents: 50,
      deadline: Date.now() + 30_000,
      since: '',
      until: '',
      live: true,
    };
    const sup1 = await readWorker(supReq);
    writeFileSync(supSse, supPart1 + supPart2);
    const sup2 = await readWorker({ ...supReq, cursor: sup1.cursor });
    const allSup = [...sup1.events, ...sup2.events].filter((e) => e.kind === 'tool_call');
    expect(allSup.length).toBe(2);
    expect(allSup[0]!.event_id).toBe(allSup[1]!.event_id);
    const proj = projectEpisodes(
      allSup.map((ev, i) => ({ ...ev, variant_hash: 'v' + String(i), revision: i + 1, verifier: false })) as unknown as import('../src/core/episodes/types.ts').EpisodeObservation[],
      { source_id: SCOPE.source_id, project: SCOPE.project, view: 'timeline' },
      '2026-12-01T12:05:00Z',
    );
    expect(proj.items).toHaveLength(1);
    expect(proj.items[0]!.occurred_at).toBe('2026-12-01T12:00:00.000Z');

    const protoDir = tempDir('gb-ep-proto-');
    const capyProto = join(protoDir, 'capy.json');
    writeFileSync(
      capyProto,
      JSON.stringify({
        items: [{
          id: 'sub_proto',
          threadId: 'jam_01P',
          parentId: 'jam_01P',
          subagentPath: '1',
          taskPath: '1',
          projectId: 'proj_01P',
          status: 'toString',
          archived: false,
          createdAt: '2026-12-01T10:00:00.000Z',
          updatedAt: '2026-12-01T10:00:01.000Z',
        }],
        cursor: null,
      }),
    );
    const capyProtoRes = await readWorker({
      scope: SCOPE,
      input: { id: 'in-capy-proto', origin: 'capy', producer: 'capy', principal: 'p1', path: capyProto },
      cursor: {},
      dictionary: [...defaultTerms],
      maxBytes: 65536,
      maxEvents: 50,
      deadline: Date.now() + 30_000,
      since: '',
      until: '',
      live: false,
    });
    expect(capyProtoRes.events.length).toBeGreaterThanOrEqual(1);
    expect(capyProtoRes.events.every((e) => typeof e.status === 'string')).toBe(true);
    expect(capyProtoRes.events.some((e) => e.status === 'unknown')).toBe(true);
    expect(capyProtoRes.gaps.unmapped_status).toBe(1);

    const arProto = join(protoDir, 'ar.json');
    writeFileSync(arProto, JSON.stringify({ run_id: 'ar_proto_1', status: 'constructor', pending: null }));
    const arProtoRes = await readWorker({
      scope: SCOPE,
      input: { id: 'in-ar-proto', origin: 'agentrun', producer: 'agentrun', principal: 'p1', path: arProto },
      cursor: {},
      dictionary: [...defaultTerms],
      maxBytes: 65536,
      maxEvents: 50,
      deadline: Date.now() + 30_000,
      since: '',
      until: '',
      live: false,
    });
    expect(arProtoRes.events).toHaveLength(1);
    expect(arProtoRes.events[0]!.status).toBe('unknown');
    expect(arProtoRes.gaps.unmapped_status).toBe(1);

    expect(() =>
      parseBunJUnitXml('<testsuites><testsuite name="s"><testcase classname="c" name="x&toString;y"/></testsuite></testsuites>'),
    ).toThrow(/unsupported XML named entity/i);

    const bigDir = tempDir('gb-ep-oversized-');
    const arBig = join(bigDir, 'big.jsonl');
    const arHuge = JSON.stringify({ run_id: 'ar_big', status: 'running', pending: null, pad: 'A'.repeat(110_000) });
    const arAfter = JSON.stringify({ run_id: 'ar_ok_after', status: 'completed', pending: null, updated_at: '2026-12-01T10:00:05.000Z' });
    writeFileSync(arBig, arHuge + '\n' + arAfter + '\n');
    let arBigCursor: Record<string, unknown> = {};
    const arBigEvents: import('../src/core/episodes/types.ts').EpisodeEvent[] = [];
    const arBigGaps: Record<string, number> = {};
    for (let i = 0; i < 8; i++) {
      const s = await readWorker({
        scope: SCOPE,
        input: { id: 'in-ar-big', origin: 'agentrun', producer: 'agentrun', principal: 'p1', path: arBig },
        cursor: arBigCursor,
        dictionary: [...defaultTerms],
        maxBytes: 70_000,
        maxEvents: 20,
        deadline: Date.now() + 30_000,
        since: '',
        until: '',
        live: false,
      });
      arBigEvents.push(...s.events);
      for (const [k, v] of Object.entries(s.gaps)) arBigGaps[k] = (arBigGaps[k] ?? 0) + v;
      arBigCursor = s.cursor;
      if (!s.more) break;
    }
    expect(arBigGaps.oversized_record).toBe(1);
    expect(arBigGaps.malformed_record ?? 0).toBe(0);
    expect(arBigEvents).toHaveLength(1);

    const capyBig = join(bigDir, 'big.sse');
    const hugeFrame = 'event: transcript\ndata: {"id":"big","text":"' + 'B'.repeat(70_000) + '"}\nevent: tool_call\ndata: {"callId":"smuggled","name":"bash"}\n\n';
    const validFrame = 'event: subagent\ndata: {"subagentId":"sub_after","subagentPath":"1","status":"done","archived":false}\n\n';
    writeFileSync(capyBig, hugeFrame + validFrame);
    let capyBigCursor: Record<string, unknown> = {};
    const capyBigEvents: import('../src/core/episodes/types.ts').EpisodeEvent[] = [];
    const capyBigGaps: Record<string, number> = {};
    for (let i = 0; i < 8; i++) {
      const s = await readWorker({
        scope: SCOPE,
        input: { id: 'in-capy-big', origin: 'capy', producer: 'capy', principal: 'p1', path: capyBig },
        cursor: capyBigCursor,
        dictionary: [...defaultTerms, 'bash'],
        maxBytes: 68_000,
        maxEvents: 20,
        deadline: Date.now() + 30_000,
        since: '',
        until: '',
        live: false,
      });
      capyBigEvents.push(...s.events);
      for (const [k, v] of Object.entries(s.gaps)) capyBigGaps[k] = (capyBigGaps[k] ?? 0) + v;
      capyBigCursor = s.cursor;
      if (!s.more) break;
    }
    expect(capyBigGaps.oversized_record).toBe(1);
    expect(capyBigEvents.find((e) => e.kind === 'tool_call')).toBeUndefined();
    expect(capyBigEvents).toHaveLength(1);
  });

  test('#20 projection-verify.ts: failed, contradicted, reverted, BFS-disputed, and expired-target verifications cannot leak into eligible evidence', () => {
    const NOW = '2026-01-10T00:00:00Z';
    const base = (
      overrides: Partial<import('../src/core/episodes/types.ts').EpisodeObservation> & { event_id: string },
    ): import('../src/core/episodes/types.ts').EpisodeObservation => ({
      schema_version: 'engineering-event/v1',
      source_id: 'build',
      tenant: 'lab',
      project: 'demo',
      room: 'dev',
      producer_stream: 's1',
      seq: 1,
      occurred_at: '2026-01-05T00:00:00Z',
      kind: 'correction',
      status: 'passed',
      provenance: 'observed',
      run_id: 'id-run-1',
      worker_id: 'id-worker-author',
      artifact_hash: 'sha256-a1',
      applicability: 'prod',
      cited_event_ids: [],
      unknown_fields: [],
      origin: 'portable',
      producer: 'prod-a',
      principal: 'alice-example',
      verifier: false,
      input_id: 'inp-1',
      first_available_at: '2026-01-05T00:00:05Z',
      redacted: false,
      ...overrides,
    });

    const rows = [
      // (a) Supporting verification with status: 'failed' must NOT promote claim-a
      base({ event_id: 'id-claim-a', seq: 1, artifact_hash: 'sha256-a' }),
      base({
        event_id: 'id-verif-failed',
        kind: 'verification',
        status: 'failed',
        verdict: 'supports',
        target_id: 'id-claim-a',
        artifact_hash: 'sha256-a',
        principal: 'bob-verifier',
        worker_id: 'id-worker-verif',
        verifier: true,
        seq: 2,
      }),
      // (a2) Supporting verification with status: 'unknown' must NOT promote claim-a2
      base({ event_id: 'id-claim-a2', seq: 3, artifact_hash: 'sha256-a2' }),
      base({
        event_id: 'id-verif-unknown',
        kind: 'verification',
        status: 'unknown',
        verdict: 'supports',
        target_id: 'id-claim-a2',
        artifact_hash: 'sha256-a2',
        principal: 'bob-verifier',
        worker_id: 'id-worker-verif',
        verifier: true,
        seq: 4,
      }),
      // (b) Supporting verification itself contradicted by another verification must NOT promote claim-b
      base({ event_id: 'id-claim-b', seq: 5, artifact_hash: 'sha256-b' }),
      base({
        event_id: 'id-verif-b',
        kind: 'verification',
        status: 'passed',
        verdict: 'supports',
        target_id: 'id-claim-b',
        artifact_hash: 'sha256-b',
        principal: 'bob-verifier',
        worker_id: 'id-worker-verif',
        verifier: true,
        seq: 6,
      }),
      base({
        event_id: 'id-contra-verif-b',
        kind: 'verification',
        status: 'failed',
        verdict: 'contradicts',
        target_id: 'id-verif-b',
        artifact_hash: 'sha256-b',
        principal: 'carol-auditor',
        worker_id: 'id-worker-audit',
        verifier: true,
        seq: 7,
      }),
      // (b2) Supporting verification itself reverted must NOT promote claim-b2
      base({ event_id: 'id-claim-b2', seq: 8, artifact_hash: 'sha256-b2' }),
      base({
        event_id: 'id-verif-b2',
        kind: 'verification',
        status: 'passed',
        verdict: 'supports',
        target_id: 'id-claim-b2',
        artifact_hash: 'sha256-b2',
        principal: 'bob-verifier',
        worker_id: 'id-worker-verif',
        verifier: true,
        seq: 9,
      }),
      base({
        event_id: 'id-rev-verif-b2',
        kind: 'correction',
        status: 'reverted',
        target_id: 'id-verif-b2',
        reason: 'reverted-false-pass',
        principal: 'carol-auditor',
        worker_id: 'id-worker-audit',
        seq: 10,
      }),
      // (b3) Supporting verification citing a disputed event (transitive BFS) must NOT leave claim-b3 eligible
      base({ event_id: 'id-root-x', seq: 11, artifact_hash: 'sha256-x' }),
      base({
        event_id: 'id-contra-x',
        kind: 'verification',
        status: 'failed',
        verdict: 'contradicts',
        target_id: 'id-root-x',
        artifact_hash: 'sha256-x',
        principal: 'carol-auditor',
        worker_id: 'id-worker-audit',
        verifier: true,
        seq: 12,
      }),
      base({ event_id: 'id-claim-b3', seq: 13, artifact_hash: 'sha256-b3' }),
      base({
        event_id: 'id-verif-b3',
        kind: 'verification',
        status: 'passed',
        verdict: 'supports',
        target_id: 'id-claim-b3',
        cited_event_ids: ['id-root-x'],
        artifact_hash: 'sha256-b3',
        principal: 'bob-verifier',
        worker_id: 'id-worker-verif',
        verifier: true,
        seq: 14,
      }),
      // (c) Supporting verification targeting an expired claim must NOT itself be eligible
      base({
        event_id: 'id-claim-expired',
        seq: 15,
        artifact_hash: 'sha256-exp',
        valid_until: '2026-01-06T00:00:00Z', // expiry-clock-ok: fixed NOW constant passed to projectEpisodes
      }),
      base({
        event_id: 'id-verif-expired-target',
        kind: 'verification',
        status: 'passed',
        verdict: 'supports',
        target_id: 'id-claim-expired',
        artifact_hash: 'sha256-exp',
        applicability: 'prod',
        principal: 'bob-verifier',
        worker_id: 'id-worker-verif',
        verifier: true,
        seq: 16,
      }),
      // (d) Positive control: valid independent verification supporting valid applicable claim IS eligible
      base({ event_id: 'id-claim-good', seq: 17, artifact_hash: 'sha256-good' }),
      base({
        event_id: 'id-verif-good',
        kind: 'verification',
        status: 'passed',
        verdict: 'supports',
        target_id: 'id-claim-good',
        artifact_hash: 'sha256-good',
        applicability: 'prod',
        principal: 'bob-verifier',
        worker_id: 'id-worker-verif',
        verifier: true,
        seq: 18,
      }),
    ];

    const eligible = projectEpisodes(rows, { view: 'timeline', source_id: 'build', project: 'demo', eligibility: 'eligible' }, NOW);
    const eligibleIds = eligible.items.map((i) => i.event_id).sort();
    expect(eligibleIds).toEqual(['id-claim-good', 'id-verif-good']);

    const all = projectEpisodes(rows, { view: 'timeline', source_id: 'build', project: 'demo', eligibility: 'all' }, NOW);
    const byId = new Map(all.items.map((i) => [i.event_id, i]));
    for (const id of ['id-claim-a', 'id-claim-a2', 'id-claim-b', 'id-claim-b2', 'id-claim-b3']) {
      expect(byId.get(id)?.verification_state).not.toBe('verified_independent');
      expect(byId.get(id)?.evidence_eligibility).toBe('unverified');
    }
    expect(byId.get('id-claim-expired')?.evidence_eligibility).toBe('expired');
    expect(byId.get('id-verif-expired-target')?.verification_state).toBe('reported');
    expect(byId.get('id-verif-expired-target')?.evidence_eligibility).toBe('unverified');
  });

  test('#21 worker-capy.ts: multi-chunk and live-tailed SSE preserves thread identity without raw ID leakage and reconciles split turns', async () => {
    const dir = tempDir('gb-ep-sse-multi-');
    const ssePath = join(dir, 'live.sse');
    const rawThread = 'CANARY_THREAD_SSE_991';
    const expectedSession = opaqueId('session', 'capy', rawThread);
    const expectedRun = opaqueId('run', 'capy', rawThread);
    const expectedWorker = opaqueId('worker', 'capy', rawThread);

    const chunk1 = [
      'event: status',
      'data: ' + JSON.stringify({ threadId: rawThread, status: 'working' }),
      '',
      'event: turn',
      'data: ' + JSON.stringify({ phase: 'start' }),
      '',
      'event: tool_call',
      'data: ' + JSON.stringify({ callId: 'call-split-1', name: 'bash' }),
      '',
    ].join('\n') + '\n';
    writeFileSync(ssePath, chunk1);

    const baseReq: EpisodeRead = {
      scope: SCOPE,
      input: { id: 'capy-live', origin: 'capy', producer: 'capy', principal: 'p1', path: ssePath },
      cursor: {},
      live: true,
      dictionary: [...defaultTerms, 'bash', 'read'],
      maxEvents: 50,
      maxBytes: 1048576,
      since: '',
      until: '',
      deadline: Date.now() + 30_000,
    };

    const s1 = await readWorker(baseReq);
    expect(JSON.stringify(s1.cursor)).not.toContain(rawThread);
    const s1Turn = s1.events.find((e) => e.turn_id && e.kind === 'run');
    expect(s1Turn?.status).toBe('running');
    expect(s1Turn?.session_id).toBe(expectedSession);
    expect(s1Turn?.run_id).toBe(expectedRun);
    expect(s1Turn?.worker_id).toBe(expectedWorker);

    const chunk2 = [
      'event: transcript',
      'data: ' + JSON.stringify({ id: 'm-tool-1', source: 'tool', callId: 'call-split-1', calls: [{ tool: 'bash', durationMs: 12 }], createdAt: '2026-01-01T00:01:00Z' }),
      '',
      'event: subagent',
      'data: ' + JSON.stringify({ subagentId: 'sub_split_1', status: 'working', archived: false }),
      '',
      'event: turn',
      'data: ' + JSON.stringify({ phase: 'end', outcome: 'settled' }),
      '',
      'event: turn',
      'data: ' + JSON.stringify({ phase: 'start' }),
      '',
      'event: turn',
      'data: ' + JSON.stringify({ phase: 'end', outcome: 'settled' }),
      '',
      'event: error',
      'data: ' + JSON.stringify({ code: 'rate_limit' }),
      '',
    ].join('\n') + '\n';
    writeFileSync(ssePath, chunk1 + chunk2);

    const s2 = await readWorker({ ...baseReq, cursor: s1.cursor });
    expect(JSON.stringify(s2.cursor)).not.toContain(rawThread);
    const committedTool = s2.events.find((e) => e.kind === 'tool_call');
    expect(committedTool?.session_id).toBe(expectedSession);
    expect(committedTool?.run_id).toBe(expectedRun);
    expect(committedTool?.worker_id).toBe(expectedWorker);

    const subEv = s2.events.find((e) => e.task_id !== undefined);
    expect(subEv?.session_id).toBe(expectedSession);
    expect(subEv?.parent_run_id).toBe(expectedRun);

    const errEv = s2.events.find((e) => e.status === 'error');
    expect(errEv?.session_id).toBe(expectedSession);
    expect(errEv?.run_id).toBe(expectedRun);
    expect(errEv?.worker_id).toBe(expectedWorker);

    const s2Turns = s2.events.filter((e) => e.turn_id !== undefined && e.kind === 'run');
    expect(s2Turns).toHaveLength(2);
    // First turn end in slice 2 supersedes slice 1's running turn 1 (same event_id & turn_id!)
    expect(s2Turns[0]!.event_id).toBe(s1Turn!.event_id);
    expect(s2Turns[0]!.turn_id).toBe(s1Turn!.turn_id);
    expect(s2Turns[0]!.status).toBe('ok');
    expect(s2Turns[0]!.session_id).toBe(expectedSession);
    expect(s2Turns[0]!.run_id).toBe(expectedRun);
    // Second turn gets ordinal 2 (not shifted to 3!)
    expect(s2Turns[1]!.turn_id).toBe(opaqueId('turn', 'capy', 'live.sse', 2));
    expect(s2Turns[1]!.status).toBe('ok');
    expect(s2Turns[1]!.session_id).toBe(expectedSession);

    // Project both live slices: turn 1 end must supersede provisional running turn 1 with zero observation_conflict
    const projectedObs = [...s1.events, ...s2.events]
      .map((ev) => sanitizeEvent(ev, baseReq))
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .map((ev) => ({ ...ev, first_available_at: '2026-01-01T00:05:00Z' }));
    const proj = projectEpisodes(
      projectedObs,
      { view: 'timeline', source_id: SCOPE.source_id, project: SCOPE.project },
      '2026-01-01T00:10:00Z',
    );
    const projTurns = proj.items.filter((i) => i.turn_id !== undefined && i.kind === 'run');
    expect(projTurns).toHaveLength(2);
    expect(projTurns[0]).toMatchObject({
      event_id: s1Turn!.event_id,
      status: 'ok',
      provisional_superseded: true,
      conflict: false,
      disputed: false,
    });
    expect(proj.gaps.observation_conflict).toBeUndefined();
    expect(proj.disputes).toEqual([]);

    // Also verify maxEvents: 1 pagination across the full file matches single-shot reads for turn IDs & session IDs
    let pCur: Record<string, unknown> = {};
    const pagedEvents: import('../src/core/episodes/types.ts').EpisodeEvent[] = [];
    for (let i = 0; i < 20; i++) {
      const p = await readWorker({ ...baseReq, live: false, maxEvents: 1, cursor: pCur });
      expect(JSON.stringify(p.cursor)).not.toContain(rawThread);
      pagedEvents.push(...p.events);
      pCur = p.cursor;
      if (!p.more) break;
    }
    const pagedTurns = pagedEvents.filter((e) => e.turn_id !== undefined && e.kind === 'run');
    expect(pagedTurns.map((e) => e.turn_id)).toEqual([
      opaqueId('turn', 'capy', 'live.sse', 1),
      opaqueId('turn', 'capy', 'live.sse', 2),
    ]);
    for (const ev of pagedEvents) {
      expect(ev.session_id).toBe(expectedSession);
    }

    // Also verify fixed-file multi-chunk maxBytes split (live: false) preserves identity & turn ordinals
    let bCur: Record<string, unknown> = {};
    const byteChunkEvents: import('../src/core/episodes/types.ts').EpisodeEvent[] = [];
    for (let i = 0; i < 10; i++) {
      const b = await readWorker({
        ...baseReq,
        live: false,
        maxEvents: 50,
        maxBytes: Buffer.byteLength(chunk1, 'utf8'),
        cursor: bCur,
      });
      expect(JSON.stringify(b.cursor)).not.toContain(rawThread);
      byteChunkEvents.push(...b.events);
      bCur = b.cursor;
      if (!b.more) break;
    }
    const byteTurns = byteChunkEvents.filter((e) => e.turn_id !== undefined && e.kind === 'run');
    expect(byteTurns.map((e) => e.turn_id)).toEqual([
      opaqueId('turn', 'capy', 'live.sse', 1),
      opaqueId('turn', 'capy', 'live.sse', 1),
      opaqueId('turn', 'capy', 'live.sse', 2),
    ]);
    for (const ev of byteChunkEvents) {
      expect(ev.session_id).toBe(expectedSession);
    }
  });

  test('#22 openclaw-gateway.ts: discover phase enforces since/until fence on delegation events while still sweeping active pre-enable children', async () => {
    const dir = tempDir('gb-ep-ocgw-fence-');
    const calls: string[] = [];
    const transport = {
      async call(method: string, params?: Record<string, unknown>) {
        calls.push(method + ':' + JSON.stringify(params ?? {}));
        if (method === 'sessions.list') {
          return {
            sessions: [
              { key: 'agent:main:root', sessionId: 'sess-root', createdAt: '2025-01-01T00:00:00Z' },
              { key: 'agent:main:subagent:old-child', spawnedBy: 'agent:main:root', sessionId: 'sess-old', createdAt: '2025-01-01T00:00:00Z' },
              { key: 'agent:main:subagent:just-before', spawnedBy: 'agent:main:root', sessionId: 'sess-before', createdAt: '2026-12-15T23:59:59.999Z' },
              { key: 'agent:main:subagent:at-lower', spawnedBy: 'agent:main:root', sessionId: 'sess-lower', createdAt: '2026-12-16T00:00:00.000Z' },
              { key: 'agent:main:subagent:new-child', spawnedBy: 'agent:main:root', sessionId: 'sess-new', createdAt: '2026-12-16T00:02:00.000Z' },
              { key: 'agent:main:subagent:at-upper', spawnedBy: 'agent:main:root', sessionId: 'sess-upper', createdAt: '2026-12-16T01:00:00.000Z' },
              { key: 'agent:main:subagent:just-after', spawnedBy: 'agent:main:root', sessionId: 'sess-after', createdAt: '2026-12-16T01:00:00.001Z' },
              { key: 'agent:main:subagent:future-child', spawnedBy: 'agent:main:root', sessionId: 'sess-future', createdAt: '2026-12-17T00:00:00.000Z' },
              { key: 'agent:main:subagent:undated-child', spawnedBy: 'agent:main:root', sessionId: 'sess-undated' },
            ],
            hasMore: false,
          };
        }
        if (method === 'audit.activity.list') {
          const sk = String(params?.sessionKey ?? '');
          const kind = String(params?.kind ?? '');
          if (sk === 'agent:main:subagent:old-child' && kind === 'agent_run') {
            return {
              events: [{
                eventId: 'ev-old-child-post-enable',
                eventType: 'agent_run',
                schemaVersion: 1,
                kind: 'agent_run',
                action: 'run',
                status: 'succeeded',
                agentId: 'main',
                runId: 'run-old-post',
                sessionId: 'sess-old',
                sessionKey: ['agent', 'main', 'subagent', 'old-child'].join(':'),
                sequence: 1,
                sourceSequence: 1,
                occurredAt: '2026-12-16T00:05:00.000Z',
                actor: { kind: 'agent', id: 'main' },
                redaction: { mode: 'metadata' },
              }],
              hasMore: false,
            };
          }
          return { events: [], hasMore: false };
        }
        return { messages: [], hasMore: false };
      },
    };

    const fixedNow = Date.parse('2026-12-16T01:00:00.000Z');
    const req: EpisodeRead = {
      scope: SCOPE,
      input: {
        id: 'oc-gw-fence',
        origin: 'openclaw-gateway',
        producer: 'oc-gw',
        principal: 'p1',
        session_key: ['agent', 'main', 'root'].join(':'),
      },
      cursor: {},
      dictionary: [...defaultTerms],
      maxBytes: 1024 * 1024,
      maxEvents: 50,
      deadline: Date.now() + 30_000,
      since: '2026-12-16T00:00:00.000Z',
      until: '2026-12-16T01:00:00.000Z',
      live: true,
    };

    const allEvents: import('../src/core/episodes/types.ts').EpisodeEvent[] = [];
    let cur: Record<string, unknown> = {};
    for (let i = 0; i < 20; i++) {
      const sl = await readOpenClawGateway({ ...req, cursor: cur }, { transport, now: () => fixedNow });
      allEvents.push(...sl.events);
      cur = sl.cursor;
      if (!sl.more) break;
    }

    const delegations = allEvents.filter((e) => e.kind === 'delegation');
    // Only inclusive [sinceMs, untilMs] & [sweep.afterMs, sweep.beforeMs] children emit delegations;
    // below-lower, above-upper, and undated-under-live delegations are excluded at both boundaries.
    expect(delegations.map((d) => d.occurred_at).sort()).toEqual([
      '2026-12-16T00:00:00.000Z',
      '2026-12-16T00:02:00.000Z',
      '2026-12-16T01:00:00.000Z',
    ]);
    // Post-enrollment audit event on the pre-enrollment child MUST still be collected!
    expect(allEvents.some((e) => e.occurred_at === '2026-12-16T00:05:00.000Z')).toBe(true);
  });

  test('#23 worker-capy.ts & worker-agentrun.ts: pinned-chunk frameEventSkip continuation preserves discardingOversized without duplicating events', async () => {
    const dir = tempDir('gb-ep-oversize-pin-');

    // (a) Capy SSE: oversized multi-line frame whose tail after 68KB has event:/data: lines, followed by 4 real frames, read with maxEvents: 2
    const sseFile = join(dir, 'oversize-tail.sse');
    const sseOversize =
      'event: transcript\ndata: {"id":"big","text":"' + 'A'.repeat(69_000) + '"}\n' +
      'event: subagent\ndata: {"subagentId":"smuggled_tail","status":"working","archived":false}\n\n';
    const sseReal = [1, 2, 3, 4]
      .map((n) => 'event: subagent\ndata: {"subagentId":"real_' + n + '","status":"done","archived":false}\n\n')
      .join('');
    writeFileSync(sseFile, sseOversize + sseReal);

    let sseCur: Record<string, unknown> = {};
    const sseEvents: import('../src/core/episodes/types.ts').EpisodeEvent[] = [];
    for (let i = 0; i < 12; i++) {
      const s = await readWorker({
        scope: SCOPE,
        input: { id: 'capy-pin', origin: 'capy', producer: 'capy', principal: 'p1', path: sseFile },
        cursor: sseCur,
        dictionary: [...defaultTerms],
        maxBytes: 68_000,
        maxEvents: 2,
        deadline: Date.now() + 30_000,
        since: '',
        until: '',
        live: false,
      });
      sseEvents.push(...s.events);
      sseCur = s.cursor;
      if (!s.more) break;
    }
    expect(sseEvents).toHaveLength(4);
    expect(new Set(sseEvents.map((e) => e.event_id)).size).toBe(4);

    // (b) AgentRun JSONL: oversized line whose tail after 68KB is valid JSON, followed by 4 real JSONL lines, read with maxEvents: 2
    const arFile = join(dir, 'oversize-tail.jsonl');
    const pad = 'X'.repeat(68_000 - 15);
    const arOversize = '{"run_id":"' + pad + '","a":1}{"run_id":"smuggled_json","status":"completed"}\n';
    const arReal = [1, 2, 3, 4]
      .map((n) => JSON.stringify({ run_id: 'ar-real-' + n, status: 'completed' }) + '\n')
      .join('');
    // Place valid JSON right at byte offset 68_000 so failing to discard the oversized tail parses it!
    const exactOversize = '{"run_id":"' + 'Z'.repeat(68_000 - '{"run_id":"'.length) + '{"run_id":"smuggled_tail","status":"completed"}\n';
    void arOversize;
    writeFileSync(arFile, exactOversize + arReal);

    let arCur: Record<string, unknown> = {};
    const arEvents: import('../src/core/episodes/types.ts').EpisodeEvent[] = [];
    for (let i = 0; i < 12; i++) {
      const s = await readWorker({
        scope: SCOPE,
        input: { id: 'ar-pin', origin: 'agentrun', producer: 'agentrun', principal: 'p1', path: arFile },
        cursor: arCur,
        dictionary: [...defaultTerms],
        maxBytes: 68_000,
        maxEvents: 2,
        deadline: Date.now() + 30_000,
        since: '',
        until: '',
        live: false,
      });
      arEvents.push(...s.events);
      arCur = s.cursor;
      if (!s.more) break;
    }
    expect(arEvents).toHaveLength(4);
    expect(new Set(arEvents.map((e) => e.event_id)).size).toBe(4);
  });

  test('#24 projection-recurrence.ts: 50k-item fixture exact parity, linear scaling, and bounded adversarial budget degradation', () => {
    const mkRow = (
      overrides: Partial<import('../src/core/episodes/types.ts').EpisodeObservation> & { event_id: string },
    ): import('../src/core/episodes/types.ts').EpisodeObservation => ({
      schema_version: 'engineering-event/v1',
      source_id: 'build',
      tenant: 'lab',
      project: 'demo',
      room: 'dev',
      producer_stream: 's-0',
      seq: 1,
      occurred_at: '2026-01-05T00:00:00Z',
      kind: 'test',
      status: 'failed',
      provenance: 'observed',
      run_id: 'id-run-0',
      test_id: 'test-suite-0',
      tool: 'bun-test',
      error_code: 'assertion_failed',
      cited_event_ids: [],
      unknown_fields: [],
      origin: 'portable',
      producer: 'prod-a',
      principal: 'alice-example',
      verifier: false,
      input_id: 'inp-1',
      first_available_at: '2026-01-05T00:00:05Z',
      redacted: false,
      ...overrides,
    });

    // (a) 50,000-item fixture (25,000 distinct recurring failure tuples x 2 runs = 50,000 items)
    const groups = 25_000;
    const rows50k: import('../src/core/episodes/types.ts').EpisodeObservation[] = [];
    for (let g = 0; g < groups; g++) {
      rows50k.push(
        mkRow({
          event_id: 'id-fail-' + g + '-0',
          producer_stream: 's-' + g,
          seq: 1,
          run_id: 'id-run-' + g + '-0',
          test_id: 'test-suite-' + g,
          before_commit: 'c-' + g + '-0',
          after_commit: 'c-' + g + '-1',
        }),
        mkRow({
          event_id: 'id-fail-' + g + '-1',
          producer_stream: 's-' + g,
          seq: 2,
          run_id: 'id-run-' + g + '-1',
          test_id: 'test-suite-' + g,
          before_commit: 'c-' + g + '-1',
          after_commit: 'c-' + g + '-2',
        }),
      );
    }
    const t0 = performance.now();
    const res50k = projectEpisodes(
      rows50k,
      { view: 'recurrence', source_id: 'build', project: 'demo' },
      '2026-01-10T00:00:00Z',
    );
    const elapsed50kMs = performance.now() - t0;
    expect(res50k.items.length).toBe(50_000);
    expect(res50k.partial).toBe(false);
    expect(res50k.gaps.recurrence_budget_exceeded).toBeUndefined();
    expect(elapsed50kMs).toBeLessThan(5000);
    // Spot-check exact recurrence classification parity on first, middle, and last groups
    const byId50k = new Map(res50k.items.map((i) => [i.event_id, i]));
    for (const g of [0, 12_500, 24_999]) {
      const a = byId50k.get('id-fail-' + g + '-0')!;
      const b = byId50k.get('id-fail-' + g + '-1')!;
      expect(a.recurrence_class).toBe('anchor');
      expect(a.recurrence_group?.later_event_ids).toEqual(['id-fail-' + g + '-1']);
      expect(a.recurrence_group?.order_basis).toBe('commit_ancestry');
      expect(b.recurrence_class).toBe('later');
      expect(b.recurrence_group?.anchor_event_id).toBe('id-fail-' + g + '-0');
    }

    // (b) Exact parity across correction + intermediate pass + explicit regression edge
    const parityRows = [
      mkRow({ event_id: 'id-f1', run_id: 'id-r1', test_id: 'suite-p', before_commit: 'c0', after_commit: 'c1', seq: 1 }),
      mkRow({ event_id: 'id-corr1', kind: 'correction', status: 'passed', run_id: 'id-r2', target_id: 'id-f1', before_commit: 'c1', after_commit: 'c2', seq: 2 }),
      mkRow({ event_id: 'id-pass1', kind: 'test', status: 'passed', run_id: 'id-r2', test_id: 'suite-p', before_commit: 'c1', after_commit: 'c2', seq: 3 }),
      mkRow({ event_id: 'id-f2', run_id: 'id-r3', test_id: 'suite-p', before_commit: 'c2', after_commit: 'c3', seq: 4 }),
      mkRow({ event_id: 'id-reg1', kind: 'regression_link', status: 'ok', run_id: 'id-r3', target_id: 'id-f1', cited_event_ids: ['id-f2', 'id-corr1'], seq: 5 }),
    ];
    const parityRes = projectEpisodes(
      parityRows,
      { view: 'recurrence', source_id: 'build', project: 'demo' },
      '2026-01-10T00:00:00Z',
    );
    const parityById = new Map(parityRes.items.map((i) => [i.event_id, i]));
    expect(parityById.get('id-f1')?.recurrence_class).toBe('anchor');
    expect(parityById.get('id-f1')?.recurrence_group?.later_event_ids).toEqual(['id-f2']);
    expect(parityById.get('id-f1')?.recurrence_group?.intermediate_event_ids).toEqual(['id-corr1', 'id-pass1']);
    expect(parityById.get('id-f1')?.recurrence_group?.explicit_edge_ids).toEqual(['id-reg1']);
    expect(parityById.get('id-f1')?.recurrence_group?.match_type).toBe('both');

    // (c) Adversarial dense single-test flaky case triggers clean bounded degradation without stalling
    const advRows: import('../src/core/episodes/types.ts').EpisodeObservation[] = [
      mkRow({ event_id: 'id-adv-anchor', run_id: 'id-adv-r0', test_id: 'flaky-hot', before_commit: 'ac-0', after_commit: 'ac-1', seq: 1 }),
    ];
    for (let i = 0; i < 600; i++) {
      advRows.push(
        mkRow({
          event_id: 'id-adv-p-' + i,
          status: 'passed',
          run_id: 'id-adv-rp-' + i,
          test_id: 'flaky-hot',
          before_commit: 'ac-1',
          after_commit: 'ac-2',
          seq: i * 2 + 2,
        }),
        mkRow({
          event_id: 'id-adv-f-' + i,
          run_id: 'id-adv-rf-' + i,
          test_id: 'flaky-hot',
          before_commit: 'ac-2',
          after_commit: 'ac-3',
          seq: i * 2 + 3,
        }),
      );
    }
    const tAdv = performance.now();
    const advRes = projectEpisodes(
      advRows,
      { view: 'recurrence', source_id: 'build', project: 'demo' },
      '2026-01-10T00:00:00Z',
    );
    const advElapsedMs = performance.now() - tAdv;
    expect(advRes.partial).toBe(true);
    expect(advRes.gaps.recurrence_budget_exceeded).toBe(1);
    expect(advElapsedMs).toBeLessThan(2000);
  });

  test('#25 worker-capy.ts combined chunk-boundary invariant: oversized tail + pinned frameEventSkip + split turn end + committed tool supersession across chunks', async () => {
    const dir = tempDir('gb-ep-sse-combined-');
    const ssePath = join(dir, 'combined.sse');
    const rawThread = 'CANARY_COMBINED_THREAD_777';
    const expectedSession = opaqueId('session', 'capy', rawThread);
    const expectedRun = opaqueId('run', 'capy', rawThread);
    const expectedWorker = opaqueId('worker', 'capy', rawThread);

    // Slice 1: status (sets thread identity) + turn 1 start + provisional tool_call + start of oversized >68KB frame
    const part1 = [
      'event: status',
      'data: ' + JSON.stringify({ threadId: rawThread, status: 'working' }),
      '',
      'event: turn',
      'data: ' + JSON.stringify({ phase: 'start' }),
      '',
      'event: tool_call',
      'data: ' + JSON.stringify({ callId: 'call-combo-1', name: 'bash' }),
      '',
    ].join('\n') + '\n';

    const oversizeFrame =
      'event: transcript\ndata: {"id":"big-combo","text":"' + 'B'.repeat(69_000) + '"}\n' +
      'event: subagent\ndata: {"subagentId":"smuggled_combo_tail","status":"working","archived":false}\n\n';

    // Following oversized frame tail: committed tool transcript + turn 1 end + 2 subagent frames + turn 2 start/end
    // With maxBytes: 68_000 and maxEvents: 2, the chunk containing the oversized tail MUST pin frameEventSkip AND preserve discardingOversized!
    const part2 = [
      'event: transcript',
      'data: ' + JSON.stringify({ id: 'm-combo-tool', source: 'tool', callId: 'call-combo-1', calls: [{ tool: 'bash', durationMs: 9 }], createdAt: '2026-01-01T00:01:00Z' }),
      '',
      'event: turn',
      'data: ' + JSON.stringify({ phase: 'end', outcome: 'settled' }),
      '',
      'event: subagent',
      'data: ' + JSON.stringify({ subagentId: 'sub_combo_a', status: 'done', archived: false }),
      '',
      'event: subagent',
      'data: ' + JSON.stringify({ subagentId: 'sub_combo_b', status: 'done', archived: false }),
      '',
      'event: turn',
      'data: ' + JSON.stringify({ phase: 'start' }),
      '',
      'event: turn',
      'data: ' + JSON.stringify({ phase: 'end', outcome: 'settled' }),
      '',
    ].join('\n') + '\n';

    writeFileSync(ssePath, part1 + oversizeFrame + part2);

    const baseReq: EpisodeRead = {
      scope: SCOPE,
      input: { id: 'capy-combo', origin: 'capy', producer: 'capy', principal: 'p1', path: ssePath },
      cursor: {},
      live: false,
      dictionary: [...defaultTerms, 'bash'],
      maxEvents: 2,
      maxBytes: 68_000,
      since: '',
      until: '',
      deadline: Date.now() + 30_000,
    };

    let cur: Record<string, unknown> = {};
    const allEvents: import('../src/core/episodes/types.ts').EpisodeEvent[] = [];
    const totalGaps: Record<string, number> = {};
    for (let i = 0; i < 20; i++) {
      const s = await readWorker({ ...baseReq, cursor: cur });
      expect(JSON.stringify(s.cursor)).not.toContain(rawThread);
      allEvents.push(...s.events);
      for (const [k, v] of Object.entries(s.gaps)) totalGaps[k] = (totalGaps[k] ?? 0) + v;
      cur = s.cursor;
      if (!s.more) break;
    }

    expect(totalGaps.oversized_record).toBe(1);
    // Every emitted event must carry the persisted thread session_id
    for (const ev of allEvents) {
      expect(ev.session_id).toBe(expectedSession);
    }

    // Project ALL slices together: turn 1 AND tool_call 1 must supersede their provisional rows cleanly,
    // turn 2 must get ordinal 2, smuggled tail subagent must not appear, and zero observation_conflict!
    const obs = allEvents
      .map((ev) => sanitizeEvent(ev, baseReq))
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .map((ev) => ({ ...ev, first_available_at: '2026-01-01T00:05:00Z' }));
    const proj = projectEpisodes(
      obs,
      { view: 'timeline', source_id: SCOPE.source_id, project: SCOPE.project },
      '2026-01-01T00:10:00Z',
    );
    expect(proj.gaps.observation_conflict).toBeUndefined();
    expect(proj.disputes).toEqual([]);

    const turns = proj.items.filter((i) => i.turn_id !== undefined && i.kind === 'run');
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({
      turn_id: opaqueId('turn', 'capy', 'combined.sse', 1),
      status: 'ok',
      provisional_superseded: true,
      conflict: false,
      disputed: false,
      session_id: expectedSession,
      run_id: expectedRun,
      worker_id: expectedWorker,
    });
    expect(turns[1]).toMatchObject({
      turn_id: opaqueId('turn', 'capy', 'combined.sse', 2),
      status: 'ok',
      conflict: false,
      disputed: false,
      session_id: expectedSession,
    });

    const tools = proj.items.filter((i) => i.kind === 'tool_call');
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      tool: 'bash',
      provisional_superseded: true,
      conflict: false,
      disputed: false,
      session_id: expectedSession,
      run_id: expectedRun,
    });

    const subagents = proj.items.filter((i) => i.task_id !== undefined);
    expect(subagents).toHaveLength(2);
    expect(subagents.map((s) => s.task_id).sort()).toEqual([
      opaqueId('task', 'capy', 'sub_combo_a'),
      opaqueId('task', 'capy', 'sub_combo_b'),
    ].sort());
  });

  test('#26 projection-recurrence.ts: hot flaky test aa-hot never starves unrelated zz-other or other partitions, and preserves first-minimal anchor order', () => {
    const mkRow = (
      overrides: Partial<import('../src/core/episodes/types.ts').EpisodeObservation> & { event_id: string },
    ): import('../src/core/episodes/types.ts').EpisodeObservation => ({
      schema_version: 'engineering-event/v1',
      source_id: 'build',
      tenant: 'lab',
      project: 'demo',
      room: 'dev',
      producer_stream: 's-0',
      seq: 1,
      occurred_at: '2026-01-05T00:00:00Z',
      kind: 'test',
      status: 'failed',
      provenance: 'observed',
      run_id: 'id-run-0',
      test_id: 'aa-hot',
      tool: 'bun-test',
      error_code: 'assertion_failed',
      cited_event_ids: [],
      unknown_fields: [],
      origin: 'portable',
      producer: 'prod-a',
      principal: 'alice-example',
      verifier: false,
      input_id: 'inp-1',
      first_available_at: '2026-01-05T00:00:05Z',
      redacted: false,
      ...overrides,
    });

    const rows: import('../src/core/episodes/types.ts').EpisodeObservation[] = [
      mkRow({ event_id: 'id-hot-anchor', run_id: 'id-hot-r0', test_id: 'aa-hot', before_commit: 'hc-0', after_commit: 'hc-1', seq: 1 }),
    ];
    for (let i = 0; i < 600; i++) {
      rows.push(
        mkRow({ event_id: 'id-hot-p-' + i, status: 'passed', run_id: 'id-hot-rp-' + i, test_id: 'aa-hot', before_commit: 'hc-1', after_commit: 'hc-2', seq: i * 2 + 2 }),
        mkRow({ event_id: 'id-hot-f-' + i, run_id: 'id-hot-rf-' + i, test_id: 'aa-hot', before_commit: 'hc-2', after_commit: 'hc-3', seq: i * 2 + 3 }),
      );
    }
    // Unrelated test sorted alphabetically AFTER aa-hot in the SAME partition
    rows.push(
      mkRow({ event_id: 'id-zz-1', run_id: 'id-zz-r1', test_id: 'zz-other', before_commit: 'zc-0', after_commit: 'zc-1', seq: 5000 }),
      mkRow({ event_id: 'id-zz-2', run_id: 'id-zz-r2', test_id: 'zz-other', before_commit: 'zc-1', after_commit: 'zc-2', seq: 5001 }),
    );
    // Unrelated test in a LATER partition (room: 'zz-room')
    rows.push(
      mkRow({ event_id: 'id-part2-1', room: 'zz-room', run_id: 'id-p2-r1', test_id: 'p2-suite', before_commit: 'pc-0', after_commit: 'pc-1', seq: 1 }),
      mkRow({ event_id: 'id-part2-2', room: 'zz-room', run_id: 'id-p2-r2', test_id: 'p2-suite', before_commit: 'pc-1', after_commit: 'pc-2', seq: 2 }),
    );

    const res = projectEpisodes(
      rows,
      { view: 'recurrence', source_id: 'build', project: 'demo' },
      '2026-01-10T00:00:00Z',
    );
    expect(res.partial).toBe(true);
    expect(res.gaps.recurrence_budget_exceeded).toBe(1);
    const byId = new Map(res.items.map((i) => [i.event_id, i]));
    // zz-other in same partition MUST still be fully classified!
    expect(byId.get('id-zz-1')?.recurrence_class).toBe('anchor');
    expect(byId.get('id-zz-1')?.recurrence_group?.later_event_ids).toEqual(['id-zz-2']);
    expect(byId.get('id-zz-2')?.recurrence_class).toBe('later');
    // p2-suite in later partition MUST still be fully classified!
    expect(byId.get('id-part2-1')?.recurrence_class).toBe('anchor');
    expect(byId.get('id-part2-2')?.recurrence_class).toBe('later');

    // First-minimal anchor preservation on incomparable minima [b, a, c] where c < b and a is incomparable:
    // Exact original rule picks 'id-inc-a' (first minimal element), NOT 'id-inc-c'.
    const incRows = [
      mkRow({ event_id: 'id-inc-b', run_id: 'id-inc-rb', test_id: 'inc-suite', occurred_at: '2026-01-05T00:00:01Z', before_commit: 'ic-1', after_commit: 'ic-2', seq: 1 }),
      mkRow({ event_id: 'id-inc-a', run_id: 'id-inc-ra', test_id: 'inc-suite', occurred_at: '2026-01-05T00:00:02Z', seq: 2 }),
      mkRow({ event_id: 'id-inc-c', run_id: 'id-inc-rc', test_id: 'inc-suite', occurred_at: '2026-01-05T00:00:03Z', before_commit: 'ic-0', after_commit: 'ic-1', seq: 3 }),
    ];
    const incRes = projectEpisodes(
      incRows,
      { view: 'recurrence', source_id: 'build', project: 'demo' },
      '2026-01-10T00:00:00Z',
    );
    const incById = new Map(incRes.items.map((i) => [i.event_id, i]));
    expect(incById.get('id-inc-a')?.recurrence_class).toBe('anchor');
  });

  test('#27 openclaw-gateway.ts: undated chat.history messages fail closed under live enrollment fence and --until', async () => {
    const transport = {
      async call(method: string) {
        if (method === 'audit.activity.list') return { events: [], hasMore: false };
        if (method === 'sessions.list') return { sessions: [], hasMore: false };
        if (method === 'chat.history') {
          return {
            sessionId: 'sess-hist-fence',
            messages: [
              { role: 'system', __openclaw: { id: 'undated-reset', kind: 'reset' } },
              { role: 'custom', customType: 'run-failed-before-reply', __openclaw: { id: 'undated-fail' } },
              { role: 'assistant', __openclaw: { id: 'undated-tool' }, content: [{ type: 'toolCall', id: 'tc-undated', name: 'bash' }] },
              {
                role: 'assistant',
                timestamp: '2026-12-16T00:10:00.000Z',
                __openclaw: { id: 'dated-ok' },
                content: [{ type: 'toolCall', id: 'tc-dated', name: 'bash' }],
              },
            ],
            hasMore: false,
          };
        }
        return {};
      },
    };

    const fixedNow = Date.parse('2026-12-16T01:00:00.000Z');
    const req: EpisodeRead = {
      scope: SCOPE,
      input: { id: 'oc-gw-hist-fence', origin: 'openclaw-gateway', producer: 'oc-gw', principal: 'p1', session_key: 'agent:main:root' },
      cursor: {},
      dictionary: [...defaultTerms, 'bash'],
      maxBytes: 1024 * 1024,
      maxEvents: 50,
      deadline: Date.now() + 30_000,
      since: '2026-12-16T00:00:00.000Z',
      until: '2026-12-16T01:00:00.000Z',
      live: true,
    };

    const collected: import('../src/core/episodes/types.ts').EpisodeEvent[] = [];
    let cur: Record<string, unknown> = {};
    for (let i = 0; i < 15; i++) {
      const sl = await readOpenClawGateway({ ...req, cursor: cur }, { transport, now: () => fixedNow, includeChatHistoryRefs: true });
      collected.push(...sl.events);
      cur = sl.cursor;
      if (!sl.more) break;
    }
    expect(collected).toHaveLength(1);
    expect(collected[0]!.occurred_at).toBe('2026-12-16T00:10:00.000Z');
  });

  test('#28 openclaw-gateway.ts: chat.history page exceeding maxEvents paginates losslessly via historyLastEventId without advancing watermark prematurely', async () => {
    let histCalls = 0;
    const transport = {
      async call(method: string, params?: Record<string, unknown>) {
        if (method === 'audit.activity.list') return { events: [], hasMore: false };
        if (method === 'sessions.list') return { sessions: [], hasMore: false };
        if (method === 'chat.history') {
          histCalls++;
          const offset = Number(params?.offset ?? 0);
          if (offset === 0) {
            return {
              sessionId: 'sess-hist-page',
              messages: [
                {
                  role: 'assistant',
                  timestamp: '2026-12-16T00:10:00.000Z',
                  __openclaw: { id: 'msg-p1-a' },
                  content: [
                    { type: 'toolCall', id: 'tc-1', name: 'bash' },
                    { type: 'toolCall', id: 'tc-2', name: 'bash' },
                    { type: 'toolCall', id: 'tc-3', name: 'bash' },
                  ],
                },
                {
                  role: 'assistant',
                  timestamp: '2026-12-16T00:11:00.000Z',
                  __openclaw: { id: 'msg-p1-b' },
                  content: [
                    { type: 'toolCall', id: 'tc-4', name: 'unmapped_secret_tool' },
                    { type: 'toolCall', id: 'tc-5', name: 'bash' },
                  ],
                },
              ],
              hasMore: true,
              nextOffset: 2,
            };
          }
          return {
            sessionId: 'sess-hist-page',
            messages: [
              {
                role: 'assistant',
                timestamp: '2026-12-16T00:12:00.000Z',
                __openclaw: { id: 'msg-p2-a' },
                content: [{ type: 'toolCall', id: 'tc-6', name: 'bash' }],
              },
            ],
            hasMore: false,
          };
        }
        return {};
      },
    };

    const fixedNow = Date.parse('2026-12-16T01:00:00.000Z');
    const req: EpisodeRead = {
      scope: SCOPE,
      input: { id: 'oc-gw-hist-skip', origin: 'openclaw-gateway', producer: 'oc-gw', principal: 'p1', session_key: 'agent:main:root' },
      cursor: {},
      dictionary: [...defaultTerms, 'bash'],
      maxBytes: 1024 * 1024,
      maxEvents: 2,
      deadline: Date.now() + 30_000,
      since: '2026-12-16T00:00:00.000Z',
      until: '2026-12-16T01:00:00.000Z',
      live: true,
    };

    const collected: import('../src/core/episodes/types.ts').EpisodeEvent[] = [];
    const totalGaps: Record<string, number> = {};
    let cur: Record<string, unknown> = {};
    for (let i = 0; i < 20; i++) {
      const sl = await readOpenClawGateway({ ...req, cursor: cur }, { transport, now: () => fixedNow, includeChatHistoryRefs: true });
      expect(sl.events.length).toBeLessThanOrEqual(2);
      collected.push(...sl.events);
      for (const [k, v] of Object.entries(sl.gaps)) totalGaps[k] = (totalGaps[k] ?? 0) + v;
      cur = sl.cursor;
      if (!sl.more) break;
    }

    expect(histCalls).toBe(4); // page 0 (0..2, 2..4, 4..5) + page 2 (0..1)
    expect(collected).toHaveLength(6);
    expect(new Set(collected.map((e) => e.event_id)).size).toBe(6);
    expect(totalGaps.unmapped_tool).toBe(1); // not double-counted across continuation slices
    expect(cur.watermarkMs).toBe(Date.parse('2026-12-16T01:00:00.000Z'));
  });

  test('#29 projection-recurrence.ts: commit-indexed corrections avoid O(G*K) cliff on 48k fixtures and whole-query ceiling bounds multi-group blowups', () => {
    const mkRow = (
      over: Partial<import('../src/core/episodes/types.ts').EpisodeObservation> & { event_id: string },
    ): import('../src/core/episodes/types.ts').EpisodeObservation => ({
      schema_version: 'engineering-event/v1',
      source_id: 'build',
      tenant: 'lab',
      project: 'demo',
      room: 'main',
      producer_stream: 's1',
      seq: 1,
      occurred_at: '2026-01-05T00:00:00Z',
      kind: 'test',
      status: 'failed',
      provenance: 'observed',
      run_id: 'r1',
      test_id: 't1',
      tool: 'bun-test',
      error_code: 'test_failed',
      cited_event_ids: [],
      unknown_fields: [],
      origin: 'portable',
      producer: 'prod-a',
      principal: 'alice-example',
      verifier: false,
      input_id: 'inp-1',
      first_available_at: '2026-01-05T00:00:05Z',
      redacted: false,
      ...over,
    });

    type Row = import('../src/core/episodes/types.ts').EpisodeObservation;
    // The gate compares two sizes of the same work with each other, never a clock: a
    // cost that grows with groups times rows shows up as superlinear growth between the
    // two sizes, while a busy or slow machine slows both alike. Each size is the best
    // of two runs so a single preempted sample cannot move the ratio.
    const measured = (input: Row[]) => {
      let out: ReturnType<typeof projectEpisodes> | undefined;
      let ms = Infinity;
      for (let run = 0; run < 2; run++) {
        const t0 = performance.now();
        out = projectEpisodes(input, { view: 'recurrence', source_id: 'build', project: 'demo' }, '2026-01-10T00:00:00Z');
        ms = Math.min(ms, performance.now() - t0);
      }
      return { out: out!, ms };
    };

    // (a) 48k fixture: 4,000 failure groups x 2 runs + 40,000 unrelated correction rows with commits
    // plus 1 matching intermediate correction between g0's commits. Compared with a 4x smaller
    // fixture: linear work costs ~4x, the old O(groups x rows) cliff ~16x.
    const largeFixture = (groups: number, corrections: number): Row[] => {
      const rows: Row[] = [];
      for (let g = 0; g < groups; g++) {
        rows.push(
          mkRow({
            event_id: `g${g}-f1`,
            run_id: `g${g}-r1`,
            test_id: `suite-${g}`,
            before_commit: `g${g}-c0`,
            after_commit: `g${g}-c1`,
            seq: g * 2 + 1,
          }),
          mkRow({
            event_id: `g${g}-f2`,
            run_id: `g${g}-r2`,
            test_id: `suite-${g}`,
            before_commit: `g${g}-c1`,
            after_commit: `g${g}-c2`,
            seq: g * 2 + 2,
          }),
        );
      }
      rows.push(
        mkRow({
          event_id: 'g0-mid-corr',
          kind: 'correction',
          status: 'ok',
          test_id: undefined,
          tool: undefined,
          error_code: undefined,
          run_id: 'g0-rc',
          before_commit: 'g0-c1',
          after_commit: 'g0-c2',
          seq: 9000,
        }),
      );
      for (let k = 0; k < corrections; k++) {
        rows.push(
          mkRow({
            event_id: `corr-${k}`,
            kind: 'correction',
            status: 'ok',
            test_id: undefined,
            tool: undefined,
            error_code: undefined,
            run_id: `corr-r-${k}`,
            after_commit: `corr-c-${k}`,
            seq: 10000 + k,
          }),
        );
      }
      return rows;
    };
    const small = measured(largeFixture(1000, 10000));
    const big = measured(largeFixture(4000, 40000));
    expect(big.ms).toBeLessThan(small.ms * 7);
    const res = big.out;
    expect(res.partial).toBe(false);
    expect(res.gaps.recurrence_budget_exceeded).toBeUndefined();
    const byId = new Map(res.items.map((i) => [i.event_id, i]));
    expect(byId.get('g0-f1')?.recurrence_group?.intermediate_event_ids).toContain('g0-mid-corr');
    expect(byId.get('g3999-f1')?.recurrence_group?.later_event_ids).toEqual(['g3999-f2']);

    // (b) Multi-group amplification: 100 groups x 256 items with minimal commit last (~6.5M comparisons)
    // must hit whole-query ceiling cleanly with partial=true and recurrence_budget_exceeded=1. Ten
    // times the rows (10 -> 100 groups) must cost far less than a G x K blowup: linear scales ~10x,
    // the unbounded cliff ~100x.
    const multiFixture = (groups: number): Row[] => {
      const rows: Row[] = [];
      for (let g = 0; g < groups; g++) {
        for (let i = 0; i < 256; i++) {
          const revIdx = 256 - i;
          rows.push(
            mkRow({
              event_id: `mg-${g}-${i}`,
              run_id: `mg-r-${g}-${i}`,
              test_id: `multi-${g}`,
              before_commit: `mc-${g}-${revIdx - 1}`,
              after_commit: `mc-${g}-${revIdx}`,
              seq: g * 300 + i,
            }),
          );
        }
      }
      return rows;
    };
    const multiSmall = measured(multiFixture(10));
    const multiBig = measured(multiFixture(100));
    expect(multiBig.ms).toBeLessThan(multiSmall.ms * 20);
    const multiRes = multiBig.out;
    expect(multiRes.partial).toBe(true);
    expect(multiRes.gaps.recurrence_budget_exceeded).toBe(1);
  });

  test('#30 projection-recurrence.ts: selectMinimalAnchor preserves exact first-minimal order and minimality at n=257 including non-transitive order', () => {
    const mkRow = (
      over: Partial<import('../src/core/episodes/types.ts').EpisodeObservation> & { event_id: string },
    ): import('../src/core/episodes/types.ts').EpisodeObservation => ({
      schema_version: 'engineering-event/v1',
      source_id: 'build',
      tenant: 'lab',
      project: 'demo',
      room: 'main',
      producer_stream: 's1',
      seq: 1,
      occurred_at: '2026-01-05T00:00:00Z',
      kind: 'test',
      status: 'failed',
      provenance: 'observed',
      run_id: 'r1',
      test_id: 'inc-257',
      tool: 'bun-test',
      error_code: 'test_failed',
      cited_event_ids: [],
      unknown_fields: [],
      origin: 'portable',
      producer: 'prod-a',
      principal: 'alice-example',
      verifier: false,
      input_id: 'inp-1',
      first_available_at: '2026-01-05T00:00:05Z',
      redacted: false,
      ...over,
    });

    // (a) First-minimal continuity across 256 -> 257 on incomparable minima [b, a, c, ...254 fillers]
    const inc257: import('../src/core/episodes/types.ts').EpisodeObservation[] = [
      mkRow({ event_id: 'id-inc-b', run_id: 'id-inc-rb', producer_stream: 'sb', occurred_at: '2026-01-05T00:00:01Z', before_commit: 'ic-1', after_commit: 'ic-2', seq: 1 }),
      mkRow({ event_id: 'id-inc-a', run_id: 'id-inc-ra', producer_stream: 'sa', occurred_at: '2026-01-05T00:00:02Z', seq: 1 }),
      mkRow({ event_id: 'id-inc-c', run_id: 'id-inc-rc', producer_stream: 'sc', occurred_at: '2026-01-05T00:00:03Z', before_commit: 'ic-0', after_commit: 'ic-1', seq: 1 }),
    ];
    for (let i = 0; i < 254; i++) {
      inc257.push(
        mkRow({
          event_id: `id-inc-f-${String(i).padStart(3, '0')}`,
          run_id: `id-inc-rf-${i}`,
          producer_stream: `sf-${i}`,
          occurred_at: '2026-01-05T00:01:00Z',
          seq: 1,
        }),
      );
    }
    const resA = projectEpisodes(inc257, { view: 'recurrence', source_id: 'build', project: 'demo' }, '2026-01-10T00:00:00Z');
    const byIdA = new Map(resA.items.map((i) => [i.event_id, i]));
    expect(byIdA.get('id-inc-a')?.recurrence_class).toBe('anchor');

    // (b) Non-transitive minimality at n=257: id-x < id-d (parent_event_id), id-d < id-c (commit), id-c < id-e (parent_event_id).
    const nt257: import('../src/core/episodes/types.ts').EpisodeObservation[] = [
      mkRow({ event_id: 'id-e', test_id: 'nt-257', run_id: 'nt-re', producer_stream: 'se', parent_event_id: 'id-c', occurred_at: '2026-01-05T00:00:01Z', seq: 1 }),
      mkRow({ event_id: 'id-d', test_id: 'nt-257', run_id: 'nt-rd', producer_stream: 'sd', parent_event_id: 'id-x', before_commit: 'nc-0', after_commit: 'nc-1', occurred_at: '2026-01-05T00:00:02Z', seq: 1 }),
      mkRow({ event_id: 'id-c', test_id: 'nt-257', run_id: 'nt-rc', producer_stream: 'sc', before_commit: 'nc-1', after_commit: 'nc-2', occurred_at: '2026-01-05T00:00:03Z', seq: 1 }),
      mkRow({ event_id: 'id-x', test_id: 'nt-257', run_id: 'nt-rx', producer_stream: 'sx', occurred_at: '2026-01-05T00:00:04Z', seq: 1 }),
    ];
    for (let i = 0; i < 253; i++) {
      nt257.push(
        mkRow({
          event_id: `id-nt-f-${String(i).padStart(3, '0')}`,
          test_id: 'nt-257',
          run_id: `nt-rf-${i}`,
          producer_stream: `snt-${i}`,
          occurred_at: '2026-01-05T00:01:00Z',
          seq: 1,
        }),
      );
    }
    const resB = projectEpisodes(nt257, { view: 'recurrence', source_id: 'build', project: 'demo' }, '2026-01-10T00:00:00Z');
    const byIdB = new Map(resB.items.map((i) => [i.event_id, i]));
    expect(byIdB.get('id-x')?.recurrence_class).toBe('anchor');
    expect(byIdB.get('id-x')?.recurrence_group?.prior_event_ids).toEqual([]);
    expect(byIdB.get('id-x')?.recurrence_group?.later_event_ids).toContain('id-d');
  });

  test('#31 openclaw-gateway.ts: backward-walking chat.history continuation survives live append without dropping events + hardens cursor/maxEvents/since', async () => {
    const fixedNow = Date.parse('2026-12-16T01:00:00.000Z');
    const messages: Record<string, unknown>[] = [];
    for (let i = 0; i < 8; i++) {
      messages.push({
        role: 'assistant',
        timestamp: new Date(fixedNow - (12 - i) * 60_000).toISOString(),
        __openclaw: { id: `m${i}` },
        content: [{ type: 'toolCall', id: `tc-m${i}-0`, name: 'bash' }],
      });
    }
    for (const idx of [8, 9]) {
      messages.push({
        role: 'assistant',
        timestamp: new Date(fixedNow - (12 - idx) * 60_000).toISOString(),
        __openclaw: { id: `m${idx}` },
        content: [
          { type: 'toolCall', id: `tc-m${idx}-0`, name: 'bash' },
          { type: 'toolCall', id: `tc-m${idx}-1`, name: 'bash' },
          { type: 'toolCall', id: `tc-m${idx}-2`, name: 'bash' },
        ],
      });
    }

    let histCalls = 0;
    let appended = false;
    const transport = {
      async call(method: string, params?: Record<string, unknown>) {
        if (method === 'audit.activity.list') return { events: [], hasMore: false };
        if (method === 'sessions.list') return { sessions: [], hasMore: false };
        if (method === 'chat.history') {
          histCalls++;
          // Simulate live append after slice 1 on offset=0
          if (histCalls === 2 && !appended) {
            appended = true;
            messages.push({
              role: 'assistant',
              timestamp: new Date(fixedNow + 2000).toISOString(),
              __openclaw: { id: 'm10' },
              content: [{ type: 'toolCall', id: 'tc-m10-0', name: 'bash' }],
            });
          }
          const offset = Number(params?.offset ?? 0);
          const limit = 2;
          const endIdx = Math.max(0, messages.length - offset);
          const startIdx = Math.max(0, endIdx - limit);
          const page = messages.slice(startIdx, endIdx);
          return {
            sessionId: 'sess-live-append',
            messages: page,
            hasMore: startIdx > 0,
            nextOffset: offset + limit,
          };
        }
        return {};
      },
    };

    const req: EpisodeRead = {
      scope: SCOPE,
      input: { id: 'oc-gw-live-append', origin: 'openclaw-gateway', producer: 'oc-gw', principal: 'p1', session_key: 'agent:main:root' },
      cursor: {},
      dictionary: [...defaultTerms, 'bash'],
      maxBytes: 1024 * 1024,
      maxEvents: 2,
      deadline: Date.now() + 30_000,
      since: '2026-12-16T00:00:00.000Z',
      until: '',
      live: true,
    };

    const uniqueIds = new Set<string>();
    let cur: Record<string, unknown> = {};
    for (let i = 0; i < 30; i++) {
      const sl = await readOpenClawGateway({ ...req, cursor: cur }, { transport, now: () => fixedNow, includeChatHistoryRefs: true });
      expect(sl.events.length).toBeLessThanOrEqual(2);
      for (const ev of sl.events) uniqueIds.add(ev.event_id);
      cur = sl.cursor;
      if (sl.more) {
        expect(cur.watermarkMs).toBeUndefined();
      } else {
        break;
      }
    }
    expect(uniqueIds.size).toBe(14);
    expect(cur.watermarkMs).toBe(fixedNow);

    // Non-live since-only read must also fail closed on undated messages, and fractional maxEvents=0.5 must not wedge.
    const undatedTransport = {
      async call(method: string) {
        if (method === 'audit.activity.list') return { events: [], hasMore: false };
        if (method === 'sessions.list') return { sessions: [], hasMore: false };
        if (method === 'chat.history') {
          return {
            sessionId: 'sess-since-only',
            messages: [
              { role: 'assistant', __openclaw: { id: 'undated-1' }, content: [{ type: 'toolCall', id: 'tc-u1', name: 'bash' }] },
              {
                role: 'assistant',
                timestamp: '2026-12-16T00:10:00.000Z',
                __openclaw: { id: 'dated-1' },
                content: [
                  { type: 'toolCall', id: 'tc-d1', name: 'bash' },
                  { type: 'toolCall', id: 'tc-d2', name: 'bash' },
                ],
              },
            ],
            hasMore: false,
          };
        }
        return {};
      },
    };
    const sinceOnlyCollected: string[] = [];
    let cur2: Record<string, unknown> = {};
    for (let i = 0; i < 15; i++) {
      const sl = await readOpenClawGateway(
        { ...req, cursor: cur2, live: false, since: '2026-12-16T00:00:00.000Z', until: '', maxEvents: 0.5 },
        { transport: undatedTransport, now: () => fixedNow, includeChatHistoryRefs: true },
      );
      for (const ev of sl.events) sinceOnlyCollected.push(ev.event_id);
      cur2 = sl.cursor;
      if (!sl.more) break;
    }
    expect(sinceOnlyCollected).toHaveLength(2);
    expect(cur2.watermarkMs).toBe(fixedNow);
  });

  test('#32 openclaw-gateway.ts: duplicate same-second event_ids preserve intervening events via occurrence ordinal and sliding-window continuations terminate boundedly with chat_history_truncated', async () => {
    const fixedNow = Date.parse('2026-12-16T01:00:00.000Z');
    // (a) Duplicate id-less run-failed-before-reply messages at identical timestamp second with distinct intervening tool calls.
    const dupTransport = {
      async call(method: string) {
        if (method === 'audit.activity.list') return { events: [], hasMore: false };
        if (method === 'sessions.list') return { sessions: [], hasMore: false };
        if (method === 'chat.history') {
          return {
            sessionId: 'sess-dup-occ',
            messages: [
              { role: 'custom', customType: 'run-failed-before-reply', timestamp: '2026-12-16T00:10:00.000Z' },
              { role: 'assistant', timestamp: '2026-12-16T00:10:00.000Z', __openclaw: { id: 'm-mid-1' }, content: [{ type: 'toolCall', id: 'tc-mid-1', name: 'bash' }] },
              { role: 'assistant', timestamp: '2026-12-16T00:10:00.000Z', __openclaw: { id: 'm-mid-2' }, content: [{ type: 'toolCall', id: 'tc-mid-2', name: 'read' }] },
              { role: 'custom', customType: 'run-failed-before-reply', timestamp: '2026-12-16T00:10:00.000Z' },
              { role: 'assistant', timestamp: '2026-12-16T00:10:00.000Z', __openclaw: { id: 'm-tail' }, content: [{ type: 'toolCall', id: 'tc-tail', name: 'write' }] },
            ],
            hasMore: false,
          };
        }
        return {};
      },
    };

    const baseReq: EpisodeRead = {
      scope: SCOPE,
      input: { id: 'oc-gw-dup-occ', origin: 'openclaw-gateway', producer: 'oc-gw', principal: 'p1', session_key: 'agent:main:root' },
      cursor: {},
      dictionary: [...defaultTerms, 'bash', 'read', 'write'],
      maxBytes: 1024 * 1024,
      maxEvents: 1,
      deadline: Date.now() + 30_000,
      since: '2026-12-16T00:00:00.000Z',
      until: '2026-12-16T01:00:00.000Z',
      live: true,
    };

    const emitted: import('../src/core/episodes/types.ts').EpisodeEvent[] = [];
    let cur: Record<string, unknown> = {};
    for (let i = 0; i < 20; i++) {
      const sl = await readOpenClawGateway({ ...baseReq, cursor: cur }, { transport: dupTransport, now: () => fixedNow, includeChatHistoryRefs: true });
      emitted.push(...sl.events);
      cur = sl.cursor;
      if (!sl.more) break;
    }
    expect(emitted).toHaveLength(5);
    expect(emitted.map((e) => e.tool ?? e.kind)).toEqual(['run', 'bash', 'read', 'run', 'write']);
    expect(cur.watermarkMs).toBe(fixedNow);

    // (b) Sliding-window clock-skewed/hostile gateway keeping historyLastEventId in-window (drifted=false)
    // must terminate boundedly at MAX_HISTORY_SLICES_PER_PAGE with chat_history_truncated instead of looping forever.
    let seqMsg = 3;
    const slidingMsgs: Record<string, unknown>[] = [
      { role: 'assistant', timestamp: new Date(fixedNow - 10_000).toISOString(), __openclaw: { id: 'sm-0' }, content: [{ type: 'toolCall', id: 'stc-0-0', name: 'bash' }] },
      { role: 'assistant', timestamp: new Date(fixedNow - 9_000).toISOString(), __openclaw: { id: 'sm-1' }, content: [{ type: 'toolCall', id: 'stc-1-0', name: 'bash' }, { type: 'toolCall', id: 'stc-1-1', name: 'bash' }] },
      { role: 'assistant', timestamp: new Date(fixedNow - 8_000).toISOString(), __openclaw: { id: 'sm-2' }, content: [{ type: 'toolCall', id: 'stc-2-0', name: 'bash' }, { type: 'toolCall', id: 'stc-2-1', name: 'bash' }] },
    ];
    let slidingHistCalls = 0;
    const slidingTransport = {
      async call(method: string) {
        if (method === 'audit.activity.list') return { events: [], hasMore: false };
        if (method === 'sessions.list') return { sessions: [], hasMore: false };
        if (method === 'chat.history') {
          slidingHistCalls++;
          if (slidingHistCalls > 1) {
            const k = seqMsg++;
            slidingMsgs.push({
              role: 'assistant',
              timestamp: new Date(fixedNow - 1_000).toISOString(),
              __openclaw: { id: `sm-${k}` },
              content: [
                { type: 'toolCall', id: `stc-${k}-0`, name: 'bash' },
                { type: 'toolCall', id: `stc-${k}-1`, name: 'bash' },
              ],
            });
          }
          return {
            sessionId: 'sess-sliding-cap',
            messages: slidingMsgs.slice(-3),
            hasMore: true,
            nextOffset: 3,
          };
        }
        return {};
      },
    };

    let cur2: Record<string, unknown> = {};
    let stopped = false;
    const totalGaps: Record<string, number> = {};
    for (let i = 0; i < 250; i++) {
      const sl = await readOpenClawGateway(
        { ...baseReq, cursor: cur2, maxEvents: 2 },
        { transport: slidingTransport, now: () => fixedNow, includeChatHistoryRefs: true },
      );
      for (const [k, v] of Object.entries(sl.gaps)) totalGaps[k] = (totalGaps[k] ?? 0) + v;
      cur2 = sl.cursor;
      if (!sl.more) {
        stopped = true;
        break;
      }
    }
    expect(stopped).toBe(true);
    expect(slidingHistCalls).toBeLessThanOrEqual(200);
    expect(totalGaps.chat_history_truncated).toBe(1);
    expect(cur2.watermarkMs).toBe(fixedNow);
  });
});
