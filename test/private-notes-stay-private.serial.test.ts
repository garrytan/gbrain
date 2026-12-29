/**
 * What GBrain keeps of a Claude Code or Codex session in which its hook showed the owner's private notes.
 *
 * 1. Protects: such a session's archived and imported pages, the facts taken from it and what the dream writes from it
 *    are private, for an answer repeats a note in its own words. A session that was shown only open notes stays open, and
 *    one private fact the prompt isn't about doesn't come into it.
 * 2. Fails when: a page or fact of such a session is open to another reader, the owner's hook loses his notes, or a
 *    session without private notes is closed.
 * 3. Real seams: the serve's context_pack and turn_context handlers write the blocks, the real hook banks the transcript,
 *    the real sweep, archive and import read it; only the model that finds facts is a stand-in.
 *
 * Serial: mutates GBRAIN_HOME, GBRAIN_SOURCE and the database URLs.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { runHook } from '../src/commands/hook.ts';
import { __setChatTransportForTests, resetGateway } from '../src/core/ai/gateway.ts';
import { corpusFilePrivate, factsOfSession } from '../src/core/context/corpus-source.ts';
import { showedPrivateNotes } from '../src/core/context/private-notes-mark.ts';
import { appendCheckpointManifest } from '../src/core/context/session-state.ts';
import { composeSessionStart } from '../src/core/context/session-start-output.ts';
import { PRIVATE_NOTES_MARK, PRIVATE_NOTES_MARK_TEXT } from '../src/core/context/turn-context-envelope.ts';
import { privateTranscripts } from '../src/core/cycle/dream-visibility.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { __resetHotMemoryCacheForTests } from '../src/core/facts/meta-hook.ts';
import { captureScopedCorrection } from '../src/core/facts/scoped-correction-capture.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { CORRECTION_MODE_CONFIG_KEY } from '../src/core/memory-moment/correction-mode.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withRuleWriter } from '../src/core/rules/admission.ts';
import { approvalDigest, saveConfirmation } from '../src/core/rules/confirm.ts';
import { renderRulePage, RULE_TYPE, ruleDigest } from '../src/core/rules/record.ts';
import { RULES_SESSION_START_KEY } from '../src/core/rules/section.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { runMaintenanceSweep } from '../src/core/sweep.ts';
import { fileArchiveReaders } from '../src/core/transcripts/archive-readers.ts';
import { runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import type { HarnessRoot } from '../src/core/transcripts/detect.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { makeContextPackIpcHandler } from '../src/mcp/context-pack-handler.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { turnContextWithBrief } from '../src/mcp/resolve-ipc-binding.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const SRC = 'default';
const PRIVATE_PAGE = 'canaryprivatepage';
const PRIVATE_FACT = 'canaryprivatefact';
const LOOSE_FACT = 'canaryloosefact';
const OPEN_PAGE = 'canaryopenpage';
const ABOUT_PRIVATE = 'What do we know about Pat Example?';
const ABOUT_OPEN = 'What do we know about Dana Example?';
const ABOUT_FACT = 'What does Lee Example plan for the summer?';
const UNRELATED = 'Please sort this list of fruit by length and write it to a file.';
type Harness = 'claude-code' | 'codex';
const HARNESSES: Harness[] = ['claude-code', 'codex'];
const VARIABLES = ['GBRAIN_HOME', 'GBRAIN_SOURCE', 'GBRAIN_HOOKS', 'DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_SESSION_AGENT'] as const;
const KEYED = { embeddings: { available: false }, extraction: { available: true, provider: 'anthropic' }, search: 'keyword-only', mode: 'keyed' } as const;
const person = (title: string, canary: string, fm: string[] = []) => ['---', 'type: person', `title: ${title}`, ...fm, '---', `# ${title}`, '', `${title} runs the harbor project ${canary}.`].join('\n');
const line = (o: unknown) => JSON.stringify(o) + '\n';

for (const backend of testBackends()) describe(`[${backend}] a session that was shown the owner's private notes`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let home: string;
  let roots: HarnessRoot[];
  let saved: Array<string | undefined>;
  let session = 0;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
    const put = (slug: string, content: string) => importFromContent(engine, slug, content, { sourceId: SRC, noEmbed: true });
    await put('people/dana-example', person('Dana Example', OPEN_PAGE));
    await put('people/pat-example', person('Pat Example', PRIVATE_PAGE, ['visibility: private']));
    await put('people/lee-example', person('Lee Example', 'nothing special'));
    for (const [slug, fact] of [['people/lee-example', `Lee moves to the coast ${PRIVATE_FACT}`], ['people/kim-example', `Kim changes the job in spring ${LOOSE_FACT}`]]) {
      await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, confidence) VALUES ($1, $2, $3, 'fact', 'private', 'fixture', 0.9)`, [SRC, slug, fact]);
    }
  }, 240_000);
  afterAll(async () => { await close?.(); }, 120_000);
  beforeEach(async () => {
    __resetPrivateVisibilityCacheForTests();
    __resetHotMemoryCacheForTests();
    home = mkdtempSync(join(tmpdir(), 'gbrain-stay-private-'));
    roots = HARNESSES.map((format) => ({ format, root: join(home, format, 'sessions'), extension: '.jsonl' }));
    for (const dir of [join(home, '.gbrain'), join(home, 'work'), ...roots.map((r) => r.root)]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, 'unused'), memory: { auto_writeback: 'all' } }));
    saved = VARIABLES.map((name) => process.env[name]);
    for (const name of VARIABLES) delete process.env[name];
    process.env.GBRAIN_HOME = home;
    process.env.GBRAIN_SOURCE = SRC;
    await engine.setConfig('memory.auto_writeback', 'all');
    await engine.setConfig('facts.default_visibility', 'world');
    await engine.setConfig('dream.synthesize.session_corpus_dir', corpus());
  }, 120_000);
  afterEach(async () => {
    VARIABLES.forEach((name, n) => { if (saved[n] === undefined) delete process.env[name]; else process.env[name] = saved[n]; });
    rmSync(home, { recursive: true, force: true });
    __setChatTransportForTests(null);
    resetGateway();
    await engine.executeRaw("DELETE FROM pages WHERE type = 'conversation' OR slug LIKE 'conversations/%'");
    await engine.executeRaw("DELETE FROM facts WHERE source <> 'fixture'");
    await engine.executeRaw("DELETE FROM config WHERE key LIKE 'transcripts.%'");
    for (const key of ['memory.auto_writeback', 'facts.default_visibility', 'dream.synthesize.session_corpus_dir']) await engine.unsetConfig(key);
  });
  const corpus = () => join(home, '.gbrain', 'transcripts', 'corpus');
  const spool = () => join(corpus(), 'sourced');

  /** What the hook of the owner's own session adds to a prompt, from the serve's real handler. */
  const promptBlock = async (says: string, own = true): Promise<string> => (await turnContextWithBrief(engine, SRC, {
    kind: 'turn_context', protocol: 2, secret: 's', sessionId: `block-${backend}-${++session}`, window: [{ role: 'user', text: says }], channel: 'claude-code', ...(own ? { ownSession: {} } : {}),
  }, undefined, 30_000, undefined, 'owner'))!.text;
  const startPack = async (says: string, own = true, extra: Record<string, unknown> = {}) => (await makeContextPackIpcHandler(engine, SRC, { firstSessionLane: 'owner', deadlineMs: 30_000 })({
    kind: 'context_pack', protocol: 2, secret: 's', sessionId: `start-${backend}-${++session}`, window: [{ role: 'user', text: says }], trigger: 'session-start:startup', ...(own ? { ownSession: {} } : {}), ...extra,
  }))!;

  /** A finished session as its harness records it: the prompt, what the hook added, and an answer. */
  function transcript(harness: Harness, id: string, block: string, answer: string): string {
    const at = (n: number) => `2026-11-09T09:0${n}:00.000Z`;
    const path = harness === 'claude-code' ? join(roots[0]!.root, 'project', `${id}.jsonl`) : join(roots[1]!.root, '2026', '11', '09', `rollout-2026-11-09T09-00-00-${id}.jsonl`);
    mkdirSync(dirname(path), { recursive: true });
    const said = 'I want the plan for the harbor project in one short paragraph, please.';
    const base = { sessionId: id, parentUuid: null, isSidechain: false };
    writeFileSync(path, harness === 'claude-code'
      ? line({ ...base, type: 'user', uuid: `${id}-1`, timestamp: at(1), message: { role: 'user', content: said } })
        + line({ ...base, type: 'attachment', uuid: `${id}-2`, timestamp: at(1), attachment: { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', content: [block] } })
        + line({ ...base, type: 'assistant', uuid: `${id}-3`, timestamp: at(2), message: { role: 'assistant', content: [{ type: 'text', text: answer }] } })
      : line({ timestamp: at(0), type: 'session_meta', payload: { id, timestamp: at(0), cwd: '/home/alice-example/project', cli_version: '0.160.0', source: 'cli' } })
        + line({ timestamp: at(1), type: 'event_msg', payload: { type: 'user_message', message: said } })
        + line({ timestamp: at(1), type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: block }] } })
        + line({ timestamp: at(2), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer }] } }));
    return path;
  }
  const uuid = (n: number) => `0199aaaa-0000-7000-8000-${String(n).padStart(12, '0')}`;
  const conversations = async () => new Map((await engine.executeRaw<{ id: string; slug: string; source_id: string; visibility: string | null }>(
    "SELECT frontmatter->'transcript_import'->>'session_id' AS id, slug, source_id, frontmatter->>'visibility' AS visibility FROM pages WHERE type = 'conversation' AND frontmatter ? 'transcript_import' AND deleted_at IS NULL"))
    .map((r) => [r.id, r]));
  const guestReads = async (page: { slug: string; source_id: string }) =>
    !(await dispatchToolCall(engine, 'get_page', { slug: page.slug, source_id: page.source_id }, { remote: true, transport: 'http', sourceId: page.source_id, takesHoldersAllowList: ['world'] })).isError;

  test('the prompt\'s block carries the mark exactly when it shows a private note, and an unrelated private fact stays out', async () => {
    for (const [says, shows] of [[ABOUT_PRIVATE, PRIVATE_PAGE], [ABOUT_FACT, PRIVATE_FACT]] as const) {
      const block = await promptBlock(says);
      expect(block).toContain(shows);
      expect(block.startsWith(PRIVATE_NOTES_MARK)).toBe(true);
      expect(await promptBlock(says, false)).not.toContain(shows);
      expect(await promptBlock(says, false)).not.toContain(PRIVATE_NOTES_MARK_TEXT);
    }
    const open = await promptBlock(ABOUT_OPEN);
    expect(open).toContain(OPEN_PAGE);
    for (const block of [open, await promptBlock(UNRELATED)]) for (const absent of [PRIVATE_NOTES_MARK_TEXT, PRIVATE_FACT, LOOSE_FACT, PRIVATE_PAGE]) expect(block).not.toContain(absent);
  }, 60_000);

  test('a session start says whether it holds a private note, and the hook puts the mark in front within the limit', async () => {
    const mine = await startPack(ABOUT_PRIVATE);
    expect([mine.text.includes(PRIVATE_PAGE), mine.privateNotes]).toEqual([true, true]);
    const open = await startPack(ABOUT_OPEN);
    expect([open.text.includes(OPEN_PAGE), open.privateNotes]).toEqual([true, false]);
    expect((await startPack(ABOUT_PRIVATE, false)).privateNotes).toBeUndefined();
    for (const harness of HARNESSES) {
      const input = { coreText: '', sections: [], blocks: [{ key: 'pack', priority: 45, text: mine.text, kind: 'pack' as const }], harness };
      expect(composeSessionStart({ ...input, privateNotes: true }).text).toStartWith(`${PRIVATE_NOTES_MARK}\n`);
      expect(composeSessionStart(input).text).not.toContain(PRIVATE_NOTES_MARK_TEXT);
      const long = { ...input, blocks: [{ key: 'pack', priority: 45, text: `## Notes\n${Array.from({ length: 900 }, (_, i) => `- note ${i} about the harbor project`).join('\n')}`, kind: 'pack' as const }] };
      expect(Buffer.byteLength(composeSessionStart({ ...long, privateNotes: true, limit: 4_000 }).text)).toBeLessThanOrEqual(4_000);
    }
  }, 60_000);

  test('an open fact about a private page doesn\'t come into an unrelated session, and is marked where it fits', async () => {
    const fact = 'canaryaboutprivate';
    await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, confidence) VALUES ($1, 'people/pat-example', $2, 'fact', 'world', 'test', 0.9)`, [SRC, `The new office opens in May ${fact}`]);
    __resetHotMemoryCacheForTests();
    for (const block of [await promptBlock(ABOUT_OPEN), await promptBlock(UNRELATED)]) for (const absent of [fact, PRIVATE_NOTES_MARK_TEXT]) expect(block).not.toContain(absent);
    const start = await startPack(ABOUT_OPEN);
    expect([start.text.includes(fact), start.text.includes(OPEN_PAGE), start.privateNotes]).toEqual([false, true, false]);
    expect((await promptBlock(ABOUT_PRIVATE)).startsWith(PRIVATE_NOTES_MARK)).toBe(true);
  }, 60_000);

  test('an own correction beside a prompt carries the mark', async () => {
    const claim = 'Never send the quarterly harbor letter without a review.';
    const saved = await captureScopedCorrection(engine, { source_id: SRC, claim, disposition: 'draft_only', action_class: 'send', provenance: '2026-11-09 · owner', owner_confirmed: true, remote: false });
    try {
      await engine.setConfig(CORRECTION_MODE_CONFIG_KEY, 'draft_only');
      const block = await promptBlock('Please send the quarterly harbor letter to the partners.');
      expect(block).toContain('quarterly harbor letter');
      expect(block.startsWith(PRIVATE_NOTES_MARK)).toBe(true);
    } finally {
      await engine.unsetConfig(CORRECTION_MODE_CONFIG_KEY);
      await engine.executeRaw('DELETE FROM facts WHERE id = $1', [saved.fact_id!]);
    }
  }, 60_000);

  test('a link to a saved part of the session counts as private when its page is; an open one leaves the session open', async () => {
    for (const [slug, title, expected] of [['people/dana-example', 'Dana Example', false], ['people/pat-example', 'Pat Example', true]] as const) {
      const id = `links-${backend}-${++session}`;
      expect(await appendCheckpointManifest(engine, SRC, null, id, [{ slug, title }], { seg: 'a1', n: 1 })).toBe(true);
      const pack = await startPack(UNRELATED, true, { sessionId: id, trigger: 'session-start:compact' });
      expect([slug, pack.text.includes(slug), pack.privateNotes]).toEqual([slug, true, expected]);
    }
  }, 60_000);

  test('a standing rule only the owner gets makes the session private, one everybody gets doesn\'t', async () => {
    await engine.setConfig(RULES_SESSION_START_KEY, 'true');
    try {
      for (const [scope, expected] of [['team', false], ['me', true]] as const) {
        const text = `Write the ${scope} summary in one paragraph.`;
        const slug = `rules/${scope}/summary`;
        const own = scope === 'me' ? { visibility: 'private' as const } : {};
        await withRuleWriter(() => engine.putPage(slug, {
          type: RULE_TYPE as never, title: text, ...own, frontmatter: { scope, status: 'active', rule: text, attribution: 'gbrain correct', receipt: `r-${scope}` },
          compiled_truth: renderRulePage({ scope, status: 'active', text, corrects: null, attribution: 'gbrain correct', receipt: `r-${scope}`, checks: [], ...own }),
        }, { sourceId: SRC }));
        const digest = ruleDigest({ slug, scope, text, checks: [], corrects: null });
        await saveConfirmation(engine, { source_id: SRC, slug, revision: String((await engine.readPageSnapshot(slug, { sourceId: SRC }))!.revision), digest, proof: { method: 'owner_session', by: 'owner', at: '2026-11-09T00:00:00Z', digest: approvalDigest(digest, null) } });
        const pack = await startPack(UNRELATED, true, { sections: ['standing_rules'] });
        expect([scope, JSON.stringify(pack).includes(text), pack.privateNotes]).toEqual([scope, true, expected]);
      }
    } finally {
      await engine.unsetConfig(RULES_SESSION_START_KEY);
      await engine.executeRaw("DELETE FROM pages WHERE slug LIKE 'rules/%'");
    }
  }, 60_000);

  for (const harness of HARNESSES) test(`${harness}: archive and import keep that session private and leave an ordinary one open`, async () => {
    const mine = transcript(harness, uuid(1), await promptBlock(ABOUT_PRIVATE), 'Pat is moving the boats, quietly.');
    const open = transcript(harness, uuid(2), await promptBlock(ABOUT_OPEN), 'Dana runs it.');
    expect([showedPrivateNotes(harness, mine), showedPrivateNotes(harness, open)]).toEqual([true, false]);
    const check = async () => {
      const pages = await conversations();
      expect([pages.get(uuid(1))?.visibility, pages.get(uuid(2))?.visibility ?? 'open']).toEqual(['private', 'open']);
      expect([await guestReads(pages.get(uuid(1))!), await guestReads(pages.get(uuid(2))!)]).toEqual([false, true]);
    };
    expect((await runTranscriptsIngest(engine, { paths: [mine, open], sourceId: SRC })).pages).toMatchObject({ imported: 2, errored: 0 });
    await check();
    await engine.executeRaw("DELETE FROM pages WHERE type = 'conversation'");
    await setArchiveEnabled(engine, true);
    expect((await runTranscriptArchive(engine, { mode: 'backfill', from: '2026-11-08', to: '2026-11-10', sourceId: SRC, readers: fileArchiveReaders(roots), now: new Date('2026-11-12T12:00:00Z') })).held).toBe(0);
    await check();
  }, 120_000);

  test('a conversation already saved open becomes private once a private note was shown in it', async () => {
    const path = transcript('claude-code', uuid(3), await promptBlock(ABOUT_OPEN), 'Dana runs it.');
    await setArchiveEnabled(engine, true);
    const archive = (now: string) => runTranscriptArchive(engine, { mode: 'backfill', from: '2026-11-08', to: '2026-11-10', sourceId: SRC, readers: fileArchiveReaders(roots), now: new Date(now) });
    await archive('2026-11-12T12:00:00Z');
    expect(await guestReads((await conversations()).get(uuid(3))!)).toBe(true);
    const more = await promptBlock(ABOUT_PRIVATE);
    const base = { sessionId: uuid(3), parentUuid: null, isSidechain: false };
    writeFileSync(path, await Bun.file(path).text()
      + line({ ...base, type: 'user', uuid: 'later-1', timestamp: '2026-11-09T10:01:00.000Z', message: { role: 'user', content: 'And what about the other one?' } })
      + line({ ...base, type: 'attachment', uuid: 'later-2', timestamp: '2026-11-09T10:01:00.000Z', attachment: { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', content: [more] } })
      + line({ ...base, type: 'assistant', uuid: 'later-3', timestamp: '2026-11-09T10:02:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Pat is moving the boats, quietly.' }] } }));
    await archive('2026-11-13T12:00:00Z');
    const page = (await conversations()).get(uuid(3))!;
    expect(page.visibility).toBe('private');
    expect(await guestReads(page)).toBe(false);
  }, 120_000);

  /** The hook's own end of a session, then what the sweep takes from it, by what the fact says. */
  const hookEnds = async (event: 'stop' | 'session-end', harness: Harness, id: string, path: string) => {
    expect(await runHook([event, '--harness', harness], {
      stdin: JSON.stringify({ session_id: id, transcript_path: path, cwd: join(home, 'work') }), write: () => {}, harness, transcriptRoot: join(home, harness), spawnBackupCheck: () => {},
      env: {}, processAncestry: () => [{ pid: 20, args: [harness === 'codex' ? 'codex' : 'claude'], terminal: true }, { pid: 10, args: ['/bin/zsh'], terminal: true }],
    })).toBe(0);
  };
  const sweptFacts = async () => {
    __setChatTransportForTests(async () => ({
      text: JSON.stringify({ facts: [{ fact: 'The harbor project gets a plan of one paragraph.', kind: 'fact', entity: null, confidence: 1, notability: 'high' }] }),
      blocks: [], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:test-stub', providerId: 'anthropic',
    }) as never);
    const swept = await runMaintenanceSweep(engine, { sourceId: SRC, capabilities: KEYED as never });
    return { ingested: swept.corpusIngested, marks: (await engine.executeRaw<{ visibility: string }>("SELECT visibility FROM facts WHERE source <> 'fixture'")).map((r) => r.visibility) };
  };

  for (const [harness, event] of [['claude-code', 'stop'], ['claude-code', 'session-end'], ['codex', 'session-end']] as const) test(`${harness} ${event}: facts of that session are private although facts are open by default, those of an ordinary one stay open`, async () => {
    for (const [n, says, visibility] of [[4, ABOUT_PRIVATE, 'private'], [5, ABOUT_OPEN, 'world']] as const) {
      await hookEnds(event, harness, uuid(n), transcript(harness, uuid(n), await promptBlock(says), 'Done.'));
      const files = readdirSync(spool()).filter((f) => f.startsWith(uuid(n)) && f.endsWith('.txt'));
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) expect(corpusFilePrivate(join(spool(), file))).toBe(visibility === 'private');
      expect({ n, ...await sweptFacts() }).toEqual({ n, ingested: files.length, marks: [visibility] });
      await engine.executeRaw("DELETE FROM facts WHERE source <> 'fixture'");
      const refs = files.map((file) => ({ filePath: join(spool(), file), content: 'the plan for the harbor project' }));
      expect([...await privateTranscripts(engine, refs, { missing: 'private' })]).toEqual(visibility === 'private' ? refs.map((r) => r.filePath) : []);
    }
  }, 120_000);

  test('when the session\'s record can\'t be written, nothing of it is banked', async () => {
    const path = transcript('claude-code', uuid(6), await promptBlock(ABOUT_PRIVATE), 'Done.');
    mkdirSync(join(spool(), `${uuid(6)}.source.json`), { recursive: true });
    for (const event of ['stop', 'session-end'] as const) await hookEnds(event, 'claude-code', uuid(6), path);
    expect(readdirSync(spool()).filter((f) => f.startsWith(uuid(6)) && f.endsWith('.txt'))).toEqual([]);
  }, 60_000);

  test('a transcript that is gone counts as one with private notes; another harness is never read', () => {
    expect([showedPrivateNotes('codex', join(home, 'missing.jsonl')), showedPrivateNotes('claude-code', undefined), showedPrivateNotes('hermes', join(home, 'missing.db')), showedPrivateNotes(undefined, undefined)]).toEqual([true, true, false, false]);
    const path = join(home, 'long.jsonl');
    for (const before of [0, 1024 * 1024 - 20, 1024 * 1024, 2 * 1024 * 1024 + 7]) {
      writeFileSync(path, 'x'.repeat(before) + PRIVATE_NOTES_MARK + 'x'.repeat(100));
      expect({ before, found: showedPrivateNotes('codex', path) }).toEqual({ before, found: true });
    }
    writeFileSync(path, PRIVATE_NOTES_MARK_TEXT.slice(0, -1));
    expect(showedPrivateNotes('codex', path)).toBe(false);
    expect(factsOfSession(join(home, 'nothing.txt'))).toEqual({});
  });
});
