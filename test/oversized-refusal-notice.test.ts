/**
 * Regression suite for #11751 / #11757: a one-time safety notice claimed by a
 * call whose result is refused as `result_too_large` must still reach the client
 * on that refusal (stdio, HTTP, room fallback failure, and QM personal
 * structuredContent second cap), without double-recording in the notice ledger
 * or blowing past the connection's frame cap.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { EGRESS_CAP_MIN, encodedFrameBytes, fitRefusalNotices } from '../src/core/egress-budget.ts';
import { __resetBehaviorNoticeForTests } from '../src/core/behavior-change-notice.ts';
import { NoticeLedger, __resetProcessNoticeLedgerForTests } from '../src/core/notice-ledger.ts';
import { _resetDbPlaneMergeMemoForTests } from '../src/core/config-db-merge.ts';
import { queueFirstFallbackHop, __resetChatFallbackHopNoticeForTests } from '../src/core/ai/fallback-hop-queue.ts';
import { chatFallbackHopNotice } from '../src/core/ai/chat-fallback.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { readRoomDeclaration } from '../src/core/access/room.ts';
import { linkMember } from '../src/core/access/actor.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { QM_PERSONAL_OPS } from '../src/core/ops/qm-memory.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { withEnv } from './helpers/with-env.ts';

const DAY = 24 * 60 * 60 * 1000;
const ALICE_QM_ID = 'U0ALICE_OVERSIZED';
let engine: PGLiteEngine;
let qmAuth: AuthInfo;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const wideBody = Array.from({ length: 5000 }, (_, i) => `line ${i} text about acme-example widgets`).join('\n');
  const r1 = await importFromContent(
    engine,
    'logs/wide',
    serializeMarkdown({}, wideBody, '', { type: 'note', title: 'wide', tags: [] }),
    { sourceId: 'default', noEmbed: true, forceRechunk: true },
  );
  expect(r1.status).toBe('imported');

  // ~150 KiB page: fits comfortably under EGRESS_CAP_MIN (256 KiB) as plain JSON,
  // but exceeds 256 KiB cleanly once QM's personal structuredContent duplicates it.
  const qmBody = Array.from({ length: 2600 }, (_, i) => `item ${i} summary for acme-example quarterly review notes`).join('\n');
  const r2 = await importFromContent(
    engine,
    'notes/qm-half-cap',
    serializeMarkdown({}, qmBody, '', { type: 'note', title: 'qm-half-cap', tags: [] }),
    { sourceId: 'default', noEmbed: true, forceRechunk: true },
  );
  expect(r2.status).toBe('imported');

  await addMember(engine, 'alice-example', { name: 'Alice Example' });
  await linkMember(engine, 'alice-example', 'qm', ALICE_QM_ID);
  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const c = await provider.registerClientManual('qm-oversized-' + randomUUID().slice(0, 8), ['client_credentials'], 'read', [], 'default');
  await bindCredential(engine, { kind: 'client', id: c.clientId }, {
    attestActor: 'qm',
    attestOps: [...QM_PERSONAL_OPS],
  });
  const tok = (await provider.exchangeClientCredentials(c.clientId, c.clientSecret ?? '')).access_token;
  qmAuth = (await provider.verifyAccessToken(tok)) as unknown as AuthInfo;
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
}, 60_000);

beforeEach(async () => {
  __resetBehaviorNoticeForTests();
  __resetProcessNoticeLedgerForTests();
  __resetChatFallbackHopNoticeForTests();
  _resetDbPlaneMergeMemoForTests();
  await engine.unsetConfig('behavior_notice.http_shown');
  await engine.executeRaw(`UPDATE sources SET created_at = $1::timestamptz`, [new Date(Date.now() - 2 * DAY).toISOString()]);
});

const parseEnvelope = (res: { content: Array<{ text: string }> }) =>
  JSON.parse(res.content[0]!.text) as { code?: string; error?: string; notices?: Array<{ code: string; kind: string; why: string }> };

const hasNotice = (res: { content: Array<{ text: string }>; _meta?: Record<string, unknown> }, code: string): boolean => {
  const metaNotices = (res._meta as { gbrain_notices?: Array<{ code: string }> } | undefined)?.gbrain_notices;
  if (Array.isArray(metaNotices) && metaNotices.some(n => n.code === code)) return true;
  try {
    const env = parseEnvelope(res);
    if (Array.isArray(env.notices) && env.notices.some(n => n.code === code)) return true;
  } catch { /* non-JSON content[0] */ }
  return res.content.slice(1).some(c => c.text.includes(`[gbrain notice ${code} `));
};

