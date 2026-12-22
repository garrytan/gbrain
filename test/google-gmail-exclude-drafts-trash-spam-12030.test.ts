/**
 * #12030 (superseding #11905): Gmail threads.get returns unsent DRAFT messages
 * (including discarded DRAFT+TRASH drafts) as well as TRASH and SPAM messages
 * inside thread payloads. Both GmailClient.getThread and GbrainioGmailReader.getThread
 * (plus defense-in-depth in renderThreadPage, detectThreadLoop, loopExtractionEligibility,
 * and classifyThreadTier) must exclude them so unsent drafts and trashed/spam mail never
 * render as sent replies, pollute metadata, or corrupt open loops.
 *
 * Value: protects=unsent Gmail DRAFT, TRASH, and SPAM messages never render in thread pages or flip open loops across both REST and gbrainio readers; fails_when=either reader or defense-in-depth layer stops excluding DRAFT/TRASH/SPAM or metadataOnly stops preserving historical ids; why_new=no existing test exercises DRAFT/TRASH/SPAM filtering in getThread, renderThreadPage, detectThreadLoop, or sync re-import; seam=fetchImpl and gbrainioRunner.run; no_claim=live Google OAuth or real gbrainio CLI binary
 *
 * Synthetic mailbox only: example.invalid / example.com addresses, no network.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GmailClient } from '../src/core/google/google-clients.ts';
import { GbrainioGmailReader, gbrainioRunner, type GbrainioRun, type GbrainioRunResult } from '../src/core/google/gbrainio-gmail.ts';
import { renderThreadPage } from '../src/core/google/google-render.ts';
import { detectThreadLoop, applyThreadLoopVerdict, invalidateSuppressionCache, openDueGraceHold } from '../src/core/google/loop-detect.ts';
import { loopExtractionEligibility } from '../src/core/google/loops-extract.ts';
import { classifyThreadTier } from '../src/core/google/ingest-tiers.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import type { GmailMessageMeta, GmailThreadData } from '../src/core/google/types.ts';
import { CredentialError } from '../src/core/creds/errors.ts';
import { MUTE_RECHECK, UNMUTED, closeOpenLoop, dropExcludedThreadLoops, upsertOpenLoop } from '../src/core/loops/loops-store.ts';
import { runLoopsCatchup, settleDueGraceHolds } from '../src/core/google/loop-catchup.ts';
import { __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { runLoopsExtract } from '../src/core/google/loops-extract.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withEnv } from './helpers/with-env.ts';
import { createConnectorFixture, googleConfig, json, options, withGoogleAccount } from './helpers/connector-fixture.ts';

const OWNER = 'owner@example.invalid';
const ALICE = 'alice-example@example.invalid';
const BOB = 'bob-example@example.invalid';
const DRAFT_ONLY_RECIPIENT = 'secret-draft-recipient@example.invalid';
const NOW_MS = Math.floor(Date.now() / 1000) * 1000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const b64url = (s: string) => Buffer.from(s, 'utf-8').toString('base64url');

const realRun = gbrainioRunner.run;
afterEach(() => { gbrainioRunner.run = realRun; });

const fakeTokens = {
  getAccessToken: async () => 'synthetic-token',
  forceRefresh: async () => 'synthetic-token',
};

function rawMsg(opts: {
  id: string;
  threadId: string;
  from: string;
  to?: string;
  cc?: string;
  subject?: string;
  body: string;
  ms: number;
  labelIds: string[];
}) {
  return {
    id: opts.id,
    threadId: opts.threadId,
    labelIds: opts.labelIds,
    internalDate: String(opts.ms),
    payload: {
      mimeType: 'text/plain',
      headers: [
        { name: 'From', value: opts.from },
        ...(opts.to ? [{ name: 'To', value: opts.to }] : []),
        ...(opts.cc ? [{ name: 'Cc', value: opts.cc }] : []),
        { name: 'Subject', value: opts.subject ?? 'Project update' },
      ],
      body: { data: b64url(opts.body) },
    },
  };
}

function metaMsg(overrides: Partial<GmailMessageMeta> & { id: string; fromAddress: string; bodyText: string; labelIds: string[] }): GmailMessageMeta {
  const ms = overrides.internalDateMs ?? (NOW_MS - 48 * HOUR);
  return {
    threadId: '17ff000000000001',
    from: overrides.from ?? overrides.fromAddress,
    to: overrides.to ?? [OWNER],
    cc: overrides.cc ?? [],
    subject: overrides.subject ?? 'Quarterly contract',
    dateIso: new Date(ms).toISOString(),
    internalDateMs: ms,
    listUnsubscribe: false,
    ...overrides,
  };
}

describe('GmailClient.getThread filtering (#12030)', () => {
  test('excludes unsent DRAFT, DRAFT+TRASH, TRASH, and SPAM messages while preserving SENT and inbound', async () => {
    const tid = '17ff100000000001';
    const rawThread = {
      id: tid,
      messages: [
        rawMsg({ id: '18ff100000000001', threadId: tid, from: `Alice Example <${ALICE}>`, to: OWNER, body: 'Can you confirm the Friday deadline?', ms: NOW_MS - 50 * HOUR, labelIds: ['INBOX'] }),
        rawMsg({ id: '18ff100000000002', threadId: tid, from: OWNER, to: ALICE, cc: DRAFT_ONLY_RECIPIENT, body: 'Yes, I confirm Friday works! Can you send the deck?', ms: NOW_MS - 40 * HOUR, labelIds: ['DRAFT'] }),
        rawMsg({ id: '18ff100000000003', threadId: tid, from: OWNER, to: ALICE, body: 'Discarded draft in trash confirming everything.', ms: NOW_MS - 30 * HOUR, labelIds: ['DRAFT', 'TRASH'] }),
        rawMsg({ id: '18ff100000000004', threadId: tid, from: OWNER, to: ALICE, body: 'Deleted sent message.', ms: NOW_MS - 20 * HOUR, labelIds: ['SENT', 'TRASH'] }),
        rawMsg({ id: '18ff100000000005', threadId: tid, from: `Spammer <spam@example.invalid>`, to: OWNER, body: 'Spam injection inside thread.', ms: NOW_MS - 10 * HOUR, labelIds: ['SPAM'] }),
      ],
    };
    const gmail = new GmailClient(fakeTokens, async () => json(rawThread));
    const thread = await gmail.getThread(tid, OWNER);
    expect(thread.messages.map((m) => m.id)).toEqual(['18ff100000000001']);
    expect(thread.messages[0]!.bodyText).toContain('Can you confirm');

    // metadataOnly preserves all message ids for historical attachment repair.
    const metaThread = await gmail.getThread(tid, OWNER, { metadataOnly: true });
    expect(metaThread.messages.map((m) => m.id)).toEqual([
      '18ff100000000001',
      '18ff100000000002',
      '18ff100000000003',
      '18ff100000000004',
      '18ff100000000005',
    ]);
  });

  test('returns empty messages for draft-only, trash-only, and spam-only threads', async () => {
    for (const [tid, labels] of [
      ['17ff100000000002', ['DRAFT']],
      ['17ff100000000003', ['DRAFT', 'TRASH']],
      ['17ff100000000004', ['TRASH']],
      ['17ff100000000005', ['SPAM']],
    ] as const) {
      const rawThread = {
        id: tid,
        messages: [
          rawMsg({ id: '18ff100000000099', threadId: tid, from: OWNER, to: ALICE, body: 'Never sent.', ms: NOW_MS - 2 * HOUR, labelIds: [...labels] }),
        ],
      };
      const gmail = new GmailClient(fakeTokens, async () => json(rawThread));
      const thread = await gmail.getThread(tid, OWNER);
      expect(thread.messages).toEqual([]);
    }
  });

  test('preserves normal inbound + SENT replies (and defensive SENT+DRAFT without TRASH/SPAM)', async () => {
    const tid = '17ff100000000006';
    const rawThread = {
      id: tid,
      messages: [
        rawMsg({ id: '18ff100000000011', threadId: tid, from: ALICE, to: OWNER, body: 'Hello?', ms: NOW_MS - 4 * HOUR, labelIds: ['INBOX'] }),
        rawMsg({ id: '18ff100000000012', threadId: tid, from: OWNER, to: ALICE, body: 'Real sent reply.', ms: NOW_MS - 3 * HOUR, labelIds: ['SENT'] }),
        rawMsg({ id: '18ff100000000013', threadId: tid, from: OWNER, to: ALICE, body: 'Sent copy carrying stale draft tag.', ms: NOW_MS - 2 * HOUR, labelIds: ['SENT', 'DRAFT'] }),
      ],
    };
    const gmail = new GmailClient(fakeTokens, async () => json(rawThread));
    const thread = await gmail.getThread(tid, OWNER);
    expect(thread.messages.map((m) => m.id)).toEqual(['18ff100000000011', '18ff100000000012', '18ff100000000013']);
  });
});

describe('GbrainioGmailReader.getThread filtering (#12030)', () => {
  test('excludes draft, trash, and spam messages by state or labels while preserving received and sent', async () => {
    const tid = '17ff200000000001';
    gbrainioRunner.run = async (): Promise<GbrainioRunResult> => ({
      exitCode: 0,
      stderr: '',
      stdout: JSON.stringify({
        account: OWNER,
        thread_id: tid,
        messages: [
          { account: OWNER, id: '18ff200000000001', thread_id: tid, received_at: new Date(NOW_MS - 50 * HOUR).toISOString(), from: ALICE, to: OWNER, subject: 'Contract', state: 'received', body: 'Ready to sign?', attachments: [] },
          { account: OWNER, id: '18ff200000000002', thread_id: tid, received_at: new Date(NOW_MS - 40 * HOUR).toISOString(), from: OWNER, to: ALICE, subject: 'Re: Contract', state: 'draft', body: 'Unsent draft confirmation.', attachments: [] },
          { account: OWNER, id: '18ff200000000003', thread_id: tid, received_at: new Date(NOW_MS - 30 * HOUR).toISOString(), from: OWNER, to: ALICE, subject: 'Re: Contract', state: 'trash', body: 'Trashed message.', attachments: [] },
          { account: OWNER, id: '18ff200000000004', thread_id: tid, received_at: new Date(NOW_MS - 20 * HOUR).toISOString(), from: BOB, to: OWNER, subject: 'Re: Contract', state: 'spam', body: 'Spam message.', attachments: [] },
          { account: OWNER, id: '18ff200000000005', thread_id: tid, received_at: new Date(NOW_MS - 15 * HOUR).toISOString(), from: OWNER, to: ALICE, subject: 'Re: Contract', state: 'received', labelIds: ['DRAFT', 'TRASH'], body: 'Trashed draft via labelIds.', attachments: [] },
          { account: OWNER, id: '18ff200000000006', thread_id: tid, received_at: new Date(NOW_MS - 10 * HOUR).toISOString(), from: OWNER, to: ALICE, subject: 'Re: Contract', state: 'sent', body: 'Actually sent reply.', attachments: [] },
        ],
      }),
    });
    const reader = new GbrainioGmailReader('gbrainio', OWNER);
    const thread = await reader.getThread(tid, OWNER);
    expect(thread.messages.map((m) => m.id)).toEqual(['18ff200000000001', '18ff200000000006']);
  });

  test('returns empty messages for draft-only gbrainio thread and still enforces account/id validation on excluded rows', async () => {
    const tid = '17ff200000000002';
    gbrainioRunner.run = async (): Promise<GbrainioRunResult> => ({
      exitCode: 0,
      stderr: '',
      stdout: JSON.stringify({
        account: OWNER,
        thread_id: tid,
        messages: [
          { account: OWNER, id: '18ff200000000011', thread_id: tid, received_at: new Date(NOW_MS - HOUR).toISOString(), from: OWNER, to: ALICE, subject: 'Unsent note', state: 'draft', body: 'Private draft.', attachments: [] },
        ],
      }),
    });
    const reader = new GbrainioGmailReader('gbrainio', OWNER);
    expect((await reader.getThread(tid, OWNER)).messages).toEqual([]);

    // Account mismatch on a draft row must still fail closed.
    gbrainioRunner.run = async (): Promise<GbrainioRunResult> => ({
      exitCode: 0,
      stderr: '',
      stdout: JSON.stringify({
        account: OWNER,
        thread_id: tid,
        messages: [
          { account: 'wrong@example.invalid', id: '18ff200000000012', thread_id: tid, received_at: new Date(NOW_MS - HOUR).toISOString(), from: OWNER, to: ALICE, subject: 'Wrong acct', state: 'draft', body: 'x', attachments: [] },
        ],
      }),
    });
    await expect(reader.getThread(tid, OWNER)).rejects.toThrow(CredentialError);
  });
});

describe('Defense-in-depth: renderThreadPage, detectThreadLoop, loopExtractionEligibility, classifyThreadTier (#12030)', () => {
  const inboundMs = NOW_MS - 48 * HOUR;
  const draftMs = NOW_MS - 2 * HOUR;
  const mixedThread: GmailThreadData = {
    threadId: '17ff300000000001',
    account: OWNER,
    messages: [
      metaMsg({ id: '18ff300000000001', threadId: '17ff300000000001', from: `Alice Example <${ALICE}>`, fromAddress: ALICE, to: [OWNER], bodyText: 'Could you confirm the launch date?', internalDateMs: inboundMs, labelIds: ['INBOX'] }),
      metaMsg({ id: '18ff300000000002', threadId: '17ff300000000001', from: OWNER, fromAddress: OWNER, to: [ALICE], cc: [DRAFT_ONLY_RECIPIENT], bodyText: 'Confirmed for Monday! Does that work for you?', internalDateMs: draftMs, labelIds: ['DRAFT'] }),
      metaMsg({ id: '18ff300000000003', threadId: '17ff300000000001', from: OWNER, fromAddress: OWNER, to: [ALICE], bodyText: 'Old trashed draft.', internalDateMs: draftMs + 1000, labelIds: ['DRAFT', 'TRASH'] }),
    ],
  };

  test('renderThreadPage drops unsent DRAFT/TRASH/SPAM bodies, dates, recipients, and labels; returns null for draft-only', () => {
    const rendered = renderThreadPage(mixedThread);
    expect(rendered).not.toBeNull();
    const md = rendered!.markdown;
    expect(md).toContain('Could you confirm the launch date?');
    expect(md).not.toContain('Confirmed for Monday');
    expect(md).not.toContain('Old trashed draft');
    expect(md).not.toContain(DRAFT_ONLY_RECIPIENT);
    expect(md).not.toContain('DRAFT');
    expect(md).not.toContain('TRASH');
    expect(md).toContain(`date: "${new Date(inboundMs).toISOString()}"`);
    expect(md).toContain('message_count: 1');
    expect(md).not.toContain('18ff300000000002');

    const draftOnly: GmailThreadData = {
      threadId: '17ff300000000002',
      account: OWNER,
      messages: [mixedThread.messages[1]!, mixedThread.messages[2]!],
    };
    expect(renderThreadPage(draftOnly)).toBeNull();
  });

  test('detectThreadLoop keeps reply-owed loop OPEN and opens no fake unanswered_outbound loop when owner only saved a DRAFT', () => {
    const myAddresses = new Set([OWNER]);
    const verdict = detectThreadLoop(mixedThread, myAddresses, new Date(NOW_MS));
    expect(verdict.open.map((s) => s.loopType)).toEqual(['unanswered_inbound']);
    expect(verdict.open[0]!.counterpartyEmail).toBe(ALICE);
    expect(verdict.open[0]!.lastActivityMs).toBe(inboundMs);
    expect(verdict.close).not.toContain('unanswered_inbound');
    expect(verdict.open.some((s) => s.loopType === 'unanswered_outbound')).toBe(false);

    // Once a real SENT reply lands, unanswered_inbound closes cleanly.
    const withSent: GmailThreadData = {
      ...mixedThread,
      messages: [
        ...mixedThread.messages,
        metaMsg({ id: '18ff300000000004', threadId: '17ff300000000001', from: OWNER, fromAddress: OWNER, to: [ALICE], bodyText: 'Sent reply: Monday works.', internalDateMs: NOW_MS - HOUR, labelIds: ['SENT'] }),
      ],
    };
    const sentVerdict = detectThreadLoop(withSent, myAddresses, new Date(NOW_MS));
    expect(sentVerdict.close).toContain('unanswered_inbound');
    expect(sentVerdict.open).toEqual([]);
  });

  test('loopExtractionEligibility and classifyThreadTier ignore unsent drafts on bulk threads', async () => {
    const bulkWithDraft: GmailThreadData = {
      threadId: '17ff300000000003',
      account: OWNER,
      messages: [
        metaMsg({ id: '18ff300000000010', threadId: '17ff300000000003', fromAddress: 'promo@acme-example.invalid', to: [OWNER], bodyText: 'Sale today', labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'] }),
        metaMsg({ id: '18ff300000000011', threadId: '17ff300000000003', fromAddress: OWNER, to: ['promo@acme-example.invalid'], bodyText: 'Unsent draft', labelIds: ['DRAFT'] }),
      ],
    };
    expect(loopExtractionEligibility(bulkWithDraft, new Set([OWNER]))).toEqual({ eligible: false, reason: 'bulk_category' });
    const draftOnly: GmailThreadData = { threadId: '17ff300000000004', account: OWNER, messages: [bulkWithDraft.messages[1]!] };
    expect(loopExtractionEligibility(draftOnly, new Set([OWNER]))).toEqual({ eligible: false, reason: 'no_substantive_messages' });

    const mixedTrash: GmailThreadData = {
      threadId: '17ff300000000005',
      account: OWNER,
      messages: [
        metaMsg({ id: '18ff300000000020', threadId: '17ff300000000005', fromAddress: ALICE, to: [OWNER], bodyText: 'Please confirm.', labelIds: ['INBOX'] }),
        metaMsg({ id: '18ff300000000021', threadId: '17ff300000000005', fromAddress: OWNER, to: [ALICE], bodyText: 'Trashed reply', labelIds: ['SENT', 'TRASH'] }),
        metaMsg({ id: '18ff300000000022', threadId: '17ff300000000005', fromAddress: BOB, to: [OWNER], bodyText: 'Spam injection', labelIds: ['SPAM'] }),
      ],
    };
    expect(loopExtractionEligibility(mixedTrash, new Set([OWNER]))).toEqual({ eligible: true, reason: 'human_correspondence' });

    const allDraftTrash: GmailThreadData = {
      threadId: '17ff300000000006',
      account: OWNER,
      messages: [
        metaMsg({ id: '18ff300000000023', threadId: '17ff300000000006', fromAddress: OWNER, to: [ALICE], bodyText: 'Discarded draft', labelIds: ['DRAFT', 'TRASH'] }),
      ],
    };
    expect(loopExtractionEligibility(allDraftTrash, new Set([OWNER]))).toEqual({ eligible: false, reason: 'no_substantive_messages' });

    const fakeEngine = { executeRaw: async () => [] } as never;
    expect(await classifyThreadTier(fakeEngine, bulkWithDraft, new Set([OWNER]), null)).toBe('none');
    expect(await classifyThreadTier(fakeEngine, draftOnly, new Set([OWNER]), null)).toBe('none');
  });
});

describe('End-to-end Gmail sync (REST & gbrainio) and re-sync cleanup (#12030)', () => {
  const { engines, env, source, setup, teardown } = createConnectorFixture();
  beforeAll(setup, 120_000);
  afterAll(teardown);

  test('REST Gmail sync skips draft-only/trash-only threads, excludes drafts from pages & loops, and cleans stale drafts on re-sync', async () => withEnv(env, async () => {
    for (const engine of engines) {
      const config = { ...googleConfig, g_account: OWNER, g_services: 'gmail', g_history_days: 30 };
      const f = await source(engine, config);
      const cfg = parseGoogleSourceConfig(config, f.dir);

      const T_MIXED = '17ff400000000001';
      const T_DRAFT_ONLY = '17ff400000000002';
      const T_TRASH_ONLY = '17ff400000000003';
      const T_SENT = '17ff400000000004';

      const inboundMs = NOW_MS - 48 * HOUR;
      const draftMs = NOW_MS - 2 * HOUR;
      let includeSentReplyOnMixed = false;
      let trashLegacyMsgOnMixed = false;
      let includeLegacyMsgOnMixed = false;
      let historyId = '5000';
      let deltaThreads: string[] = [];

      const threads = (): Record<string, { id: string; messages: ReturnType<typeof rawMsg>[] }> => ({
        [T_MIXED]: {
          id: T_MIXED,
          messages: [
            rawMsg({ id: '18ff400000000001', threadId: T_MIXED, from: `Alice Example <${ALICE}>`, to: OWNER, subject: 'Board approval', body: 'Can you confirm the board packet?', ms: inboundMs, labelIds: ['INBOX'] }),
            rawMsg({ id: '18ff400000000002', threadId: T_MIXED, from: OWNER, to: ALICE, cc: DRAFT_ONLY_RECIPIENT, subject: 'Re: Board approval', body: 'Yes, confirmed! Can you file it today?', ms: draftMs, labelIds: ['DRAFT'] }),
            rawMsg({ id: '18ff400000000003', threadId: T_MIXED, from: OWNER, to: ALICE, subject: 'Re: Board approval', body: 'Trashed draft confirming board packet.', ms: draftMs + 1000, labelIds: ['DRAFT', 'TRASH'] }),
            ...(includeLegacyMsgOnMixed ? [
              rawMsg({ id: '18ff400000000008', threadId: T_MIXED, from: OWNER, to: ALICE, subject: 'Re: Board approval', body: 'Transient reply later trashed.', ms: draftMs + 2000, labelIds: trashLegacyMsgOnMixed ? ['SENT', 'TRASH'] : ['SENT'] }),
            ] : []),
            ...(includeSentReplyOnMixed ? [
              rawMsg({ id: '18ff400000000009', threadId: T_MIXED, from: OWNER, to: ALICE, subject: 'Re: Board approval', body: 'Actually sent approval.', ms: NOW_MS - HOUR, labelIds: ['SENT'] }),
            ] : []),
          ],
        },
        [T_DRAFT_ONLY]: {
          id: T_DRAFT_ONLY,
          messages: [
            rawMsg({ id: '18ff400000000004', threadId: T_DRAFT_ONLY, from: OWNER, to: BOB, subject: 'Private unsent note', body: 'Should never materialize.', ms: NOW_MS - 3 * HOUR, labelIds: ['DRAFT'] }),
          ],
        },
        [T_TRASH_ONLY]: {
          id: T_TRASH_ONLY,
          messages: [
            rawMsg({ id: '18ff400000000005', threadId: T_TRASH_ONLY, from: BOB, to: OWNER, subject: 'Trashed mail', body: 'Already trashed.', ms: NOW_MS - 3 * HOUR, labelIds: ['TRASH'] }),
          ],
        },
        [T_SENT]: {
          id: T_SENT,
          messages: [
            rawMsg({ id: '18ff400000000006', threadId: T_SENT, from: `Bob Example <${BOB}>`, to: OWNER, subject: 'Lunch Friday', body: 'Are we still on for lunch?', ms: NOW_MS - 40 * HOUR, labelIds: ['INBOX'] }),
            rawMsg({ id: '18ff400000000007', threadId: T_SENT, from: OWNER, to: BOB, subject: 'Re: Lunch Friday', body: 'Yes, see you at noon.', ms: NOW_MS - 30 * HOUR, labelIds: ['SENT'] }),
          ],
        },
      });

      const fetcher = async (url: string) => {
        const u = new URL(url);
        if (u.pathname.endsWith('/settings/sendAs')) return json({ sendAs: [] });
        if (u.pathname.endsWith('/users/me/profile')) return json({ emailAddress: OWNER, historyId });
        if (u.pathname.endsWith('/users/me/messages')) {
          const all = Object.values(threads()).flatMap((t) => t.messages.map((m) => ({ id: m.id, threadId: t.id })));
          return json({ messages: all });
        }
        if (u.pathname.endsWith('/users/me/history')) {
          const replay = u.searchParams.get('startHistoryId') !== historyId;
          return json({ historyId, history: replay ? [{ id: historyId, messages: deltaThreads.map((tid) => ({ id: '18ff400000009999', threadId: tid })) }] : [] });
        }
        const m = u.pathname.match(/\/users\/me\/threads\/([^/]+)$/);
        if (m && threads()[m[1]!]) return json(threads()[m[1]!]);
        return json({ error: { message: 'unexpected route ' + u.pathname } }, 400);
      };

      const run = () => runGoogleSync(engine, f.id, cfg, options, withGoogleAccount(fetcher, OWNER));
      const res1 = await run();
      expect(res1.status).not.toBe('partial');

      const pages = await engine.executeRaw<{ slug: string; compiled_truth: string; frontmatter: Record<string, unknown> }>(
        "SELECT slug, compiled_truth, frontmatter FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND slug LIKE 'emails/%' ORDER BY slug",
        [f.id],
      );
      expect(pages).toHaveLength(2);
      const mixedPage = pages.find((p) => (p.frontmatter as Record<string, unknown>).thread_id === T_MIXED);
      const sentPage = pages.find((p) => (p.frontmatter as Record<string, unknown>).thread_id === T_SENT);
      expect(mixedPage).toBeDefined();
      expect(sentPage).toBeDefined();
      expect(pages.some((p) => (p.frontmatter as Record<string, unknown>).thread_id === T_DRAFT_ONLY)).toBe(false);
      expect(pages.some((p) => (p.frontmatter as Record<string, unknown>).thread_id === T_TRASH_ONLY)).toBe(false);

      expect(mixedPage!.compiled_truth).toContain('Can you confirm the board packet?');
      expect(mixedPage!.compiled_truth).not.toContain('Yes, confirmed!');
      expect(mixedPage!.compiled_truth).not.toContain('Trashed draft confirming');
      expect(mixedPage!.compiled_truth).not.toContain(DRAFT_ONLY_RECIPIENT);
      expect((mixedPage!.frontmatter as Record<string, unknown>).labels).toEqual(['INBOX']);
      expect((mixedPage!.frontmatter as Record<string, unknown>).message_count).toBe(1);
      expect((mixedPage!.frontmatter as Record<string, unknown>).date).toBe(new Date(inboundMs).toISOString());

      // Open loops: T_MIXED owes reply (unanswered_inbound OPEN, NO fake unanswered_outbound); T_SENT has no open loop.
      const loops1 = await engine.executeRaw<{ thread_id: string; loop_type: string; status: string }>(
        'SELECT thread_id, loop_type, status FROM open_loops WHERE source_id=$1 ORDER BY thread_id, loop_type',
        [f.id],
      );
      expect(loops1).toEqual([{ thread_id: T_MIXED, loop_type: 'unanswered_inbound', status: 'open' }]);

      // Re-sync idempotency / stale-draft loop cleanup: seed a bogus pre-fix unanswered_outbound loop on T_MIXED,
      // re-fetch via delta alongside T_DRAFT_ONLY, and verify the bogus outbound loop closes while unanswered_inbound stays open.
      await upsertOpenLoop(engine, {
        sourceId: f.id,
        dedupKey: `thread:${T_MIXED}:unanswered_outbound`,
        threadId: T_MIXED,
        loopType: 'unanswered_outbound',
        detector: 'deterministic_thread',
        summary: 'Bogus pre-fix draft loop',
        evidence: [{ message_id: '18ff400000000002', quote: 'Yes, confirmed!' }],
        counterpartyEmail: ALICE,
        pageSlug: mixedPage!.slug,
        lastActivityAt: new Date(draftMs).toISOString(),
        openedAt: new Date(draftMs).toISOString(),
      });
      historyId = '5010';
      deltaThreads = [T_MIXED, T_DRAFT_ONLY];
      const res2 = await run();
      expect(res2.status).not.toBe('partial');

      const loops2 = await engine.executeRaw<{ thread_id: string; loop_type: string; status: string }>(
        'SELECT thread_id, loop_type, status FROM open_loops WHERE source_id=$1 AND thread_id=$2 ORDER BY loop_type',
        [f.id, T_MIXED],
      );
      expect(loops2).toEqual([
        { thread_id: T_MIXED, loop_type: 'unanswered_inbound', status: 'open' },
        { thread_id: T_MIXED, loop_type: 'unanswered_outbound', status: 'done' },
      ]);

      // When the owner sends a real reply, delta sync imports it and closes unanswered_inbound.
      includeLegacyMsgOnMixed = true;
      historyId = '5015';
      deltaThreads = [T_MIXED];
      expect((await run()).status).not.toBe('partial');
      const [withLegacy] = await engine.executeRaw<{ compiled_truth: string; frontmatter: Record<string, unknown> }>(
        'SELECT compiled_truth, frontmatter FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL',
        [f.id, mixedPage!.slug],
      );
      expect(withLegacy!.compiled_truth).toContain('Transient reply later trashed.');
      expect((withLegacy!.frontmatter as Record<string, unknown>).message_count).toBe(2);

      const loops3 = await engine.executeRaw<{ loop_type: string; status: string }>(
        'SELECT loop_type, status FROM open_loops WHERE source_id=$1 AND thread_id=$2 ORDER BY loop_type',
        [f.id, T_MIXED],
      );
      expect(loops3).toEqual([
        { loop_type: 'unanswered_inbound', status: 'done' },
        { loop_type: 'unanswered_outbound', status: 'done' },
      ]);

      // Re-sync page cleanup: moving an already-synced message to TRASH drops it cleanly on re-sync
      // while preserving legitimate messages (inbound + later SENT reply) and restoring accurate metadata.
      trashLegacyMsgOnMixed = true;
      includeSentReplyOnMixed = true;
      historyId = '5020';
      deltaThreads = [T_MIXED];
      const res4 = await run();
      expect(res4.status).not.toBe('partial');

      const [updatedMixed] = await engine.executeRaw<{ compiled_truth: string; frontmatter: Record<string, unknown> }>(
        'SELECT compiled_truth, frontmatter FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL',
        [f.id, mixedPage!.slug],
      );
      expect(updatedMixed!.compiled_truth).toContain('Can you confirm the board packet?');
      expect(updatedMixed!.compiled_truth).toContain('Actually sent approval.');
      expect(updatedMixed!.compiled_truth).not.toContain('Transient reply later trashed.');
      expect(updatedMixed!.compiled_truth).not.toContain('Yes, confirmed!');
      expect((updatedMixed!.frontmatter as Record<string, unknown>).labels).toEqual(['INBOX', 'SENT']);
      expect((updatedMixed!.frontmatter as Record<string, unknown>).message_count).toBe(2);
      await disposePersistenceConsumer(engine);
    }
  }), 120_000);

  test('gbrainio sync excludes unsent drafts and draft-only threads cleanly', async () => withEnv(env, async () => {
    for (const engine of engines) {
      const config = { kind: 'google', g_account: OWNER, g_access: 'gbrainio', g_history_days: 30, g_ingest_tiers: false };
      const f = await source(engine, config);
      const cfg = parseGoogleSourceConfig(config, f.dir);
      const inboundMs = NOW_MS - 48 * HOUR;
      const draftMs = NOW_MS - 2 * HOUR;
      const mail = [
        { id: '18ff500000000001', tid: '17ff500000000001', ms: inboundMs, from: `Alice Example <${ALICE}>`, to: OWNER, subject: 'Proposal', state: 'received', body: 'Can you review the proposal?' },
        { id: '18ff500000000002', tid: '17ff500000000001', ms: draftMs, from: OWNER, to: ALICE, subject: 'Re: Proposal', state: 'draft', body: 'Unsent gbrainio draft confirmation?' },
        { id: '18ff500000000003', tid: '17ff500000000002', ms: draftMs, from: OWNER, to: BOB, subject: 'Draft only', state: 'draft', body: 'Draft-only gbrainio thread.' },
      ];
      const runFake: GbrainioRun = async (_cmd, args) => {
        const account = args[args.indexOf('-a') + 1]!;
        const out = (body: Record<string, unknown>): GbrainioRunResult => ({ exitCode: 0, stdout: JSON.stringify({ account, ...body }), stderr: '' });
        const [, , verb, sub] = args;
        if (verb === 'label' && sub === 'ls') return out({ labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }] });
        if (verb === 'send-as' && sub === 'ls') return out({ send_as: [{ email: account }] });
        if (verb === 'message' && sub === 'search') {
          const q = args[4]!;
          const after = Number(/after:(\d+)/.exec(q)?.[1] ?? 0);
          const before = Number(/before:(\d+)/.exec(q)?.[1] ?? Infinity);
          const tag = q.replace(/after:\d+|before:\d+/g, '').trim();
          const hits = tag ? [] : mail.filter((m) => m.ms / 1000 >= after && m.ms / 1000 < before).sort((a, b) => b.ms - a.ms);
          return out({ count: hits.length, more: false, next_cursor: null, messages: hits.map((m) => ({ account, id: m.id, thread_id: m.tid, received_at: new Date(m.ms).toISOString(), from: m.from, to: m.to, cc: '', subject: m.subject, state: m.state })) });
        }
        if (verb === 'thread' && sub === 'show') {
          const msgs = mail.filter((m) => m.tid === args[4]).sort((a, b) => a.ms - b.ms);
          return out({ thread_id: args[4], count: msgs.length, messages: msgs.map((m) => ({ account, id: m.id, thread_id: m.tid, received_at: new Date(m.ms).toISOString(), from: m.from, to: m.to, cc: '', subject: m.subject, state: m.state, body: m.body, attachments: [] })) });
        }
        return { exitCode: 2, stdout: '', stderr: 'unexpected' };
      };
      gbrainioRunner.run = runFake;

      const res = await runGoogleSync(engine, f.id, cfg, options);
      expect(res.status).not.toBe('partial');

      const pages = await engine.executeRaw<{ compiled_truth: string; frontmatter: Record<string, unknown> }>(
        "SELECT compiled_truth, frontmatter FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND slug LIKE 'emails/%'",
        [f.id],
      );
      expect(pages).toHaveLength(1);
      expect(pages[0]!.compiled_truth).toContain('Can you review the proposal?');
      expect(pages[0]!.compiled_truth).not.toContain('Unsent gbrainio draft');
      expect((pages[0]!.frontmatter as Record<string, unknown>).message_count).toBe(1);
      expect((pages[0]!.frontmatter as Record<string, unknown>).labels).toEqual([]);

      const loops = await engine.executeRaw<{ thread_id: string; loop_type: string; status: string }>(
        'SELECT thread_id, loop_type, status FROM open_loops WHERE source_id=$1',
        [f.id],
      );
      expect(loops).toEqual([{ thread_id: '17ff500000000001', loop_type: 'unanswered_inbound', status: 'open' }]);

      // Second window-mode sweep: when the previously-draft reply transitions to 'sent' with the SAME
      // message id, gmail_window_seen must NOT have cached the excluded draft id, so the sent reply lands
      // and closes the open unanswered_inbound loop immediately.
      mail[1]!.state = 'sent';
      mail[1]!.body = 'Confirmed, looks great.';
      expect((await runGoogleSync(engine, f.id, cfg, options)).status).not.toBe('partial');
      const pagesAfterSend = await engine.executeRaw<{ compiled_truth: string }>(
        "SELECT compiled_truth FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND frontmatter->>'thread_id'='17ff500000000001'",
        [f.id],
      );
      expect(pagesAfterSend).toHaveLength(1);
      expect(pagesAfterSend[0]!.compiled_truth).toContain('Confirmed, looks great.');
      const loopsAfterSend = await engine.executeRaw<{ status: string }>(
        "SELECT status FROM open_loops WHERE source_id=$1 AND thread_id='17ff500000000001'",
        [f.id],
      );
      expect(loopsAfterSend).toEqual([{ status: 'done' }]);
      await disposePersistenceConsumer(engine);
    }
  }), 120_000);

  test('applyThreadLoopVerdict ignores excluded-label tags on DRAFT/TRASH messages; excluded-only re-sync settles mute_recheck, drops open loops, and settles retierPrivatePages', async () => withEnv(env, async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-12030-private-'));
    try {
      for (const engine of engines) {
        const privateFile = join(tmpDir, `private-${Math.random().toString(36).slice(2)}.txt`);
        writeFileSync(privateFile, 'nobody@elsewhere.example.invalid\n');
        const config = { ...googleConfig, g_account: OWNER, g_services: 'gmail', g_history_days: 30, g_private_senders_file: privateFile };
        const f = await source(engine, config);
        const cfg = parseGoogleSourceConfig(config, f.dir);

        // 1. Direct applyThreadLoopVerdict: excluded label only on DRAFT/TRASH message must not withhold real inbound loop.
        const directTid = '17ff600000000001';
        const directThread: GmailThreadData = {
          threadId: directTid,
          account: OWNER,
          messages: [
            metaMsg({ id: '18ff600000000001', threadId: directTid, fromAddress: ALICE, to: [OWNER], bodyText: 'Need sign-off?', internalDateMs: NOW_MS - 48 * HOUR, labelIds: ['INBOX'] }),
            metaMsg({ id: '18ff600000000002', threadId: directTid, fromAddress: OWNER, to: [ALICE], bodyText: 'Draft under excluded label', internalDateMs: NOW_MS - 2 * HOUR, labelIds: ['DRAFT', 'Label_7'] }),
          ],
        };
        const directVerdict = await applyThreadLoopVerdict(
          engine,
          f.id,
          directThread,
          new Set([OWNER]),
          'emails/2026/12/direct.md',
          new Date(NOW_MS),
          { tokens: ['Label_7'], ids: new Set(['Label_7']), unresolved: [] },
        );
        expect(directVerdict.open.map((s) => s.loopType)).toEqual(['unanswered_inbound']);

        // 2. Sync a real thread from BOB, then move it wholly to TRASH and add BOB to private-senders + seed a mute_recheck row.
        const T_RETIER = '17ff600000000002';
        let trashedAll = false;
        let historyId = '6000';
        let deltaThreads: string[] = [];
        const fetched: string[] = [];
        const fetcher = async (url: string) => {
          const u = new URL(url);
          if (u.pathname.endsWith('/settings/sendAs')) return json({ sendAs: [] });
          if (u.pathname.endsWith('/users/me/profile')) return json({ emailAddress: OWNER, historyId });
          if (u.pathname.endsWith('/users/me/messages')) {
            return json({ messages: trashedAll ? [] : [{ id: '18ff600000000010', threadId: T_RETIER }] });
          }
          if (u.pathname.endsWith('/users/me/history')) {
            const replay = u.searchParams.get('startHistoryId') !== historyId;
            return json({ historyId, history: replay ? [{ id: historyId, messages: deltaThreads.map((tid) => ({ id: '18ff600000009999', threadId: tid })) }] : [] });
          }
          if (u.pathname.endsWith(`/users/me/threads/${T_RETIER}`)) {
            fetched.push(T_RETIER);
            return json({
              id: T_RETIER,
              messages: [
                rawMsg({ id: '18ff600000000010', threadId: T_RETIER, from: `Bob Example <${BOB}>`, to: OWNER, subject: 'Sensitive thread', body: 'Please reply soon.', ms: NOW_MS - 48 * HOUR, labelIds: trashedAll ? ['TRASH'] : ['INBOX'] }),
              ],
            });
          }
          return json({ error: { message: 'unexpected route ' + u.pathname } }, 400);
        };

        const run = () => runGoogleSync(engine, f.id, cfg, options, withGoogleAccount(fetcher, OWNER));
        expect((await run()).status).not.toBe('partial');

        const liveBefore = await engine.executeRaw<{ slug: string }>(
          "SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND frontmatter->>'thread_id'=$2",
          [f.id, T_RETIER],
        );
        expect(liveBefore).toHaveLength(1);

        // Seed an unmuted mute_recheck row on T_RETIER alongside its open unanswered_inbound loop.
        await engine.executeRaw(
          `INSERT INTO open_loops (source_id, dedup_key, loop_type, counterparty_email, summary, evidence, thread_id, page_slug, status, detector, closed_by)
             VALUES ($1, $2, 'unanswered_outbound', $3, 'Muted outbound', '[]'::jsonb, $4, $5, 'dropped', 'deterministic_thread', $6)`,
          [f.id, `thread:${T_RETIER}:unanswered_outbound`, BOB, T_RETIER, liveBefore[0]!.slug, MUTE_RECHECK],
        );
        invalidateSuppressionCache(engine);

        // Move thread wholly to TRASH and add BOB to private-senders.
        trashedAll = true;
        writeFileSync(privateFile, `nobody@elsewhere.example.invalid\n${BOB}\n`);
        historyId = '6010';
        deltaThreads = [];
        expect((await run()).status).not.toBe('partial');

        // Excluded-only private-sender page is removed, open deterministic loop dropped, mute_recheck settled.
        const liveAfter = await engine.executeRaw<{ slug: string }>(
          "SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND frontmatter->>'thread_id'=$2",
          [f.id, T_RETIER],
        );
        expect(liveAfter).toHaveLength(0);

        const loopsAfter = await engine.executeRaw<{ loop_type: string; status: string; closed_by: string | null }>(
          'SELECT loop_type, status, closed_by FROM open_loops WHERE source_id=$1 AND thread_id=$2 ORDER BY loop_type',
          [f.id, T_RETIER],
        );
        expect(loopsAfter).toEqual([
          { loop_type: 'unanswered_inbound', status: 'dropped', closed_by: 'excluded_thread' },
          { loop_type: 'unanswered_outbound', status: 'dropped', closed_by: UNMUTED },
        ]);

        // Next sync must NOT re-fetch T_RETIER (both private_senders_hashes banked and mute_recheck settled).
        fetched.length = 0;
        historyId = '6020';
        deltaThreads = [];
        expect((await run()).status).not.toBe('partial');
        expect(fetched).toEqual([]);

        // Restore T_RETIER from TRASH back to INBOX with the EXACT same internalDateMs:
        // the excluded_thread-dropped unanswered_inbound loop must reopen on re-sync, while
        // a manually closed loop (status='done', closed_by='manual') stays closed.
        await engine.executeRaw(
          `UPDATE open_loops SET status = 'done', closed_by = 'manual'
             WHERE source_id = $1 AND thread_id = $2 AND loop_type = 'unanswered_outbound'`,
          [f.id, T_RETIER],
        );
        trashedAll = false;
        historyId = '6030';
        deltaThreads = [T_RETIER];
        expect((await run()).status).not.toBe('partial');
        const loopsRestored = await engine.executeRaw<{ loop_type: string; status: string; closed_by: string | null }>(
          'SELECT loop_type, status, closed_by FROM open_loops WHERE source_id=$1 AND thread_id=$2 ORDER BY loop_type',
          [f.id, T_RETIER],
        );
        expect(loopsRestored).toEqual([
          { loop_type: 'unanswered_inbound', status: 'open', closed_by: null },
          { loop_type: 'unanswered_outbound', status: 'done', closed_by: 'manual' },
        ]);

        // Fail-closed: GbrainioGmailReader.getThread rejects a malformed response missing a messages array.
        const prevRun = gbrainioRunner.run;
        gbrainioRunner.run = async (_cmd, args): Promise<GbrainioRunResult> => {
          if (args[2] === 'thread' && args[3] === 'show') {
            return { exitCode: 0, stdout: JSON.stringify({ account: OWNER, thread_id: T_RETIER }), stderr: '' };
          }
          return { exitCode: 1, stdout: '', stderr: 'unexpected' };
        };
        try {
          const badReader = new GbrainioGmailReader('gbrainio', OWNER);
          await expect(badReader.getThread(T_RETIER, OWNER)).rejects.toThrow(/missing a messages array/i);
        } finally {
          gbrainioRunner.run = prevRun;
        }

        // Fail-closed: retierPrivatePages keeps existing pages when Gmail returns an empty messages: []
        // with zero excluded messages observed (excludedMessageCount absent/0).
        const T_EMPTY_UPSTREAM = '17ff600000000003';
        let emptyUpstream = false;
        let emptyHistoryId = '6040';
        const emptyFetcher = async (url: string) => {
          const u = new URL(url);
          if (u.pathname.endsWith('/users/me/profile')) return json({ emailAddress: OWNER, historyId: emptyHistoryId });
          if (u.pathname.endsWith('/users/me/settings/sendAs')) return json({ sendAs: [{ sendAsEmail: OWNER, isPrimary: true }] });
          if (u.pathname.endsWith('/users/me/labels')) return json({ labels: [] });
          if (u.pathname.endsWith('/users/me/messages')) {
            return json({ messages: [{ id: '18ff600000000030', threadId: T_EMPTY_UPSTREAM }] });
          }
          if (u.pathname.endsWith('/users/me/history')) {
            return json({
              historyId: emptyHistoryId,
              history: emptyUpstream ? [] : [{ id: emptyHistoryId, messages: [{ id: '18ff600000000030', threadId: T_EMPTY_UPSTREAM }] }],
            });
          }
          if (u.pathname.endsWith(`/users/me/threads/${T_EMPTY_UPSTREAM}`)) {
            return json({
              id: T_EMPTY_UPSTREAM,
              messages: emptyUpstream ? [] : [
                rawMsg({ id: '18ff600000000030', threadId: T_EMPTY_UPSTREAM, from: `Alice Example <${ALICE}>`, to: OWNER, subject: 'Empty upstream test', body: 'Please reply soon.', ms: NOW_MS - 48 * HOUR, labelIds: ['INBOX'] }),
              ],
            });
          }
          return json({ error: { message: 'unexpected route ' + u.pathname } }, 400);
        };
        const runEmpty = () => runGoogleSync(engine, f.id, cfg, options, withGoogleAccount(emptyFetcher, OWNER));
        expect((await runEmpty()).status).not.toBe('partial');
        const emptyBefore = await engine.executeRaw<{ slug: string }>(
          "SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND frontmatter->>'thread_id'=$2",
          [f.id, T_EMPTY_UPSTREAM],
        );
        expect(emptyBefore).toHaveLength(1);
        emptyUpstream = true;
        emptyHistoryId = '6050';
        writeFileSync(privateFile, `nobody@elsewhere.example.invalid\n${BOB}\n${ALICE}\n`);
        await runGoogleSync(engine, f.id, cfg, options, withGoogleAccount(emptyFetcher, OWNER));
        const emptyAfter = await engine.executeRaw<{ slug: string }>(
          "SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND frontmatter->>'thread_id'=$2",
          [f.id, T_EMPTY_UPSTREAM],
        );
        expect(emptyAfter).toHaveLength(1);
        const emptyLoopsAfter = await engine.executeRaw<{ status: string }>(
          'SELECT status FROM open_loops WHERE source_id=$1 AND thread_id=$2',
          [f.id, T_EMPTY_UPSTREAM],
        );
        expect(emptyLoopsAfter).toEqual([{ status: 'open' }]);

        // Slug stability (#12030): trashing the first message of a thread and receiving a new reply must
        // keep the exact same page slug (no duplicate page), while an earlier unsent DRAFT never leaks its subject.
        const T_SLUG = '17ff600000000004';
        const firstMs = Date.UTC(2026, 10, 1, 10, 0, 0);
        const replyMs = Date.UTC(2026, 10, 21, 10, 0, 0);
        const draftEarlyMs = Date.UTC(2026, 9, 25, 10, 0, 0);
        const slugClientBefore = new GmailClient(fakeTokens, async () => json({
          id: T_SLUG,
          messages: [
            rawMsg({ id: '18ff600000000040', threadId: T_SLUG, from: ALICE, to: OWNER, subject: 'Budget', body: 'Original budget.', ms: firstMs, labelIds: ['INBOX'] }),
          ],
        }));
        const slugClientAfter = new GmailClient(fakeTokens, async () => json({
          id: T_SLUG,
          messages: [
            rawMsg({ id: '18ff600000000039', threadId: T_SLUG, from: OWNER, to: ALICE, subject: 'Secret Unsent Draft Title', body: 'Unsent.', ms: draftEarlyMs, labelIds: ['DRAFT'] }),
            rawMsg({ id: '18ff600000000040', threadId: T_SLUG, from: ALICE, to: OWNER, subject: 'Budget', body: 'Original budget.', ms: firstMs, labelIds: ['TRASH'] }),
            rawMsg({ id: '18ff600000000041', threadId: T_SLUG, from: ALICE, to: OWNER, subject: 'Budget follow-up', body: 'Following up.', ms: replyMs, labelIds: ['INBOX'] }),
          ],
        }));
        const renderedBefore = renderThreadPage(await slugClientBefore.getThread(T_SLUG, OWNER))!;
        const renderedAfter = renderThreadPage(await slugClientAfter.getThread(T_SLUG, OWNER))!;
        expect(renderedAfter.relPath).toBe(renderedBefore.relPath);
        expect(renderedAfter.relPath).not.toContain('secret-unsent-draft');
        expect(renderedAfter.markdown).toContain('Following up.');
        expect(renderedAfter.markdown).not.toContain('Original budget.');

        // Direct renderThreadPage call with unfiltered messages preserves the same stable slug too.
        const directRendered = renderThreadPage({
          threadId: T_SLUG,
          account: OWNER,
          messages: [
            metaMsg({ id: '18ff600000000039', threadId: T_SLUG, fromAddress: OWNER, subject: 'Secret Unsent Draft Title', bodyText: 'Unsent.', internalDateMs: draftEarlyMs, dateIso: new Date(draftEarlyMs).toISOString(), labelIds: ['DRAFT'] }),
            metaMsg({ id: '18ff600000000040', threadId: T_SLUG, fromAddress: ALICE, subject: 'Budget', bodyText: 'Original budget.', internalDateMs: firstMs, dateIso: new Date(firstMs).toISOString(), labelIds: ['TRASH'] }),
            metaMsg({ id: '18ff600000000041', threadId: T_SLUG, fromAddress: ALICE, subject: 'Budget follow-up', bodyText: 'Following up.', internalDateMs: replyMs, dateIso: new Date(replyMs).toISOString(), labelIds: ['INBOX'] }),
          ],
        })!;
        expect(directRendered.relPath).toBe(renderedBefore.relPath);

        // GbrainioGmailReader.getThread preserves the same pathAnchor from earliest non-draft message and ignores earlier draft.
        const prevGbRun = gbrainioRunner.run;
        gbrainioRunner.run = async (_cmd, args): Promise<GbrainioRunResult> => {
          if (args[2] === 'thread' && args[3] === 'show') {
            return {
              exitCode: 0,
              stderr: '',
              stdout: JSON.stringify({
                account: OWNER,
                thread_id: T_SLUG,
                messages: [
                  { account: OWNER, id: '18ff600000000039', thread_id: T_SLUG, received_at: new Date(draftEarlyMs).toISOString(), from: OWNER, to: ALICE, subject: 'Secret Unsent Draft Title', state: 'draft', body: 'Unsent.', attachments: [] },
                  { account: OWNER, id: '18ff600000000040', thread_id: T_SLUG, received_at: new Date(firstMs).toISOString(), from: ALICE, to: OWNER, subject: 'Budget', state: 'trash', body: 'Original budget.', attachments: [] },
                  { account: OWNER, id: '18ff600000000041', thread_id: T_SLUG, received_at: new Date(replyMs).toISOString(), from: ALICE, to: OWNER, subject: 'Budget follow-up', state: 'received', body: 'Following up.', attachments: [] },
                ],
              }),
            };
          }
          return { exitCode: 1, stdout: '', stderr: 'unexpected' };
        };
        try {
          const gbThread = await new GbrainioGmailReader('gbrainio', OWNER).getThread(T_SLUG, OWNER);
          expect(gbThread.pathAnchor).toEqual({ internalDateMs: firstMs, subject: 'Budget' });
          expect(renderThreadPage(gbThread)!.relPath).toBe(renderedBefore.relPath);
        } finally {
          gbrainioRunner.run = prevGbRun;
        }

        await disposePersistenceConsumer(engine);
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }), 120_000);


  test('excluded-only re-sync removes stale pages & backing files (REST & gbrainio) while genuinely empty upstream payloads fail closed', async () => withEnv(env, async () => {
    for (const engine of engines) {
      // 1. Unmanaged OAuth REST: synced thread becomes all-TRASH on incremental delta -> stale page & backing file deleted;
      //    sibling thread returning genuinely empty messages: [] fails closed and keeps its page & file.
      {
        const config = { ...googleConfig, g_account: OWNER, g_services: 'gmail', g_history_days: 30 };
        const f = await source(engine, config);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        const cfg = parseGoogleSourceConfig(config, f.dir);
        const T_TRASHED = '17ff700000000001';
        const T_EMPTY_ERR = '17ff700000000002';
        let phase: 'initial' | 'after_trash' = 'initial';
        let currentHistoryId = '900';

        const restFetch: typeof fetch = (async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.includes('/profile')) return json({ emailAddress: OWNER, historyId: currentHistoryId });
          if (url.includes('/settings/sendAs')) return json({ sendAs: [{ sendAsEmail: OWNER, isPrimary: true }] });
          if (url.includes('/labels')) return json({ labels: [{ id: 'INBOX', name: 'INBOX' }] });
          if (url.includes('/history')) {
            return json({
              historyId: currentHistoryId,
              history: phase === 'after_trash'
                ? [
                    { id: '901', labelsAdded: [{ message: { id: '18ff700000000001', threadId: T_TRASHED }, labelIds: ['TRASH'] }] },
                    { id: '902', messagesAdded: [{ message: { id: '18ff700000000002', threadId: T_EMPTY_ERR } }] },
                  ]
                : [],
            });
          }
          if (url.includes('/messages?')) {
            return json({
              messages: [
                { id: '18ff700000000001', threadId: T_TRASHED },
                { id: '18ff700000000002', threadId: T_EMPTY_ERR },
              ],
            });
          }
          if (url.includes(`/threads/${T_TRASHED}`)) {
            return json({
              id: T_TRASHED,
              messages: [
                rawMsg({
                  id: '18ff700000000001',
                  threadId: T_TRASHED,
                  from: ALICE,
                  to: OWNER,
                  subject: 'Sensitive thread later trashed',
                  body: 'Can you confirm the wire details?',
                  ms: NOW_MS - 3 * DAY,
                  labelIds: phase === 'initial' ? ['INBOX'] : ['TRASH'],
                }),
              ],
            });
          }
          if (url.includes(`/threads/${T_EMPTY_ERR}`)) {
            return json({
              id: T_EMPTY_ERR,
              messages: phase === 'initial'
                ? [
                    rawMsg({
                      id: '18ff700000000002',
                      threadId: T_EMPTY_ERR,
                      from: BOB,
                      to: OWNER,
                      subject: 'Kept on empty upstream payload',
                      body: 'Please keep this page if upstream glitches.',
                      ms: NOW_MS - 3 * DAY,
                      labelIds: ['INBOX'],
                    }),
                  ]
                : [],
            });
          }
          return json({ error: { message: `unexpected: ${url}` } }, 404);
        }) as typeof fetch;

        await runGoogleSync(engine, f.id, cfg, options, withGoogleAccount(restFetch, OWNER));

        const initialPages = await engine.executeRaw<{ slug: string; source_path: string | null; tid: string }>(
          "SELECT slug, source_path, frontmatter->>'thread_id' AS tid FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND slug LIKE 'emails/%'",
          [f.id],
        );
        const trashedPage = initialPages.find((p) => p.tid === T_TRASHED);
        const emptyErrPage = initialPages.find((p) => p.tid === T_EMPTY_ERR);
        expect(trashedPage).toBeTruthy();
        expect(emptyErrPage).toBeTruthy();
        expect(existsSync(join(cfg.dir, trashedPage!.source_path!))).toBe(true);
        expect(existsSync(join(cfg.dir, emptyErrPage!.source_path!))).toBe(true);
        const beforeTrashLoops = await engine.executeRaw<{ status: string }>(
          'SELECT status FROM open_loops WHERE source_id = $1 AND thread_id = $2',
          [f.id, T_TRASHED],
        );
        expect(beforeTrashLoops).toEqual([{ status: 'open' }]);

        // Phase 2: incremental history delta delivers both threads.
        phase = 'after_trash';
        currentHistoryId = '905';
        const res2 = await runGoogleSync(engine, f.id, cfg, options, withGoogleAccount(restFetch, OWNER));
        expect(res2.deleted).toBeGreaterThanOrEqual(1);

        // Trashed thread's page and backing file are removed; open_loops page_slug is detached before deletePages
        // so rows transition cleanly to dropped/excluded_thread instead of being hard-deleted by scrubPurgedSlugStores.
        expect(await engine.getPage(trashedPage!.slug, { sourceId: f.id })).toBeNull();
        expect(existsSync(join(cfg.dir, trashedPage!.source_path!))).toBe(false);
        const trashedLoops = await engine.executeRaw<{ status: string; closed_by: string | null; page_slug: string | null }>(
          'SELECT status, closed_by, page_slug FROM open_loops WHERE source_id = $1 AND thread_id = $2',
          [f.id, T_TRASHED],
        );
        expect(trashedLoops).toEqual([{ status: 'dropped', closed_by: 'excluded_thread', page_slug: null }]);

        // Genuinely empty upstream payload fails closed: existing page and file survive.
        expect(await engine.getPage(emptyErrPage!.slug, { sourceId: f.id })).not.toBeNull();
        expect(existsSync(join(cfg.dir, emptyErrPage!.source_path!))).toBe(true);
      }

      // 2. gbrainio: synced thread re-fetched as trashed deletes stale page & file and evicts window cache.
      {
        const config = { kind: 'google', g_account: OWNER, g_access: 'gbrainio', g_history_days: 30, g_ingest_tiers: false };
        const f = await source(engine, config);
        const cfg = parseGoogleSourceConfig(config, f.dir);
        const T_GB_TRASH = '17ff700000000009';
        let phase: 'live' | 'trashed' = 'live';
        const prevRun = gbrainioRunner.run;
        gbrainioRunner.run = async (_cmd, args): Promise<GbrainioRunResult> => {
          const account = args[args.indexOf('-a') + 1]!;
          const out = (body: Record<string, unknown>): GbrainioRunResult => ({ exitCode: 0, stdout: JSON.stringify({ account, ...body }), stderr: '' });
          const [, , verb, sub] = args;
          if (verb === 'label' && sub === 'ls') return out({ labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }] });
          if (verb === 'send-as' && sub === 'ls') return out({ send_as: [{ email: account }] });
          if (verb === 'message' && sub === 'search') {
            const q = args[4]!;
            const tag = q.replace(/after:\d+|before:\d+/g, '').trim();
            const hits = tag
              ? []
              : [{ account, id: phase === 'live' ? '18ff700000000010' : '18ff700000000011', thread_id: T_GB_TRASH, received_at: new Date(NOW_MS - 3 * DAY).toISOString(), from: ALICE, to: OWNER, cc: '', subject: 'Hosted thread', state: phase === 'live' ? 'received' : 'trash' }];
            return out({ count: hits.length, more: false, next_cursor: null, messages: hits });
          }
          if (verb === 'thread' && sub === 'show' && args[4] === T_GB_TRASH) {
            return out({
              thread_id: T_GB_TRASH,
              count: 1,
              messages: [{ account, id: '18ff700000000010', thread_id: T_GB_TRASH, received_at: new Date(NOW_MS - 3 * DAY).toISOString(), from: ALICE, to: OWNER, subject: 'Hosted thread', body: 'Can you review?', state: phase === 'live' ? 'received' : 'trash', attachments: [] }],
            });
          }
          return { exitCode: 2, stdout: '', stderr: 'unexpected' };
        };
        try {
          await runGoogleSync(engine, f.id, cfg, options);
          const livePages = await engine.executeRaw<{ slug: string; source_path: string | null }>(
            "SELECT slug, source_path FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND frontmatter->>'thread_id' = $2",
            [f.id, T_GB_TRASH],
          );
          expect(livePages).toHaveLength(1);

          const gbLoopsBefore = await engine.executeRaw<{ status: string }>(
            'SELECT status FROM open_loops WHERE source_id = $1 AND thread_id = $2',
            [f.id, T_GB_TRASH],
          );
          expect(gbLoopsBefore).toEqual([{ status: 'open' }]);

          phase = 'trashed';
          const res2 = await runGoogleSync(engine, f.id, cfg, options);
          expect(res2.deleted).toBeGreaterThanOrEqual(1);
          expect(await engine.getPage(livePages[0]!.slug, { sourceId: f.id })).toBeNull();
          const gbLoopsAfter = await engine.executeRaw<{ status: string; closed_by: string | null }>(
            'SELECT status, closed_by FROM open_loops WHERE source_id = $1 AND thread_id = $2',
            [f.id, T_GB_TRASH],
          );
          expect(gbLoopsAfter).toEqual([{ status: 'dropped', closed_by: 'excluded_thread' }]);
        } finally {
          gbrainioRunner.run = prevRun;
        }
      }

      await disposePersistenceConsumer(engine);
    }
  }), 120_000);

  test('excluding a closing reply reopens its reply_detected auto-closed loop without reopening manual closes', async () => withEnv(env, async () => {
    for (const engine of engines) {
      const config = { ...googleConfig, g_account: OWNER, g_services: 'gmail', g_history_days: 30 };
      const f = await source(engine, config);
      const cfg = parseGoogleSourceConfig(config, f.dir);
      const T_REOPEN = '17ff800000000001';
      const T_MANUAL = '17ff800000000002';
      const tAsk = NOW_MS - 3 * DAY;
      const tReply = NOW_MS - 2 * DAY;
      let phase: 'ask' | 'replied' | 'reply_trashed' | 'manual_plus_draft' = 'ask';
      let historyId = '1000';

      const fetchImpl: typeof fetch = (async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/profile')) return json({ emailAddress: OWNER, historyId });
        if (url.includes('/settings/sendAs')) return json({ sendAs: [{ sendAsEmail: OWNER, isPrimary: true }] });
        if (url.includes('/labels')) return json({ labels: [{ id: 'INBOX', name: 'INBOX' }] });
        if (url.includes('/history')) {
          return json({
            historyId,
            history: phase === 'ask'
              ? []
              : [
                  { id: historyId, messagesAdded: [{ message: { id: `h-${historyId}-1`, threadId: T_REOPEN } }] },
                  { id: String(Number(historyId) + 1), messagesAdded: [{ message: { id: `h-${historyId}-2`, threadId: T_MANUAL } }] },
                ],
          });
        }
        if (url.includes('/messages?')) {
          return json({
            messages: [
              { id: '18ff800000000001', threadId: T_REOPEN },
              { id: '18ff800000000002', threadId: T_MANUAL },
            ],
          });
        }
        if (url.includes(`/threads/${T_REOPEN}`)) {
          const messages = [
            rawMsg({ id: '18ff800000000001', threadId: T_REOPEN, from: ALICE, to: OWNER, subject: 'Contract approval', body: 'Can you approve the contract today?', ms: tAsk, labelIds: ['INBOX'] }),
          ];
          if (phase === 'replied') {
            messages.push(rawMsg({ id: '18ff800000000003', threadId: T_REOPEN, from: OWNER, to: ALICE, subject: 'Re: Contract approval', body: 'Approved and signed.', ms: tReply, labelIds: ['SENT'] }));
          } else if (phase === 'reply_trashed' || phase === 'manual_plus_draft') {
            messages.push(rawMsg({ id: '18ff800000000003', threadId: T_REOPEN, from: OWNER, to: ALICE, subject: 'Re: Contract approval', body: 'Approved and signed.', ms: tReply, labelIds: ['SENT', 'TRASH'] }));
          }
          return json({ id: T_REOPEN, messages });
        }
        if (url.includes(`/threads/${T_MANUAL}`)) {
          const messages = [
            rawMsg({ id: '18ff800000000002', threadId: T_MANUAL, from: BOB, to: OWNER, subject: 'Manual close check', body: 'Do you want to meet Thursday?', ms: tAsk, labelIds: ['INBOX'] }),
          ];
          if (phase === 'manual_plus_draft') {
            messages.push(rawMsg({ id: '18ff800000000004', threadId: T_MANUAL, from: OWNER, to: BOB, subject: 'Re: Manual close check', body: 'Drafting notes.', ms: tReply, labelIds: ['DRAFT'] }));
          }
          return json({ id: T_MANUAL, messages });
        }
        return json({ error: { message: `unexpected: ${url}` } }, 404);
      }) as typeof fetch;

      // 1. Initial sync opens unanswered_inbound on both threads at tAsk.
      await runGoogleSync(engine, f.id, cfg, options, withGoogleAccount(fetchImpl, OWNER));
      const open1 = await engine.executeRaw<{ id: number; thread_id: string; status: string }>(
        'SELECT id, thread_id, status FROM open_loops WHERE source_id = $1 AND thread_id IN ($2, $3) ORDER BY thread_id',
        [f.id, T_REOPEN, T_MANUAL],
      );
      expect(open1.map((r) => [r.thread_id, r.status])).toEqual([
        [T_REOPEN, 'open'],
        [T_MANUAL, 'open'],
      ]);

      // Manually close T_MANUAL's loop as user.
      const manualId = open1.find((r) => r.thread_id === T_MANUAL)!.id;
      expect(await closeOpenLoop(engine, f.id, manualId, 'done', 'user')).not.toBeNull();

      // 2. Sent reply on T_REOPEN auto-closes its unanswered_inbound loop as reply_detected.
      phase = 'replied';
      historyId = '1010';
      await runGoogleSync(engine, f.id, cfg, options, withGoogleAccount(fetchImpl, OWNER));
      const afterReply = await engine.executeRaw<{ status: string; closed_by: string | null }>(
        'SELECT status, closed_by FROM open_loops WHERE source_id = $1 AND thread_id = $2',
        [f.id, T_REOPEN],
      );
      expect(afterReply).toHaveLength(1);
      expect(afterReply[0]).toEqual({ status: 'done', closed_by: 'reply_detected' });

      // 3. Trash ONLY the sent reply on T_REOPEN and re-sync -> loop MUST reopen at tAsk!
      phase = 'reply_trashed';
      historyId = '1020';
      await runGoogleSync(engine, f.id, cfg, options, withGoogleAccount(fetchImpl, OWNER));
      const afterTrash = await engine.executeRaw<{ status: string; closed_by: string | null; last_activity_at: Date | string }>(
        'SELECT status, closed_by, last_activity_at FROM open_loops WHERE source_id = $1 AND thread_id = $2',
        [f.id, T_REOPEN],
      );
      expect(afterTrash).toHaveLength(1);
      expect(afterTrash[0]!.status).toBe('open');
      expect(afterTrash[0]!.closed_by).toBeNull();
      expect(new Date(afterTrash[0]!.last_activity_at).getTime()).toBe(tAsk);

      // 4. Add an unsent DRAFT to T_MANUAL and re-sync -> manually closed loop MUST stay closed!
      phase = 'manual_plus_draft';
      historyId = '1030';
      await runGoogleSync(engine, f.id, cfg, options, withGoogleAccount(fetchImpl, OWNER));
      const manualAfter = await engine.executeRaw<{ status: string; closed_by: string | null }>(
        'SELECT status, closed_by FROM open_loops WHERE source_id = $1 AND thread_id = $2',
        [f.id, T_MANUAL],
      );
      expect(manualAfter).toHaveLength(1);
      expect(manualAfter[0]).toEqual({ status: 'done', closed_by: 'user' });

      // 5. Grace-window (verdict.held) rewind: reply_detected close invalidated by excluded reply while inbound is <24h old reopens via openDueGraceHold.
      const T_HELD = '17ff800000000009';
      const tRecentAsk = NOW_MS - 6 * HOUR;
      const tRecentReply = NOW_MS - 2 * HOUR;
      await upsertOpenLoop(engine, {
        sourceId: f.id,
        dedupKey: `thread:${T_HELD}:unanswered_inbound`,
        loopType: 'unanswered_inbound',
        counterpartyEmail: ALICE,
        summary: 'Reply owed',
        evidence: [{ message_id: '18ff800000000091', quote: 'Can you confirm?' }],
        threadId: T_HELD,
        pageSlug: null,
        detector: 'deterministic_thread',
        lastActivityAt: new Date(tRecentAsk).toISOString(),
        openedAt: new Date(tRecentAsk).toISOString(),
      });
      await engine.executeRaw(
        "UPDATE open_loops SET status = 'done', closed_by = 'reply_detected', closed_at = now() WHERE source_id = $1 AND thread_id = $2",
        [f.id, T_HELD],
      );
      const heldVerdict = await applyThreadLoopVerdict(
        engine,
        f.id,
        {
          threadId: T_HELD,
          account: OWNER,
          excludedMessageCount: 1,
          messages: [
            metaMsg({ id: '18ff800000000091', threadId: T_HELD, fromAddress: ALICE, to: [OWNER], subject: 'Quick check', bodyText: 'Can you confirm?', internalDateMs: tRecentAsk, labelIds: ['INBOX'] }),
          ],
        },
        new Set([OWNER]),
        null,
        new Date(NOW_MS),
      );
      expect(heldVerdict.held).toBeTruthy();
      expect(await openDueGraceHold(engine, f.id, T_HELD, heldVerdict.held!.spec, null)).toBe('opened');
      const heldAfter = await engine.executeRaw<{ status: string; closed_by: string | null; last_activity_at: Date | string }>(
        'SELECT status, closed_by, last_activity_at FROM open_loops WHERE source_id = $1 AND thread_id = $2',
        [f.id, T_HELD],
      );
      expect(heldAfter).toHaveLength(1);
      expect(heldAfter[0]!.status).toBe('open');
      expect(heldAfter[0]!.closed_by).toBeNull();
      expect(new Date(heldAfter[0]!.last_activity_at).getTime()).toBe(tRecentAsk);

      await disposePersistenceConsumer(engine);
    }
  }), 120_000);

  test('trashing owner reply on noise+SENT thread removes the reply from its page', async () => withEnv(env, async () => {
    for (const engine of engines) {
      const config = { ...googleConfig, g_account: OWNER, g_services: 'gmail', g_history_days: 30 };
      const f = await source(engine, config);
      const cfg = parseGoogleSourceConfig(config, f.dir);
      const T_NOISE = '17ff900000000001';
      let phase: 'with_reply' | 'reply_trashed' = 'with_reply';
      let historyId = '2000';

      const fetchImpl: typeof fetch = (async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/profile')) return json({ emailAddress: OWNER, historyId });
        if (url.includes('/settings/sendAs')) return json({ sendAs: [{ sendAsEmail: OWNER, isPrimary: true }] });
        if (url.includes('/labels')) return json({ labels: [{ id: 'INBOX', name: 'INBOX' }] });
        if (url.includes('/history')) {
          return json({
            historyId,
            history: phase === 'reply_trashed' ? [{ id: '2005', labelsAdded: [{ message: { id: '18ff900000000002', threadId: T_NOISE }, labelIds: ['TRASH'] }] }] : [],
          });
        }
        if (url.includes('/messages?')) {
          return json({ messages: [{ id: '18ff900000000001', threadId: T_NOISE }, { id: '18ff900000000002', threadId: T_NOISE }] });
        }
        if (url.includes(`/threads/${T_NOISE}`)) {
          return json({
            id: T_NOISE,
            messages: [
              rawMsg({ id: '18ff900000000001', threadId: T_NOISE, from: 'noreply@example.invalid', to: OWNER, subject: 'Automated notice', body: 'Automated status update.', ms: NOW_MS - 3 * DAY, labelIds: ['INBOX'] }),
              rawMsg({ id: '18ff900000000002', threadId: T_NOISE, from: OWNER, to: ALICE, subject: 'Re: Automated notice', body: 'Can you look into this?', ms: NOW_MS - 2 * DAY, labelIds: phase === 'with_reply' ? ['SENT'] : ['SENT', 'TRASH'] }),
            ],
          });
        }
        return json({ error: { message: `unexpected: ${url}` } }, 404);
      }) as typeof fetch;

      await runGoogleSync(engine, f.id, cfg, options, withGoogleAccount(fetchImpl, OWNER));
      const beforePages = await engine.executeRaw<{ slug: string }>(
        "SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND frontmatter->>'thread_id' = $2",
        [f.id, T_NOISE],
      );
      expect(beforePages).toHaveLength(1);

      phase = 'reply_trashed';
      historyId = '2010';
      const res2 = await runGoogleSync(engine, f.id, cfg, options, withGoogleAccount(fetchImpl, OWNER));
      expect(res2.status).not.toBe('partial');
      expect(res2.deleted).toBe(0);
      const rewritten = await engine.getPage(beforePages[0]!.slug, { sourceId: f.id });
      expect(rewritten!.compiled_truth).toContain('Automated status update.');
      expect(rewritten!.compiled_truth).not.toContain('Can you look into this?');

      // 2. Stale replay without excluded messages keeps reply_detected close (idempotent), omitted threads never reopen,
      //    and explicit allowReplyReopen (when processThread detects vanished message_ids / pre-fix excluded labels) reopens.
      const T_DISC = '17ff900000000002';
      const tDiscAsk = NOW_MS - 3 * DAY;
      await upsertOpenLoop(engine, {
        sourceId: f.id,
        dedupKey: `thread:${T_DISC}:unanswered_inbound`,
        loopType: 'unanswered_inbound',
        counterpartyEmail: ALICE,
        summary: 'Reply owed',
        evidence: [{ message_id: '18ff900000000021', quote: 'Can you confirm?' }],
        threadId: T_DISC,
        pageSlug: null,
        detector: 'deterministic_thread',
        lastActivityAt: new Date(tDiscAsk).toISOString(),
        openedAt: new Date(tDiscAsk).toISOString(),
      });
      await engine.executeRaw(
        "UPDATE open_loops SET status = 'done', closed_by = 'reply_detected', closed_at = now() WHERE source_id = $1 AND thread_id = $2",
        [f.id, T_DISC],
      );
      const discThread: GmailThreadData = {
        threadId: T_DISC,
        account: OWNER,
        messages: [
          metaMsg({ id: '18ff900000000021', threadId: T_DISC, fromAddress: ALICE, to: [OWNER], subject: 'Discarded draft reopen', bodyText: 'Can you confirm?', internalDateMs: tDiscAsk, labelIds: ['INBOX'] }),
        ],
      };
      // Stale snapshot replay (no excluded messages, no allowReplyReopen) MUST preserve reply_detected close.
      await applyThreadLoopVerdict(engine, f.id, discThread, new Set([OWNER]), null, new Date(NOW_MS));
      expect(await engine.executeRaw<{ status: string; closed_by: string | null }>(
        'SELECT status, closed_by FROM open_loops WHERE source_id = $1 AND thread_id = $2',
        [f.id, T_DISC],
      )).toEqual([{ status: 'done', closed_by: 'reply_detected' }]);

      // Omitted/truncated thread MUST NOT reopen even with allowReplyReopen: true.
      await applyThreadLoopVerdict(
        engine,
        f.id,
        { ...discThread, messages: [{ ...discThread.messages[0]!, omitted: true }] },
        new Set([OWNER]),
        null,
        new Date(NOW_MS),
        undefined,
        { allowReplyReopen: true },
      );
      expect(await engine.executeRaw<{ status: string; closed_by: string | null }>(
        'SELECT status, closed_by FROM open_loops WHERE source_id = $1 AND thread_id = $2',
        [f.id, T_DISC],
      )).toEqual([{ status: 'done', closed_by: 'reply_detected' }]);

      // Explicit allowReplyReopen: true on a complete thread reopens the reply_detected close cleanly.
      await applyThreadLoopVerdict(engine, f.id, discThread, new Set([OWNER]), null, new Date(NOW_MS), undefined, { allowReplyReopen: true });
      const discAfter = await engine.executeRaw<{ status: string; closed_by: string | null }>(
        'SELECT status, closed_by FROM open_loops WHERE source_id = $1 AND thread_id = $2',
        [f.id, T_DISC],
      );
      expect(discAfter).toEqual([{ status: 'open', closed_by: null }]);

      // 3. dropExcludedThreadLoops closes both deterministic_thread and llm_extract open loops, leaving manual rows untouched.
      const T_LLM = '17ff900000000003';
      await upsertOpenLoop(engine, {
        sourceId: f.id,
        dedupKey: `thread:${T_LLM}:unanswered_inbound`,
        loopType: 'unanswered_inbound',
        counterpartyEmail: ALICE,
        summary: 'Det loop',
        evidence: [],
        threadId: T_LLM,
        pageSlug: null,
        detector: 'deterministic_thread',
      });
      await upsertOpenLoop(engine, {
        sourceId: f.id,
        dedupKey: `llm:${T_LLM}:commitment:1`,
        loopType: 'commitment_owed_by_me',
        counterpartyEmail: ALICE,
        summary: 'LLM commitment',
        evidence: [],
        threadId: T_LLM,
        pageSlug: null,
        detector: 'llm_extract',
      });
      await upsertOpenLoop(engine, {
        sourceId: f.id,
        dedupKey: `manual:${T_LLM}:1`,
        loopType: 'commitment_owed_by_me',
        counterpartyEmail: ALICE,
        summary: 'Manual commitment',
        evidence: [],
        threadId: T_LLM,
        pageSlug: null,
        detector: 'manual',
      });
      expect(await dropExcludedThreadLoops(engine, f.id, T_LLM)).toBe(2);
      const llmAfter = await engine.executeRaw<{ detector: string; status: string; closed_by: string | null }>(
        'SELECT detector, status, closed_by FROM open_loops WHERE source_id = $1 AND thread_id = $2 ORDER BY detector',
        [f.id, T_LLM],
      );
      expect(llmAfter).toEqual([
        { detector: 'deterministic_thread', status: 'dropped', closed_by: 'excluded_thread' },
        { detector: 'llm_extract', status: 'dropped', closed_by: 'excluded_thread' },
        { detector: 'manual', status: 'open', closed_by: null },
      ]);

      // 4. settleDueGraceHolds forces refetch (never opens from cached hold.spec) when pre-fix page carries DRAFT label,
      //    and keeps the hold queued when refetch returns 'failed' (empty upstream payload).
      const T_GRACE = '17ff900000000004';
      const draftPageSlug = 'emails/2026-10-draft-grace-check';
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.putPage(
        draftPageSlug,
        {
          title: 'Pre-fix draft page',
          type: 'email',
          compiled_truth: 'Draft body',
          frontmatter: { thread_id: T_GRACE, message_id: 'm-draft-rev', labels: ['INBOX', 'DRAFT'] },
        },
        { sourceId: f.id },
      );
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      let refetchedIds: string[] = [];
      const graceState = {
        loop_grace_holds: {
          [T_GRACE]: {
            due_ms: NOW_MS - 1000,
            slug: draftPageSlug,
            rev: 'm-draft-rev',
            spec: {
              loopType: 'unanswered_outbound' as const,
              counterpartyEmail: ALICE,
              summary: 'Fake draft loop',
              evidence: [{ message_id: 'm-draft-rev', quote: 'Draft?' }],
              lastActivityMs: NOW_MS - 4 * DAY,
              openedMs: NOW_MS - 4 * DAY,
            },
          },
        },
      };
      const graceRes = await settleDueGraceHolds({
        engine,
        sourceId: f.id,
        state: graceState as unknown as Parameters<typeof settleDueGraceHolds>[0]['state'],
        log: () => {},
        processed: new Set(),
        now: NOW_MS,
        refetch: async (tid) => { refetchedIds.push(tid); return 'failed'; },
      });
      expect(graceRes).toEqual({ opened: 0, refetched: 1, deferred: 0 });
      expect(refetchedIds).toEqual([T_GRACE]);
      expect(graceState.loop_grace_holds[T_GRACE]).toBeTruthy();

      await disposePersistenceConsumer(engine);
    }
  }), 120_000);

  test('discarding owner reply on promo thread (excludedMessageCount=0, tier=none) removes the reply from its page', async () => withEnv(env, async () => {
    for (const engine of engines) {
      const config = { ...googleConfig, g_account: OWNER, g_services: 'gmail', g_history_days: 30, g_ingest_tiers: true };
      const f = await source(engine, config);
      const cfg = parseGoogleSourceConfig(config, f.dir);
      const T_PROMO = '17ff900000000010';
      let phase: 'with_reply' | 'reply_discarded' = 'with_reply';
      let historyId = '2100';

      const fetchImpl: typeof fetch = (async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/profile')) return json({ emailAddress: OWNER, historyId });
        if (url.includes('/settings/sendAs')) return json({ sendAs: [{ sendAsEmail: OWNER, isPrimary: true }] });
        if (url.includes('/labels')) return json({ labels: [{ id: 'CATEGORY_PROMOTIONS', name: 'CATEGORY_PROMOTIONS' }] });
        if (url.includes('/history')) {
          return json({
            historyId,
            history: phase === 'reply_discarded' ? [{ id: '2105', messagesDeleted: [{ message: { id: '18ff900000000012', threadId: T_PROMO } }] }] : [],
          });
        }
        if (url.includes('/messages?')) {
          return json({ messages: [{ id: '18ff900000000011', threadId: T_PROMO }, { id: '18ff900000000012', threadId: T_PROMO }] });
        }
        if (url.includes(`/threads/${T_PROMO}`)) {
          const messages = [
            rawMsg({ id: '18ff900000000011', threadId: T_PROMO, from: 'deals@promo-shop.example.invalid', to: OWNER, subject: 'Spring Sale', body: 'Big sale this week.', ms: NOW_MS - 3 * DAY, labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'] }),
          ];
          if (phase === 'with_reply') {
            messages.push(rawMsg({ id: '18ff900000000012', threadId: T_PROMO, from: OWNER, to: 'deals@promo-shop.example.invalid', subject: 'Re: Spring Sale', body: 'Can I get a coupon?', ms: NOW_MS - 2 * DAY, labelIds: ['SENT'] }));
          }
          return json({ id: T_PROMO, messages });
        }
        return json({ error: { message: `unexpected: ${url}` } }, 404);
      }) as typeof fetch;

      await runGoogleSync(engine, f.id, cfg, options, withGoogleAccount(fetchImpl, OWNER));
      const beforePages = await engine.executeRaw<{ slug: string }>(
        "SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND frontmatter->>'thread_id' = $2",
        [f.id, T_PROMO],
      );
      expect(beforePages).toHaveLength(1);

      phase = 'reply_discarded';
      historyId = '2110';
      const res2 = await runGoogleSync(engine, f.id, cfg, options, withGoogleAccount(fetchImpl, OWNER));
      expect(res2.status).not.toBe('partial');
      expect(res2.deleted).toBe(0);
      const rewritten = await engine.getPage(beforePages[0]!.slug, { sourceId: f.id });
      expect(rewritten!.compiled_truth).toContain('Big sale this week.');
      expect(rewritten!.compiled_truth).not.toContain('Can I get a coupon?');

      // Permanently deleted closing reply (messagesDeleted -> excludedMessageCount=0) reopens reply_detected loop via runGoogleSync.
      const T_PERM = '17ff900000000020';
      const tPermAsk = NOW_MS - 3 * DAY;
      const tPermReply = NOW_MS - 2 * DAY;
      let permPhase: 'ask' | 'replied' | 'deleted' = 'ask';
      let permHist = '2200';
      const permFetch: typeof fetch = (async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/profile')) return json({ emailAddress: OWNER, historyId: permHist });
        if (url.includes('/settings/sendAs')) return json({ sendAs: [{ sendAsEmail: OWNER, isPrimary: true }] });
        if (url.includes('/labels')) return json({ labels: [{ id: 'INBOX', name: 'INBOX' }] });
        if (url.includes('/history')) {
          return json({
            historyId: permHist,
            history: permPhase === 'ask' ? [] : [{ id: permHist, messagesDeleted: [{ message: { id: '18ff900000000022', threadId: T_PERM } }] }],
          });
        }
        if (url.includes('/messages?')) return json({ messages: [{ id: '18ff900000000021', threadId: T_PERM }] });
        if (url.includes(`/threads/${T_PERM}`)) {
          const msgs = [
            rawMsg({ id: '18ff900000000021', threadId: T_PERM, from: ALICE, to: OWNER, subject: 'Final sign-off', body: 'Can you sign off today?', ms: tPermAsk, labelIds: ['INBOX'] }),
          ];
          if (permPhase === 'replied') {
            msgs.push(rawMsg({ id: '18ff900000000022', threadId: T_PERM, from: OWNER, to: ALICE, subject: 'Re: Final sign-off', body: 'Signed off.', ms: tPermReply, labelIds: ['SENT'] }));
          }
          return json({ id: T_PERM, messages: msgs });
        }
        return json({ error: { message: `unexpected: ${url}` } }, 404);
      }) as typeof fetch;

      const permConfig = { ...googleConfig, g_account: OWNER, g_services: 'gmail', g_history_days: 30 };
      const pf = await source(engine, permConfig);
      const pcfg = parseGoogleSourceConfig(permConfig, pf.dir);
      await runGoogleSync(engine, pf.id, pcfg, options, withGoogleAccount(permFetch, OWNER));
      permPhase = 'replied';
      permHist = '2210';
      await runGoogleSync(engine, pf.id, pcfg, options, withGoogleAccount(permFetch, OWNER));
      expect(await engine.executeRaw<{ status: string; closed_by: string | null }>(
        'SELECT status, closed_by FROM open_loops WHERE source_id = $1 AND thread_id = $2',
        [pf.id, T_PERM],
      )).toEqual([{ status: 'done', closed_by: 'reply_detected' }]);

      permPhase = 'deleted';
      permHist = '2220';
      await runGoogleSync(engine, pf.id, pcfg, options, withGoogleAccount(permFetch, OWNER));
      expect(await engine.executeRaw<{ status: string; closed_by: string | null }>(
        'SELECT status, closed_by FROM open_loops WHERE source_id = $1 AND thread_id = $2',
        [pf.id, T_PERM],
      )).toEqual([{ status: 'open', closed_by: null }]);

      // Direct applyThreadLoopVerdict: trashing then restoring the latest inbound message on a multi-message thread reopens its loop.
      const T_RESTORE = '17ff900000000030';
      const mOut = metaMsg({ id: '18ff900000000031', threadId: T_RESTORE, fromAddress: OWNER, to: [ALICE], subject: 'Sync', bodyText: 'FYI sending notes.', internalDateMs: NOW_MS - 4 * DAY, labelIds: ['SENT'] });
      const mIn = metaMsg({ id: '18ff900000000032', threadId: T_RESTORE, fromAddress: ALICE, to: [OWNER], subject: 'Re: Sync', bodyText: 'Can you confirm the timeline?', internalDateMs: NOW_MS - 3 * DAY, labelIds: ['INBOX'] });
      await applyThreadLoopVerdict(engine, pf.id, { threadId: T_RESTORE, account: OWNER, messages: [mOut, mIn] }, new Set([OWNER]), null, new Date(NOW_MS));
      await applyThreadLoopVerdict(engine, pf.id, { threadId: T_RESTORE, account: OWNER, excludedMessageCount: 1, messages: [mOut] }, new Set([OWNER]), null, new Date(NOW_MS));
      expect(await engine.executeRaw<{ status: string; closed_by: string | null }>(
        'SELECT status, closed_by FROM open_loops WHERE source_id = $1 AND thread_id = $2',
        [pf.id, T_RESTORE],
      )).toEqual([{ status: 'done', closed_by: 'reply_detected' }]);
      await applyThreadLoopVerdict(engine, pf.id, { threadId: T_RESTORE, account: OWNER, messages: [mOut, mIn] }, new Set([OWNER]), null, new Date(NOW_MS));
      expect(await engine.executeRaw<{ status: string; closed_by: string | null }>(
        'SELECT status, closed_by FROM open_loops WHERE source_id = $1 AND thread_id = $2',
        [pf.id, T_RESTORE],
      )).toEqual([{ status: 'open', closed_by: null }]);

      // Stale open loop whose sole evidence was an excluded/discarded DRAFT on a multi-message FYI thread is dropped cleanly,
      // while an open loop whose evidence message is still visible survives.
      const T_ORPHAN = '17ff900000000040';
      const fyiOut = metaMsg({ id: '18ff900000000041', threadId: T_ORPHAN, fromAddress: OWNER, to: [ALICE], subject: 'FYI', bodyText: 'Sharing the deck.', internalDateMs: NOW_MS - 5 * DAY, labelIds: ['SENT'] });
      await upsertOpenLoop(engine, {
        sourceId: pf.id,
        dedupKey: `thread:${T_ORPHAN}:unanswered_outbound`,
        loopType: 'unanswered_outbound',
        counterpartyEmail: ALICE,
        summary: 'Stale draft ask',
        evidence: [{ message_id: '18ff900000000042', quote: 'Unsent draft question?' }],
        threadId: T_ORPHAN,
        pageSlug: null,
        detector: 'deterministic_thread',
        lastActivityAt: new Date(NOW_MS - 4 * DAY).toISOString(),
        openedAt: new Date(NOW_MS - 4 * DAY).toISOString(),
      });
      await applyThreadLoopVerdict(engine, pf.id, { threadId: T_ORPHAN, account: OWNER, excludedMessageCount: 1, messages: [fyiOut] }, new Set([OWNER]), null, new Date(NOW_MS));
      expect(await engine.executeRaw<{ status: string; closed_by: string | null }>(
        'SELECT status, closed_by FROM open_loops WHERE source_id = $1 AND thread_id = $2',
        [pf.id, T_ORPHAN],
      )).toEqual([{ status: 'dropped', closed_by: 'excluded_thread' }]);

      // Sibling check: open loop whose evidence message IS still visible is NOT dropped when an excluded draft is stripped.
      const T_KEEP = '17ff900000000045';
      const keepVisible = metaMsg({ id: '18ff900000000046', threadId: T_KEEP, fromAddress: OWNER, to: [ALICE], subject: 'Keep FYI', bodyText: 'Sharing deck.', internalDateMs: NOW_MS - 5 * DAY, labelIds: ['SENT'] });
      await upsertOpenLoop(engine, {
        sourceId: pf.id,
        dedupKey: `thread:${T_KEEP}:unanswered_outbound`,
        loopType: 'unanswered_outbound',
        counterpartyEmail: ALICE,
        summary: 'Visible evidence loop',
        evidence: [{ message_id: keepVisible.id, quote: 'Sharing deck.' }],
        threadId: T_KEEP,
        pageSlug: null,
        detector: 'deterministic_thread',
        lastActivityAt: new Date(NOW_MS - 5 * DAY).toISOString(),
        openedAt: new Date(NOW_MS - 5 * DAY).toISOString(),
      });
      await applyThreadLoopVerdict(engine, pf.id, { threadId: T_KEEP, account: OWNER, excludedMessageCount: 1, messages: [keepVisible] }, new Set([OWNER]), null, new Date(NOW_MS));
      expect(await engine.executeRaw<{ status: string; closed_by: string | null }>(
        'SELECT status, closed_by FROM open_loops WHERE source_id = $1 AND thread_id = $2',
        [pf.id, T_KEEP],
      )).toEqual([{ status: 'open', closed_by: null }]);

      // Orphaned draft-backed loop MUST still be dropped when a newer visible message is held in grace (verdict.held).
      const T_HELD = '17ff900000000050';
      const freshIn = metaMsg({ id: '18ff900000000051', threadId: T_HELD, fromAddress: ALICE, to: [OWNER], subject: 'Fresh ask', bodyText: 'Quick question?', internalDateMs: NOW_MS - 2 * 3_600_000, labelIds: ['INBOX'] });
      await upsertOpenLoop(engine, {
        sourceId: pf.id,
        dedupKey: `thread:${T_HELD}:unanswered_inbound`,
        loopType: 'unanswered_inbound',
        counterpartyEmail: ALICE,
        summary: 'Orphaned draft loop under grace hold',
        evidence: [{ message_id: '18ff900000000052', quote: 'Old trashed message?' }],
        threadId: T_HELD,
        pageSlug: null,
        detector: 'deterministic_thread',
        lastActivityAt: new Date(NOW_MS - 4 * DAY).toISOString(),
        openedAt: new Date(NOW_MS - 4 * DAY).toISOString(),
      });
      const heldVerdict = await applyThreadLoopVerdict(engine, pf.id, { threadId: T_HELD, account: OWNER, excludedMessageCount: 1, messages: [freshIn] }, new Set([OWNER]), null, new Date(NOW_MS));
      expect(heldVerdict.held?.spec.loopType).toBe('unanswered_inbound');
      expect(await engine.executeRaw<{ status: string; closed_by: string | null }>(
        'SELECT status, closed_by FROM open_loops WHERE source_id = $1 AND thread_id = $2',
        [pf.id, T_HELD],
      )).toEqual([{ status: 'dropped', closed_by: 'excluded_thread' }]);

      // Partial Trash restore (T1 < T2): thread dropped via excluded_thread at T2 reopens when only earlier m1 (T1) is restored.
      const T_PARTIAL = '17ff900000000060';
      const pM1 = metaMsg({ id: '18ff900000000061', threadId: T_PARTIAL, fromAddress: ALICE, to: [OWNER], subject: 'Contract', bodyText: 'Can you review v1?', internalDateMs: NOW_MS - 6 * DAY, labelIds: ['INBOX'] });
      await upsertOpenLoop(engine, {
        sourceId: pf.id,
        dedupKey: `thread:${T_PARTIAL}:unanswered_inbound`,
        loopType: 'unanswered_inbound',
        counterpartyEmail: ALICE,
        summary: 'Review v2',
        evidence: [{ message_id: '18ff900000000062', quote: 'Can you review v2?' }],
        threadId: T_PARTIAL,
        pageSlug: null,
        detector: 'deterministic_thread',
        lastActivityAt: new Date(NOW_MS - 2 * DAY).toISOString(),
        openedAt: new Date(NOW_MS - 6 * DAY).toISOString(),
      });
      await engine.executeRaw(
        `UPDATE open_loops SET status = 'dropped', closed_by = 'excluded_thread', closed_at = now(), last_activity_at = last_activity_at - interval '1 millisecond'
          WHERE source_id = $1 AND thread_id = $2`,
        [pf.id, T_PARTIAL],
      );
      await applyThreadLoopVerdict(engine, pf.id, { threadId: T_PARTIAL, account: OWNER, messages: [pM1] }, new Set([OWNER]), null, new Date(NOW_MS), undefined, { allowReplyReopen: true });
      expect(await engine.executeRaw<{ status: string; closed_by: string | null }>(
        'SELECT status, closed_by FROM open_loops WHERE source_id = $1 AND thread_id = $2',
        [pf.id, T_PARTIAL],
      )).toEqual([{ status: 'open', closed_by: null }]);

      // Multi-message thread LLM loop reconciliation + zero-cost Trash restore reopen (respecting mute & tier boundaries).
      const T_LLM = '17ff900000000070';
      const llmM1 = metaMsg({ id: '18ff900000000071', threadId: T_LLM, fromAddress: ALICE, to: [OWNER], subject: 'Q4 Plan', bodyText: 'I will send the Q4 budget spreadsheet by Friday.', internalDateMs: NOW_MS - 5 * DAY, labelIds: ['INBOX'] });
      const llmM2 = metaMsg({ id: '18ff900000000072', threadId: T_LLM, fromAddress: ALICE, to: [OWNER], subject: 'Re: Q4 Plan', bodyText: 'Also I will draft the board memo tonight.', internalDateMs: NOW_MS - 2 * DAY, labelIds: ['INBOX'] });
      await upsertOpenLoop(engine, {
        sourceId: pf.id,
        dedupKey: `llm:${T_LLM}:budget`,
        loopType: 'commitment_owed_to_me',
        counterpartyEmail: ALICE,
        summary: 'Send Q4 budget spreadsheet',
        evidence: [{ message_id: llmM1.id, quote: 'I will send the Q4 budget spreadsheet by Friday.' }],
        threadId: T_LLM,
        pageSlug: null,
        detector: 'llm_extract',
        lastActivityAt: new Date(llmM2.internalDateMs).toISOString(),
        openedAt: new Date(llmM1.internalDateMs).toISOString(),
      });
      await upsertOpenLoop(engine, {
        sourceId: pf.id,
        dedupKey: `llm:${T_LLM}:memo`,
        loopType: 'commitment_owed_to_me',
        counterpartyEmail: ALICE,
        summary: 'Draft board memo',
        evidence: [{ message_id: llmM2.id, quote: 'Also I will draft the board memo tonight.' }],
        threadId: T_LLM,
        pageSlug: null,
        detector: 'llm_extract',
        lastActivityAt: new Date(llmM2.internalDateMs).toISOString(),
        openedAt: new Date(llmM2.internalDateMs).toISOString(),
      });
      // When m2 is trashed/excluded, m2's LLM loop is dropped and m1's surviving LLM loop is clamped to m1's timestamp.
      await applyThreadLoopVerdict(engine, pf.id, { threadId: T_LLM, account: OWNER, excludedMessageCount: 1, messages: [llmM1] }, new Set([OWNER]), null, new Date(NOW_MS), undefined, { allowReplyReopen: true, allowLlmReopen: true });
      const afterExcludeLlm = await engine.executeRaw<{ dedup_key: string; status: string; closed_by: string | null; last_activity_at: Date | string }>(
        "SELECT dedup_key, status, closed_by, last_activity_at FROM open_loops WHERE source_id = $1 AND thread_id = $2 AND detector = 'llm_extract' ORDER BY dedup_key",
        [pf.id, T_LLM],
      );
      expect(afterExcludeLlm.map((r) => ({ dedup_key: r.dedup_key, status: r.status, closed_by: r.closed_by }))).toEqual([
        { dedup_key: `llm:${T_LLM}:budget`, status: 'open', closed_by: null },
        { dedup_key: `llm:${T_LLM}:memo`, status: 'dropped', closed_by: 'excluded_thread' },
      ]);
      expect(new Date(afterExcludeLlm[0].last_activity_at).getTime()).toBe(llmM1.internalDateMs);

      // Restoring m2 on a non-full (private) tier must NOT reopen its dropped LLM loop.
      await applyThreadLoopVerdict(engine, pf.id, { threadId: T_LLM, account: OWNER, messages: [llmM1, llmM2] }, new Set([OWNER]), null, new Date(NOW_MS), undefined, { allowReplyReopen: true, allowLlmReopen: false });
      expect(await engine.executeRaw<{ status: string }>(
        'SELECT status FROM open_loops WHERE source_id = $1 AND dedup_key = $2',
        [pf.id, `llm:${T_LLM}:memo`],
      )).toEqual([{ status: 'dropped' }]);

      // Restoring m2 on a full tier (even with bodyTruncated: true) reopens its dropped LLM loop cleanly at zero LLM cost.
      await applyThreadLoopVerdict(engine, pf.id, { threadId: T_LLM, account: OWNER, messages: [llmM1, { ...llmM2, bodyTruncated: true }] }, new Set([OWNER]), 'emails/2026-04-q4-plan', new Date(NOW_MS), undefined, { allowReplyReopen: true, allowLlmReopen: true });
      expect(await engine.executeRaw<{ status: string; closed_by: string | null; page_slug: string | null }>(
        'SELECT status, closed_by, page_slug FROM open_loops WHERE source_id = $1 AND dedup_key = $2',
        [pf.id, `llm:${T_LLM}:memo`],
      )).toEqual([{ status: 'open', closed_by: null, page_slug: 'emails/2026-04-q4-plan' }]);

      // Excluded middle message [m1@T1, m2(excluded)@T2, m3@T3] where last_activity_at === newestVisibleIso (T3):
      // drops m2's LLM loop while keeping m1's rendered/subject-matched LLM loop open.
      const T_MID = '17ff900000000080';
      const midM1 = metaMsg({ id: '18ff900000000081', threadId: T_MID, fromAddress: ALICE, to: [OWNER], subject: 'Hiring Roadmap', bodyText: 'I will share the engineering rubric tomorrow.', internalDateMs: NOW_MS - 6 * DAY, labelIds: ['INBOX'] });
      const midM3 = metaMsg({ id: '18ff900000000083', threadId: T_MID, fromAddress: ALICE, to: [OWNER], subject: 'Re: Hiring Roadmap', bodyText: 'Following up on schedule.', internalDateMs: NOW_MS - 2 * DAY, labelIds: ['INBOX'] });
      await upsertOpenLoop(engine, {
        sourceId: pf.id,
        dedupKey: `llm:${T_MID}:rubric`,
        loopType: 'commitment_owed_to_me',
        counterpartyEmail: ALICE,
        summary: 'Share engineering rubric',
        evidence: [{ message_id: midM1.id, quote: 'I will share the engineering rubric tomorrow.' }],
        threadId: T_MID,
        pageSlug: null,
        detector: 'llm_extract',
        lastActivityAt: new Date(midM3.internalDateMs).toISOString(),
        openedAt: new Date(midM1.internalDateMs).toISOString(),
      });
      await upsertOpenLoop(engine, {
        sourceId: pf.id,
        dedupKey: `llm:${T_MID}:middle-draft`,
        loopType: 'commitment_owed_to_me',
        counterpartyEmail: ALICE,
        summary: 'Excluded middle draft commitment',
        evidence: [{ message_id: '18ff900000000082', quote: 'Secret unsent middle draft promise.' }],
        threadId: T_MID,
        pageSlug: null,
        detector: 'llm_extract',
        lastActivityAt: new Date(midM3.internalDateMs).toISOString(),
        openedAt: new Date(NOW_MS - 4 * DAY).toISOString(),
      });
      await applyThreadLoopVerdict(engine, pf.id, { threadId: T_MID, account: OWNER, excludedMessageCount: 1, messages: [midM1, midM3] }, new Set([OWNER]), null, new Date(NOW_MS), undefined, { allowReplyReopen: true, allowLlmReopen: true });
      expect(await engine.executeRaw<{ dedup_key: string; status: string; closed_by: string | null }>(
        "SELECT dedup_key, status, closed_by FROM open_loops WHERE source_id = $1 AND thread_id = $2 AND detector = 'llm_extract' ORDER BY dedup_key",
        [pf.id, T_MID],
      )).toEqual([
        { dedup_key: `llm:${T_MID}:middle-draft`, status: 'dropped', closed_by: 'excluded_thread' },
        { dedup_key: `llm:${T_MID}:rubric`, status: 'open', closed_by: null },
      ]);

      // Open deterministic loop bumped to T2 by a later-excluded draft clamps last_activity_at back down to T1.
      const T_CLAMP = '17ff900000000090';
      const clampM1 = metaMsg({ id: '18ff900000000091', threadId: T_CLAMP, fromAddress: OWNER, to: [ALICE], subject: 'Contract?', bodyText: 'Did you sign the agreement?', internalDateMs: NOW_MS - 6 * DAY, labelIds: ['SENT'] });
      await upsertOpenLoop(engine, {
        sourceId: pf.id,
        dedupKey: `thread:${T_CLAMP}:unanswered_outbound`,
        loopType: 'unanswered_outbound',
        counterpartyEmail: ALICE,
        summary: 'Draft bumped',
        evidence: [{ message_id: '18ff900000000092', quote: 'Unsent bump?' }],
        threadId: T_CLAMP,
        pageSlug: null,
        detector: 'deterministic_thread',
        lastActivityAt: new Date(NOW_MS - 1 * DAY).toISOString(),
        openedAt: new Date(clampM1.internalDateMs).toISOString(),
      });
      await applyThreadLoopVerdict(engine, pf.id, { threadId: T_CLAMP, account: OWNER, excludedMessageCount: 1, messages: [clampM1] }, new Set([OWNER]), null, new Date(NOW_MS), undefined, { allowReplyReopen: true });
      const clampedRow = await engine.executeRaw<{ status: string; last_activity_at: Date | string }>(
        "SELECT status, last_activity_at FROM open_loops WHERE source_id = $1 AND thread_id = $2 AND detector = 'deterministic_thread'",
        [pf.id, T_CLAMP],
      );
      expect(clampedRow).toHaveLength(1);
      expect(clampedRow[0].status).toBe('open');
      expect(new Date(clampedRow[0].last_activity_at).getTime()).toBe(clampM1.internalDateMs);

      // runLoopsExtract refuses pre-fix stored pages carrying DRAFT/TRASH/SPAM labels before calling the LLM.
      await engine.setConfig('loops.extraction_enabled', 'true');
      const stalePreFixSlug = 'email/2026-04-stale-pre-fix-draft';
      const staleMsgIdSlug = 'email/2026-04-stale-msgid-page';
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.putPage(stalePreFixSlug, {
        title: 'Stale pre-fix draft page',
        type: 'email',
        compiled_truth: 'Unsent draft body that must never reach LLM.',
        frontmatter: {
          thread_id: '17ff900000000095',
          date: new Date(NOW_MS - 2 * DAY).toISOString(),
          from: ALICE,
          labels: ['INBOX', 'SENT', 'DRAFT'],
          message_ids: ['18ff900000000095', '18ff900000000096'],
        },
      }, { sourceId: pf.id });
      await engine.putPage(staleMsgIdSlug, {
        title: 'Stale message_ids page',
        type: 'email',
        compiled_truth: 'Contains a later-trashed message body.',
        frontmatter: {
          thread_id: '17ff900000000097',
          date: new Date(NOW_MS - 2 * DAY).toISOString(),
          from: ALICE,
          labels: ['INBOX'],
          message_ids: ['18ff900000000097', '18ff900000000098'],
        },
      }, { sourceId: pf.id });
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      const extractRes = await runLoopsExtract(engine, { slug: stalePreFixSlug, sourceId: pf.id, threadId: '17ff900000000095' });
      expect(extractRes).toEqual({ status: 'skipped', reason: 'excluded_gmail_label', commitments: 0, decisions: 0, loop_ids: [] });

      // runLoopsCatchup settles permanently-deleted (404) stale DRAFT pages so cu.done converges,
      // and overwrites any cached/future grace hold with a due no-spec re-render hold without enqueueing loops_extract.
      const catchupLogs: string[] = [];
      const cuState = {
        loop_grace_holds: {
          '17ff900000000097': {
            due_ms: NOW_MS + DAY,
            slug: staleMsgIdSlug,
            rev: '18ff900000000098',
            spec: {
              loopType: 'unanswered_inbound',
              counterpartyEmail: ALICE,
              summary: 'Stale cached grace spec',
              evidence: [{ message_id: '18ff900000000098', quote: 'Trashed body' }],
              lastActivityMs: NOW_MS - 2 * DAY,
              openedMs: NOW_MS - 2 * DAY,
            },
          },
        },
      } as unknown as Parameters<typeof runLoopsCatchup>[0]['state'];
      __setChatTransportForTests(async () => {
        throw new Error('unexpected chat call');
      });
      try {
        await runLoopsCatchup({
          engine,
          sourceId: pf.id,
          state: cuState,
          myAddresses: new Set([OWNER]),
          inFlight: new Set(),
          log: (m) => catchupLogs.push(m),
          now: NOW_MS,
          fetchThread: async (tid) => {
            if (tid === '17ff900000000097') {
              return {
                threadId: tid,
                account: OWNER,
                excludedMessageCount: 1,
                messages: [metaMsg({ id: '18ff900000000097', threadId: tid, fromAddress: ALICE, to: [OWNER], subject: 'Hi', bodyText: 'Hello?', internalDateMs: NOW_MS - 2 * DAY, labelIds: ['INBOX'] })],
              };
            }
            return null;
          },
        });
      } finally {
        __setChatTransportForTests(null);
      }
      // 404 stale DRAFT page (17ff900000000095) settled cleanly instead of stalling cu.done;
      // live stale page (17ff900000000097) overwrote its stale future/spec hold with a due no-spec re-render hold.
      expect(cuState.loop_grace_holds?.['17ff900000000095']).toBeUndefined();
      expect(cuState.loop_grace_holds?.['17ff900000000097']).toEqual({ due_ms: NOW_MS, slug: staleMsgIdSlug, rev: null, spec: null });
      expect(catchupLogs.some((l) => l.includes('queued re-render for next sweep'))).toBe(true);
      const enqueuedStale = await engine.executeRaw<{ idempotency_key: string }>(
        'SELECT idempotency_key FROM minion_jobs WHERE idempotency_key LIKE $1 OR idempotency_key LIKE $2',
        [`%${stalePreFixSlug}%`, `%${staleMsgIdSlug}%`],
      );
      expect(enqueuedStale).toEqual([]);

      // Moving slug on re-sync (when earliest pre-fix unsent DRAFT is stripped or earliest message is purged)
      // deletes the stale old-slug page so only the new clean slug remains live.
      const T_MOVE = '17ff900000000099';
      const oldSlug = 'emails/2026-04-01-old-draft-subject-17ff9000';
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.putPage(oldSlug, {
        title: 'Old draft subject',
        type: 'email',
        compiled_truth: 'Stale pre-fix draft + real follow-up.',
        frontmatter: {
          thread_id: T_MOVE,
          date: new Date(NOW_MS - 2 * DAY).toISOString(),
          from: ALICE,
          visibility: 'private',
          labels: ['INBOX', 'DRAFT'],
          message_ids: ['18ff90000000009a', '18ff90000000009b'],
        },
      }, { sourceId: pf.id });
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      await upsertOpenLoop(engine, {
        sourceId: pf.id,
        dedupKey: `manual:${T_MOVE}:keep`,
        loopType: 'commitment_owed_to_me',
        counterpartyEmail: ALICE,
        summary: 'Manual loop that must repoint on slug move',
        evidence: [{ page_slug: oldSlug, quote: 'Can we meet next week?' }],
        threadId: T_MOVE,
        pageSlug: oldSlug,
        detector: 'manual',
        lastActivityAt: new Date(NOW_MS - 2 * DAY).toISOString(),
        openedAt: new Date(NOW_MS - 2 * DAY).toISOString(),
      });
      const moveFetch: typeof fetch = (async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/profile')) return json({ emailAddress: OWNER, historyId: '2300' });
        if (url.includes('/settings/sendAs')) return json({ sendAs: [{ sendAsEmail: OWNER, isPrimary: true }] });
        if (url.includes('/labels')) return json({ labels: [{ id: 'INBOX', name: 'INBOX' }] });
        if (url.includes('/history')) return json({ historyId: '2300', history: [{ id: '2300', messagesAdded: [{ message: { id: '18ff90000000009b', threadId: T_MOVE } }] }] });
        if (url.includes(`/threads/${T_MOVE}`)) {
          return json({
            id: T_MOVE,
            messages: [
              rawMsg({ id: '18ff90000000009a', threadId: T_MOVE, from: OWNER, to: ALICE, subject: 'Old draft subject', body: 'Unsent draft.', ms: NOW_MS - 10 * DAY, labelIds: ['DRAFT'] }),
              rawMsg({ id: '18ff90000000009b', threadId: T_MOVE, from: ALICE, to: OWNER, subject: 'Real live subject', body: 'Can we meet next week?', ms: NOW_MS - 2 * DAY, labelIds: ['INBOX'] }),
            ],
          });
        }
        return json({ error: { message: `unexpected: ${url}` } }, 404);
      }) as typeof fetch;
      await runGoogleSync(engine, pf.id, pcfg, options, withGoogleAccount(moveFetch, OWNER));
      const movePages = await engine.executeRaw<{ slug: string; visibility: string | null }>(
        "SELECT slug, frontmatter->>'visibility' AS visibility FROM pages WHERE source_id = $1 AND type = 'email' AND deleted_at IS NULL AND frontmatter @> jsonb_build_object('thread_id', $2::text)",
        [pf.id, T_MOVE],
      );
      expect(movePages).toHaveLength(1);
      expect(movePages[0].slug).not.toBe(oldSlug);
      expect(movePages[0].visibility).toBe('private');
      expect(await engine.executeRaw<{ page_slug: string | null; status: string }>(
        "SELECT page_slug, status FROM open_loops WHERE source_id = $1 AND dedup_key = $2",
        [pf.id, `manual:${T_MOVE}:keep`],
      )).toEqual([{ page_slug: movePages[0].slug, status: 'open' }]);

      await disposePersistenceConsumer(engine);
    }
  }), 120_000);
});