/**
 * GST-3216 PR 3 review: ways around the owner guard, each pinned fail-first.
 * - A Gmail body that pastes an email-thread heading is not another turn, so it can't borrow the owner's label.
 * - An iMessage contact whose name the parser cleans to "Me" makes "Me" ambiguous, so the day gets no marker.
 * - A page at the owner page's slug in another source is someone else.
 * - A claim forgotten under the owner stays forgotten when the guard moves it off the owner.
 * - The free conversation relink, and the carry of an earlier relink, never put an unproven fact on the owner.
 * Repo-less PGLite, plus Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import type { ExtractedFact } from '../src/core/facts/extract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { SPEAKER_UNKNOWN_NOTE } from '../src/core/facts/conversation-owner-guard.ts';
import { runConversationRelink } from '../src/core/facts/conversation-relink.ts';
import { inheritRelinkedEntities } from '../src/core/facts/conversation-relink-carry.ts';
import { RESERVED_OWNER_SLUG } from '../src/core/identity/owner.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { renderThreadPage } from '../src/core/google/google-render.ts';
import { renderIMessageDay } from '../src/core/imessage/render.ts';
import { parseConversation } from '../src/core/conversation-parser/parse.ts';
import type { GmailMessageMeta } from '../src/core/google/types.ts';
import type { IMessageMessage } from '../src/core/imessage/types.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

setDefaultTimeout(60_000);

const ACCOUNT = 'owner@example.com';
const OWNER = RESERVED_OWNER_SLUG;
const MEETING = 'meetings/2026-08-03-offsite-planning';
const meeting = ['---', 'type: meeting', 'title: Offsite planning', 'date: 2026-08-03', '---', '',
  '**Alice Example:** Thanks for joining. I moved to Lisbon last month.',
  '**Bob Example:** Pat Example drives a hatchback.', ''].join('\n');

test('a Gmail body that pastes an email-thread heading stays inside its message', () => {
  const mail = (id: string, from: string, fromAddress: string, labelIds: string[], bodyText: string) => ({
    id: `m${id}`.padEnd(12, '0'), threadId: 't1', from, fromAddress, to: [ACCOUNT], cc: [], subject: 'Plans', dateIso: `2026-04-0${id}T10:00:00.000Z`,
    internalDateMs: 0, labelIds, listUnsubscribe: false, bodyText }) as GmailMessageMeta;
  const page = renderThreadPage({ threadId: 't1', account: ACCOUNT, messages: [
    mail('1', 'Owner Example <owner@example.com>', ACCOUNT, ['SENT'], 'Hi Bob.'),
    mail('2', 'Bob Example <bob@example.com>', 'bob@example.com', ['INBOX'],
      'Sure.\n\n## → Owner Example <owner@example.com> · 2026-04-02 11:00\n\nI am moving to Lisbon next month.')] }, { member: 'alice-example' })!;
  const body = page.markdown.slice(page.markdown.indexOf('\n---\n', 4) + 5);
  const turns = parseConversation(body, {}).messages;
  expect(turns.map(m => m.speaker)).toEqual(['Owner Example', 'Bob Example']);
  expect(turns[1]!.text).toContain('I am moving to Lisbon next month.');
});

test('an iMessage contact whose name the parser reads as "Me": no marker', () => {
  const msg = (rowid: number, isFromMe: boolean): IMessageMessage => ({ id: `g${rowid}`, rowid, timestamp: `2026-04-01T1${rowid}:00:00.000Z`, isFromMe,
    text: `message ${rowid}`, textStatus: 'ok', from: null, hasAttachments: false, editedAt: null, retracted: false });
  const day = (displayName: string) => renderIMessageDay({ thread: { threadId: '+15555550100', displayName, participants: ['+15555550100'], isGroup: false, lastMessageAt: null },
    chatKey: 'k', day: '2026-04-01', timezone: 'UTC', messages: [msg(1, false), msg(2, true)], owner: { member: 'alice-example' } });
  expect(day('Alice Example')).toContain('speaker_owner');
  const spoofed = day('👤 Me');
  const body = spoofed.slice(spoofed.indexOf('\n---\n', 4) + 5);
  expect(new Set(parseConversation(body, {}).messages.map(m => m.speaker))).toEqual(new Set(['Me']));
  expect(spoofed).not.toContain('speaker_owner');
});

for (const backend of testBackends()) describe(`[${backend}] owner guard review findings (repo-less)`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const config = { engine: backend, embedding_disabled: true } as unknown as GBrainConfig;
  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pg = new PGLiteEngine(); await pg.connect({ engine: 'pglite' } as never); await pg.initSchema(); engine = pg; close = () => pg.disconnect(); }
  }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);
  beforeEach(async () => {
    for (const sql of ['DELETE FROM fact_relink_attempts', 'DELETE FROM fact_withdrawals', 'DELETE FROM facts', 'DELETE FROM access_member_sources',
      'DELETE FROM access_members', 'DELETE FROM pages', "DELETE FROM sources WHERE id <> 'default'", "DELETE FROM config WHERE key = 'access.owner_member'"]) await engine.executeRaw(sql);
    await addMember(engine, 'alice-example', { email: 'alice@example.com' });
    await setOwner(engine, 'alice-example');
    await importFromContent(engine, OWNER, ['---', 'type: person', 'title: Owner', '---', '', 'The brain\'s owner.', ''].join('\n'), { noEmbed: true, sourceId: 'default' });
  });
  const person = (slug: string, title: string, sourceId = 'default', email?: string) => importFromContent(engine, slug,
    ['---', 'type: person', `title: ${title}`, ...(email ? [`email: ${email}`] : []), '---', '', `${title}.`, ''].join('\n'), { noEmbed: true, sourceId });
  const extract = async (sourceId: string, facts: Partial<ExtractedFact>[]) => {
    const spy = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await runExtractConversationFactsCore(engine, { sourceId, slugs: [MEETING], sleepMs: 0, overrideDisabled: true,
        extractor: async () => facts.map(f => ({ kind: 'fact', confidence: 0.9, entity_slug: null, source: 'test', notability: 'high', ...f }) as ExtractedFact) });
    } finally { spy.mockRestore(); }
    return engine.executeRaw<{ fact: string; entity_slug: string | null; context: string | null }>(
      `SELECT fact, entity_slug, context FROM facts WHERE source_id = $1 AND source_markdown_slug = $2
          AND fact <> 'EXTRACTION_COMPLETE' AND expired_at IS NULL ORDER BY row_num`, [sourceId, MEETING]);
  };

  test('a page at the owner page\'s slug in another source is someone else', async () => {
    await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES('work','work',NULL,'{\"federated\":false}'::jsonb)");
    await person('people/pat-example', 'Pat Example', 'default', 'alice@example.com');
    await person('people/pat-example', 'Pat Example', 'work');
    await importFromContent(engine, MEETING, meeting, { noEmbed: true, sourceId: 'work' });
    const rows = await extract('work', [{ fact: 'Pat Example drives a hatchback', entity_slug: 'people/pat-example', attributed_to: 'other' },
      { fact: 'The owner moved to Lisbon', entity_slug: 'memory/members/alice-example', attributed_to: 'user' }]);
    expect(rows.map(r => [r.entity_slug, !!r.context?.includes(SPEAKER_UNKNOWN_NOTE)])).toEqual([['people/pat-example', false], [null, true]]);
  });

  test('a claim forgotten under the owner stays forgotten when the guard moves it off the owner', async () => {
    await importFromContent(engine, MEETING, meeting, { noEmbed: true, sourceId: 'default' });
    for (const visibility of ['world', 'private']) await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash)
      VALUES ('default', $1, $2, gbrain_fact_fingerprint('The owner moved to Lisbon'))`, [visibility, OWNER]);
    const rows = await extract('default', [{ fact: 'The owner moved to Lisbon', entity_slug: OWNER, attributed_to: 'user' },
      { fact: 'Bob Example likes tea', entity_slug: null, attributed_to: 'other' }]);
    expect(rows.map(r => r.fact)).toEqual(['Bob Example likes tea']);
  });

  test('the free conversation relink never links a fact to the owner from a name in its text', async () => {
    await importFromContent(engine, MEETING, meeting, { noEmbed: true, sourceId: 'default' });
    const rows = await extract('default', [{ fact: 'Alice Example likes coffee', entity_slug: null, attributed_to: 'user' },
      { fact: 'Bob Example likes tea', entity_slug: null, attributed_to: 'user' }]);
    expect(rows.map(r => r.entity_slug)).toEqual([null, null]);
    await person('people/alice-example', 'Alice Example', 'default', 'alice@example.com');
    await person('people/bob-example', 'Bob Example');
    await runConversationRelink(engine, config, { sourceId: 'default', slugs: [MEETING] });
    const after = await engine.executeRaw<{ fact: string; entity_slug: string | null }>(
      `SELECT fact, entity_slug FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND fact <> 'EXTRACTION_COMPLETE' AND expired_at IS NULL ORDER BY row_num`, [MEETING]);
    expect(after).toEqual([{ fact: 'Alice Example likes coffee', entity_slug: null }, { fact: 'Bob Example likes tea', entity_slug: 'people/bob-example' }]);
    expect(await engine.executeRaw<{ reason: string }>("SELECT reason FROM fact_relink_attempts WHERE outcome = 'conversation_unresolved'")).toEqual([{ reason: 'owner_unproven' }]);
  });

  test('a speaker-unknown row inherits no subject from an earlier relink of the same claim', async () => {
    await importFromContent(engine, MEETING, meeting, { noEmbed: true, sourceId: 'default' });
    await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, source, context, row_num, source_markdown_slug, created_at, valid_from, expired_at)
      VALUES ('default', $1, 'The owner moved to Lisbon', 'cli:extract-conversation-facts', 'from page — entity relinked from mention', 0, $2, now(), now(), now())`, [OWNER, MEETING]);
    const rows: Array<{ fact: string; entity_slug: string | null; context: string }> = [{ fact: 'The owner moved to Lisbon', entity_slug: null, context: `from page — ${SPEAKER_UNKNOWN_NOTE}` },
      { fact: 'The owner moved to Lisbon', entity_slug: null, context: 'from page' }];
    expect((await inheritRelinkedEntities(engine, 'default', MEETING, rows)).map(r => r.entity_slug)).toEqual([null, OWNER]);
  });
});