describe('oversized result_too_large refusals preserve claimed one-time safety notices', () => {
  test('stdio: first call over frame cap delivers behavior_changes once and stays under cap', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-oversized-stdio-'));
    try {
      await withEnv({ GBRAIN_HOME: home, GBRAIN_CHAT_FALLBACK_CHAIN: undefined, GBRAIN_CHAT_FALLBACK_ON_REFUSAL: undefined }, async () => {
        const config = { engine: 'pglite', database_path: join(home, 'brain'), mcp: { max_result_bytes_stdio: EGRESS_CAP_MIN } } as any;
        const opts = { remote: true, transport: 'stdio' as const, sourceId: 'default', config };
        const refused = await dispatchToolCall(engine as never, 'get_chunks', { slug: 'logs/wide', limit: 500 }, opts);
        expect(refused.isError).toBe(true);
        const env = parseEnvelope(refused);
        expect(env.code ?? env.error).toBe('result_too_large');
        expect(env.notices?.some(n => n.code === 'behavior_changes' && n.kind === 'safety')).toBe(true);
        expect(encodedFrameBytes(refused)).toBeLessThanOrEqual(EGRESS_CAP_MIN);

        const next = await dispatchToolCall(engine as never, 'list_pages', {}, opts);
        expect(next.isError).toBeFalsy();
        expect(hasNotice(next, 'behavior_changes')).toBe(false);
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('http: first call over frame cap delivers behavior_changes once even across server restart', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-oversized-http-'));
    try {
      await withEnv({ GBRAIN_HOME: home, GBRAIN_CHAT_FALLBACK_CHAIN: undefined, GBRAIN_CHAT_FALLBACK_ON_REFUSAL: undefined }, async () => {
        const config = { engine: 'pglite', database_path: join(home, 'brain'), mcp: { max_result_bytes_http: EGRESS_CAP_MIN } } as any;
        const opts = {
          remote: true,
          transport: 'http' as const,
          sourceId: 'default',
          config,
          noticeLedger: new NoticeLedger(),
          auth: { token: 't', clientId: 'oversized-http-client', clientName: 'oversized-http-client', scopes: ['read'], expiresAt: Date.now() / 1000 + 3600 } as any,
        };
        const refused = await dispatchToolCall(engine as never, 'get_chunks', { slug: 'logs/wide', limit: 500 }, opts);
        expect(refused.isError).toBe(true);
        const env = parseEnvelope(refused);
        expect(env.code ?? env.error).toBe('result_too_large');
        expect(env.notices?.some(n => n.code === 'behavior_changes' && n.kind === 'safety')).toBe(true);
        expect(encodedFrameBytes(refused)).toBeLessThanOrEqual(EGRESS_CAP_MIN);

        // Simulate process restart: DB persisted the shown record, so the next call must not repeat it.
        __resetBehaviorNoticeForTests();
        __resetProcessNoticeLedgerForTests();
        const next = await dispatchToolCall(engine as never, 'list_pages', {}, { ...opts, noticeLedger: new NoticeLedger() });
        expect(next.isError).toBeFalsy();
        expect(hasNotice(next, 'behavior_changes')).toBe(false);
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('stdio: queued chat_fallback_hop safety notice survives result_too_large and drains once', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-oversized-hop-'));
    try {
      await withEnv({ GBRAIN_HOME: home, GBRAIN_CHAT_FALLBACK_CHAIN: undefined, GBRAIN_CHAT_FALLBACK_ON_REFUSAL: undefined }, async () => {
        expect(queueFirstFallbackHop(() => chatFallbackHopNotice('claude-cli:claude-sonnet-4-6', 'openai:gpt-5.6-luna', 'upstream 503', false))).toBe(true);
        const config = { engine: 'pglite', database_path: join(home, 'brain'), mcp: { max_result_bytes_stdio: EGRESS_CAP_MIN } } as any;
        const opts = { remote: true, transport: 'stdio' as const, sourceId: 'default', config };
        const refused = await dispatchToolCall(engine as never, 'get_chunks', { slug: 'logs/wide', limit: 500 }, opts);
        expect(refused.isError).toBe(true);
        const env = parseEnvelope(refused);
        expect(env.code ?? env.error).toBe('result_too_large');
        expect(env.notices?.some(n => n.code === 'chat_fallback_hop' && n.kind === 'safety')).toBe(true);

        const next = await dispatchToolCall(engine as never, 'list_pages', {}, opts);
        expect(next.isError).toBeFalsy();
        expect(hasNotice(next, 'chat_fallback_hop')).toBe(false);
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('room declared: failed roomCapFallback keeps claimed safety notices, drops room_* notices, and never double-records ledger', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-oversized-room-'));
    try {
      await withEnv({ GBRAIN_HOME: home, GBRAIN_CHAT_FALLBACK_CHAIN: undefined, GBRAIN_CHAT_FALLBACK_ON_REFUSAL: undefined }, async () => {
        const ledger = new NoticeLedger();
        let admitCalls = 0;
        const origAdmit = ledger.admit.bind(ledger);
        ledger.admit = ((...args: Parameters<NoticeLedger['admit']>) => {
          admitCalls++;
          return origAdmit(...args);
        }) as NoticeLedger['admit'];

        const config = { engine: 'pglite', database_path: join(home, 'brain'), mcp: { max_result_bytes_stdio: EGRESS_CAP_MIN } } as any;
        const opts = {
          remote: true,
          transport: 'stdio' as const,
          sourceId: 'default',
          config,
          noticeLedger: ledger,
          roomDeclaration: readRoomDeclaration(undefined, { room: 'alice-example' }).declaration!,
        };
        const refused = await dispatchToolCall(engine as never, 'get_chunks', { slug: 'logs/wide', limit: 500 }, opts);
        expect(refused.isError).toBe(true);
        const env = parseEnvelope(refused);
        expect(env.code ?? env.error).toBe('result_too_large');
        expect(env.notices?.some(n => n.code === 'behavior_changes' && n.kind === 'safety')).toBe(true);
        expect(env.notices?.some(n => n.code.startsWith('room_'))).toBe(false);
        expect(admitCalls).toBe(1);
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('qm personal read refused after structuredContent cap recheck still delivers claimed HTTP behavior_changes once', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-oversized-qm-'));
    try {
      await withEnv({ GBRAIN_HOME: home, GBRAIN_CHAT_FALLBACK_CHAIN: undefined, GBRAIN_CHAT_FALLBACK_ON_REFUSAL: undefined }, async () => {
        const config = { engine: 'pglite', database_path: join(home, 'brain'), mcp: { max_result_bytes_http: EGRESS_CAP_MIN } } as any;
        const opts = {
          remote: true,
          transport: 'http' as const,
          sourceId: 'default',
          config,
          noticeLedger: new NoticeLedger(),
          actor: { header: ALICE_QM_ID },
          auth: qmAuth,
        };
        // Prove plain unattested read fits under EGRESS_CAP_MIN (so attested refusal exercises the structuredContent second cap at dispatch.ts:1117).
        const plain = await dispatchToolCall(engine as never, 'get_page', { slug: 'notes/qm-half-cap', body: 'full' }, {
          remote: true,
          transport: 'http' as const,
          sourceId: 'default',
          config,
          noticeLedger: new NoticeLedger(),
        });
        expect(plain.isError).toBeFalsy();
        expect(encodedFrameBytes(plain)).toBeLessThanOrEqual(EGRESS_CAP_MIN);

        const refused = await dispatchToolCall(engine as never, 'get_page', { slug: 'notes/qm-half-cap', body: 'full' }, opts);
        expect(refused.isError).toBe(true);
        const env = parseEnvelope(refused);
        expect(env.code ?? env.error).toBe('result_too_large');
        expect((refused as any).structuredContent?.error).toMatchObject({ code: 'result_too_large' });
        expect(env.notices?.some(n => n.code === 'behavior_changes' && n.kind === 'safety')).toBe(true);
        expect(encodedFrameBytes(refused)).toBeLessThanOrEqual(EGRESS_CAP_MIN);

        __resetBehaviorNoticeForTests();
        const next = await dispatchToolCall(engine as never, 'get_page', { slug: 'notes/qm-half-cap', body: 'outline' }, { ...opts, noticeLedger: new NoticeLedger() });
        expect(next.isError).toBeFalsy();
        expect(hasNotice(next, 'behavior_changes')).toBe(false);
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('fitRefusalNotices drops room_* notices, keeps safety notices when non-safety notices would exceed cap, and falls back to bare refusal under tiny cap', () => {
    const safety = { code: 'behavior_changes', kind: 'safety', why: 's'.repeat(100) };
    const info = { code: 'extra_info', kind: 'info', why: 'i'.repeat(4_000) };
    const room = { code: 'room_above_level', kind: 'safety', why: 'r'.repeat(50) };
    const build = (carried: Array<{ code: string; kind: string; why: string }>) => ({
      content: [{ type: 'text', text: JSON.stringify({ code: 'result_too_large', notices: carried }) }],
      isError: true,
    });

    // Under generous cap: keeps safety + info, drops room_*
    const roomy = fitRefusalNotices([room, safety, info], 20_000, build);
    expect(JSON.parse(roomy.content[0]!.text).notices.map((n: any) => n.code)).toEqual(['behavior_changes', 'extra_info']);

    // Tight cap that fits safety alone but not safety + info: keeps safety, drops info + room_*
    const safetyCap = encodedFrameBytes(build([safety])) + 50;
    const tight = fitRefusalNotices([room, safety, info], safetyCap, build);
    expect(JSON.parse(tight.content[0]!.text).notices.map((n: any) => n.code)).toEqual(['behavior_changes']);
    expect(encodedFrameBytes(tight)).toBeLessThanOrEqual(safetyCap);

    // Impossible cap smaller than safety notice itself: falls back to bare refusal
    const bare = fitRefusalNotices([room, safety, info], 1_000, build);
    expect(JSON.parse(bare.content[0]!.text).notices).toEqual([]);
  });
});
