import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { readOpenClawFile } from '../src/core/episodes/openclaw-file.ts';
import { readOpenClawGateway } from '../src/core/episodes/openclaw-gateway.ts';
import { portableSlice } from '../src/core/episodes/portable.ts';
import { enableEpisodes, queryEpisodes } from '../src/core/episodes/service.ts';
import { episodesDue, historicalSlice, syncDueEpisodes } from '../src/core/episodes/sync.ts';
import type { EpisodePolicy, EpisodeRead, EpisodeScope } from '../src/core/episodes/types.ts';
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
    expect(coldResumeOver.retry).toBe('failed');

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
    }, { transport: oversizedHistoryTransport, includeHistory: true });
    expect(histOver.gaps.chat_history_oversized).toBe(1);
    expect(histOver.bytes).toBe(0);
    expect(histOver.more).toBe(false);

    // 4b. Discovery with 5 child sessions respects maxEvents=2 and paginates with more=true
    const fiveChildrenTransport = {
      async call(method: string) {
        if (method === 'audit.activity.list') return { events: [] };
        if (method === 'sessions.list') {
          return {
            sessions: Array.from({ length: 5 }, (_, i) => ({
              key: `child-${i + 1}`,
              parentSessionKey: 'root-key',
              sessionId: `sid-${i + 1}`,
              createdAt: `2026-01-01T00:0${i}:00Z`,
            })),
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
});
