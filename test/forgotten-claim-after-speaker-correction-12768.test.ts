/**
 * #12768, #12725: a claim filed on the owner from another agent's words, which the owner then forgot, stays forgotten when
 * the archive corrects the day's speakers and facts are extracted again. In the archive's source the owner has no page, so
 * the claim sat on the owner's member page (memory/members/<id>); a withdrawal there does not reach a claim without a
 * subject or under a name with no page, which is what the corrected day gives. A claim nobody forgot is still saved, and
 * so are the same words in another conversation. PGLite, and Postgres with DATABASE_URL; synthetic sessions only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import type { ExtractedFact } from '../src/core/facts/extract.ts';
import { recordFactWithdrawal } from '../src/core/facts/withdrawal.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { fileReader } from '../src/core/transcripts/archive-readers.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages, conversation, staticReader, type Turn } from './helpers/transcript-archive.ts';

setDefaultTimeout(120_000);
const DAY = '2026-03-02', at = (i: number) => `${DAY}T10:0${i}:00.000Z`, RUN = new Date('2026-03-03T12:00:00Z');
const TEAMMATE = 'Another Claude session sent a message:\n<teammate-message teammate_id="tester">\nI have a red bike. I like the green theme.\n</teammate-message>';
const OWNER = 'memory/members/alice-example';

for (const backend of testBackends()) describe(`[${backend}] a forgotten claim and a corrected day`, () => {
  let engine: BrainEngine, close: () => Promise<void>, dir: string;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gb-forgotten-day-'));
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pg = new PGLiteEngine(); await pg.connect({ engine: 'pglite' } as never); await pg.initSchema(); engine = pg; close = () => pg.disconnect(); }
  });
  afterAll(async () => { await close?.(); rmSync(dir, { recursive: true, force: true }); });
  beforeEach(async () => {
    for (const sql of ['DELETE FROM facts', 'DELETE FROM fact_withdrawals', 'DELETE FROM pages', 'DELETE FROM access_member_sources', 'DELETE FROM access_members', "DELETE FROM config WHERE key LIKE 'transcripts.archive.%' OR key IN ('access.owner_member', 'brain.audience')"]) await engine.executeRaw(sql);
    await addMember(engine, 'alice-example', { name: 'Alice Example', email: 'alice@example.com' });
    await setOwner(engine, 'alice-example');
    await engine.setConfig('brain.audience', 'personal');
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
  });

  const extract = async (slug: string, entity: string | null, by: string) => {
    await runExtractConversationFactsCore(engine, { sourceId: 'conversations', slugs: [slug], sleepMs: 0, overrideDisabled: true, extractor: async () =>
      ['Has a red bike', 'Likes the green theme'].map(fact => ({ fact, kind: 'preference', confidence: 0.9, entity_slug: entity, attributed_to: by, source: 'test', notability: 'high' }) as unknown as ExtractedFact) });
    return engine.executeRaw<{ id: number; fact: string; entity_slug: string | null }>("SELECT id, fact, entity_slug FROM facts WHERE source_markdown_slug = $1 AND fact <> 'EXTRACTION_COMPLETE' AND expired_at IS NULL ORDER BY fact", [slug]);
  };

  const run = async (reader: ReturnType<typeof staticReader>) => expect((await runTranscriptArchive(engine, { mode: 'run', readers: [reader], now: RUN })).written).toBe(1);
  const file = (root: string, format: 'claude-code' | 'codex', name: string, lines: unknown[]) => {
    mkdirSync(join(dir, root, 'x'), { recursive: true });
    writeFileSync(join(dir, root, 'x', name), lines.map(l => JSON.stringify(l)).join('\n') + '\n');
    return fileReader({ root: join(dir, root), format, extension: '.jsonl' });
  };
  /** The day as an earlier release saved it: every user turn the owner's. */
  const earlier = (harness: 'claude-code' | 'codex', key: string, turns: Turn[]) => {
    const saved = conversation(harness, key, turns);
    return staticReader(harness, [{ ...saved, session: { ...saved.session, meta: { ...saved.session.meta, ownerBasis: 'session_user' as const } } }]);
  };
  const lead: Turn[] = [['user', at(0), 'Please split this between two helpers.'], ['user', at(1), TEAMMATE], ['assistant', at(2), 'Both finished.']];
  const plugin: Turn[] = [['user', at(1), 'You are reviewing. I have a red bike. I like the green theme.'], ['assistant', at(2), 'Two risks.']];

  for (const [name, harness, turns, by, now] of [["a teammate's claim", 'claude-code', lead, 'other', null], ["a teammate's claim, now under the speaker's name,", 'claude-code', lead, 'other', 'another-agent'],
    ["a claim from another program's Codex thread", 'codex', plugin, 'user', null]] as const) test(`${name} the owner forgot stays forgotten after the correction`, async () => {
    await run(earlier(harness, 'one', turns));
    const slug = (await archivedPages(engine)).find(p => p.slug.startsWith(`conversations/${harness}/${DAY}/`))!.slug;
    const before = await extract(slug, OWNER, 'user');
    expect(before.map(f => [f.fact, f.entity_slug])).toEqual([['Has a red bike', OWNER], ['Likes the green theme', OWNER]]);
    expect((await recordFactWithdrawal(engine, before[0]!.id, 'conversations')).withdrawn).toBe(true);
    await run(harness === 'codex'
      ? file(backend + '-codex', 'codex', 'rollout-one.jsonl', [
        { type: 'session_meta', timestamp: at(0), payload: { id: 'one', cwd: '/tmp/example', timestamp: at(0), cli_version: '0.159.3', source: 'vscode', originator: 'Claude Code' } },
        { type: 'event_msg', timestamp: at(1), payload: { type: 'user_message', message: turns[0]![2] } },
        { type: 'response_item', timestamp: at(2), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: turns[1]![2] }] } }])
      : file(backend + '-claude', 'claude-code', 'one.jsonl', turns.map(([type, timestamp, content]) => ({ parentUuid: null, isSidechain: false, sessionId: 'one', cwd: '/tmp/example', version: '2.1.306', userType: 'external', entrypoint: 'cli', type, timestamp, message: { role: type, content } }))));
    expect((await extract(slug, now, by)).map(f => [f.fact, f.entity_slug])).toEqual([['Likes the green theme', now]]);
    // The same words in another conversation are somebody else's claim (the other fact is a duplicate of the first page's).
    await run(staticReader(harness, [conversation(harness, 'two', [['user', at(5), 'I have a red bike.'], ['assistant', at(6), 'Fine.']])]));
    const other = (await archivedPages(engine)).find(p => p.slug.startsWith(`conversations/${harness}/${DAY}/`) && p.slug !== slug)!.slug;
    expect((await extract(other, now, by)).map(f => [f.fact, f.entity_slug])).toEqual([['Has a red bike', now]]);
  });
});
