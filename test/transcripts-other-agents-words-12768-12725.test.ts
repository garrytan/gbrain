/**
 * #12768 and #12725: words another agent wrote were saved as the brain owner's own.
 *   - Claude Code delivers an agent-team teammate's message as a user line with no `origin`, in a <teammate-message> or
 *     <agent-message> envelope. Neither the hook window nor the import reader may take it as the owner's.
 *   - Codex's app-server records `source: vscode` for every client, so a thread another program opened is told apart only
 *     by `session_meta.originator`.
 * Pages saved before the fix are corrected: by a re-import, and by the conversation archive on its own while the
 * session file still exists. PGLite, plus Postgres with DATABASE_URL. Synthetic sessions only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { readHeartbeatTail, runHook } from '../src/commands/hook.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import type { ExtractedFact } from '../src/core/facts/extract.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { readSpeakerOwners } from '../src/core/identity/speaker-owner.ts';
import { ARCHIVE_TIMEZONE_KEY, archiveMessageId, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { ARCHIVE_BACKFILL_STATE_KEY, runArchiveMaintenance } from '../src/core/transcripts/archive-maintenance.ts';
import { fileReader } from '../src/core/transcripts/archive-readers.ts';
import { claudeCodeAdapter } from '../src/core/transcripts/claude-code.ts';
import { parseClaudeSessionFile, parseTranscript } from '../src/core/transcripts/claude-code-jsonl.ts';
import { codexAdapter } from '../src/core/transcripts/codex.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { renderSessionParts } from '../src/core/transcripts/render.ts';
import type { ParsedSession, TranscriptAdapter } from '../src/core/transcripts/types.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { archivedPages, conversation, staticReader, type Turn } from './helpers/transcript-archive.ts';

setDefaultTimeout(120_000);

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gb-other-agents-')); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function jsonl(name: string, lines: unknown[]): string {
  const path = join(dir, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  return path;
}

const LEAD = 'Another Claude session sent a message:\n';
const MID_TURN = 'Another Claude session sent a message while you were working:\n';
const TEAMMATE = '<teammate-message teammate_id="researcher" color="blue">\nI moved the build to example-city.\n</teammate-message>\n\nThis came from another Claude session — not typed by your user.';
const AGENT = '<agent-message from="tester">\nAll 41 tests pass.\n</agent-message>';
const PROMPT = 'Please split this between two helpers.';

const claudeLine = (type: 'user' | 'assistant', timestamp: string, content: unknown, extra: Record<string, unknown> = {}) =>
  ({ parentUuid: null, isSidechain: false, sessionId: 'team-lead', cwd: '/tmp/example', version: '2.1.306', userType: 'external', entrypoint: 'cli', type, timestamp, message: { role: type, content }, ...extra });
const at = (i: number, day = '2026-03-01') => `${day}T10:${String(i).padStart(2, '0')}:00.000Z`;

const codexLines = (id: string, meta: Record<string, unknown>, day = '2026-03-02') => [
  { type: 'session_meta', timestamp: at(0, day), payload: { id, cwd: '/tmp/example', timestamp: at(0, day), cli_version: '0.159.3', ...meta } },
  { type: 'event_msg', timestamp: at(1, day), payload: { type: 'user_message', message: 'You are reviewing a change. List the risks.' } },
  { type: 'response_item', timestamp: at(2, day), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Two risks.' }] } },
];

async function parsed(adapter: TranscriptAdapter, path: string): Promise<ParsedSession | null> {
  for await (const session of adapter.parse(path)) return session;
  return null;
}

describe('#12768: a teammate\'s message is not the owner\'s', () => {
  const forms: Array<[string, unknown]> = [
    ['lead-in and teammate envelope', LEAD + TEAMMATE],
    ['mid-turn lead-in, in a text block', [{ type: 'text', text: MID_TURN + TEAMMATE }]],
    ['bare teammate envelope', TEAMMATE],
    ['lead-in and agent envelope', LEAD + AGENT],
    ['bare agent envelope', AGENT],
  ];
  for (const [name, content] of forms) test(`${name}: set aside by the hook window and the import reader`, async () => {
    const path = jsonl('form.jsonl', [claudeLine('user', at(0), PROMPT, { origin: { kind: 'human' } }), claudeLine('user', at(1), content), claudeLine('assistant', at(2), 'Both finished.')]);
    const hook = parseTranscript(path);
    expect(hook.turns.map(t => t.text)).toEqual([PROMPT, 'Both finished.']);
    expect(hook.genuineUserTurnIndexes).toEqual([0]);
    const session = parseClaudeSessionFile(path);
    expect(session.turns.map(t => t.text)).toEqual([PROMPT, 'Both finished.']);
    expect(session.excludedUserLines).toBe(1);
    const text = typeof content === 'string' ? content : (content as Array<{ text: string }>)[0]!.text;
    const page = (await parsed(claudeCodeAdapter, path))!;
    expect(page.meta.ownerBasis).toBe('session_user');
    expect(page.filteredMessageIds).toEqual([archiveMessageId({ role: 'user', timestamp: at(1), text })]);
  });

  test('a typed prompt that only mentions a tag, opens with the lead-in, or pastes an envelope the host marks human stays the owner\'s', () => {
    const typed = ['Why is there a <teammate-message> tag in my log?', 'Another Claude session sent a message: please help me debug this.', '<teammate-messages> is what I would call it'];
    const pasted = TEAMMATE + '\nWhy did I get this?';
    const path = jsonl('typed.jsonl', [...typed.map((t, i) => claudeLine('user', at(i), t)), claudeLine('user', at(8), pasted, { origin: { kind: 'human' } })]);
    expect(parseTranscript(path).turns.map(t => t.text)).toEqual([...typed, pasted]);
    expect(parseClaudeSessionFile(path)).toMatchObject({ excludedUserLines: 0, interactive: true });
  });

  test('a cross-session message still needs its lead-in', () => {
    const bare = '<cross-session-message from="uds:/tmp/example.sock">hello</cross-session-message>';
    const path = jsonl('cross.jsonl', [claudeLine('user', at(0), bare), claudeLine('user', at(1), LEAD + bare)]);
    expect(parseTranscript(path).turns.map(t => t.text)).toEqual([bare]);
  });

  test('a teammate\'s own session, where the owner typed nothing, is not the owner\'s', async () => {
    const path = jsonl('worker.jsonl', [
      claudeLine('user', at(0), TEAMMATE), claudeLine('assistant', at(1), [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }]),
      claudeLine('user', at(2), [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }]), claudeLine('assistant', at(3), 'Done.')]);
    expect((await parsed(claudeCodeAdapter, path))!.meta.ownerBasis).toBeUndefined();
  });
});

describe('#12768: the Claude Code hooks', () => {
  async function sessionEnd(name: string, lines: unknown[]): Promise<{ corpus: string; heartbeat: { outcome?: string; reason?: string } }> {
    const home = join(dir, `home-${name}`);
    const path = jsonl(`projects-${name}/-tmp-example/team-lead.jsonl`, lines);
    return withEnv({ GBRAIN_HOME: home, GBRAIN_HOOKS: undefined, GBRAIN_SESSION_AGENT: 'owner', GBRAIN_MEMORABLE: undefined }, async () => {
      expect(await runHook(['session-end'], { stdin: JSON.stringify({ session_id: 'team-lead', transcript_path: path, cwd: dir }), transcriptRoot: join(dir, `projects-${name}`), write: () => {} })).toBe(0);
      const corpusDir = join(home, '.gbrain', 'transcripts', 'corpus');
      const file = (readdirSync(corpusDir, { recursive: true }) as string[]).find(f => f.endsWith('.txt'))!;
      return { corpus: readFileSync(join(corpusDir, file), 'utf8'), heartbeat: (await readHeartbeatTail(1))[0]! };
    });
  }

  test('session end saves the owner\'s prompt and not the teammate\'s message', async () => {
    const { corpus } = await sessionEnd('lead', [claudeLine('user', at(0), PROMPT), claudeLine('user', at(1), LEAD + TEAMMATE), claudeLine('assistant', at(2), 'Both finished.')]);
    expect(corpus).toContain(PROMPT);
    expect(corpus).not.toContain('example-city');
  });

  test('a teammate\'s own session is not reported as one that lost its human side', async () => {
    const { heartbeat } = await sessionEnd('worker', [claudeLine('user', at(0), TEAMMATE), claudeLine('assistant', at(1), 'Done.')]);
    expect(heartbeat.reason).not.toBe('no_user_turns');
  });

  test('a relayed message that arrives as a prompt gets no context and no rule', async () => {
    for (const prompt of [LEAD + TEAMMATE, MID_TURN + AGENT, AGENT]) {
      let out = '';
      await withEnv({ GBRAIN_HOME: join(dir, 'home-prompt') }, () => runHook(['user-prompt'], { stdin: JSON.stringify({ prompt, session_id: 's1' }), write: s => { out += s; },
        turnRule: 'synthetic rule', configOverride: null, disablePushBanner: true, disableTelemetry: true }));
      expect([prompt.slice(0, 60), out]).toEqual([prompt.slice(0, 60), '']);
    }
  });
});

describe('#12725: a Codex thread is the owner\'s only when a person types into its client', () => {
  const basis = async (meta: Record<string, unknown>) => (await parsed(codexAdapter, jsonl('codex.jsonl', codexLines('codex-basis', meta))))!.meta.ownerBasis;

  test('a thread another program opened through the app-server is speaker-unknown', async () => {
    for (const originator of ['Claude Code', 'some-other-client', 'codex_sdk_ts', '']) expect([originator, await basis({ source: 'vscode', originator })]).toEqual([originator, undefined]);
  });

  test('Codex\'s own clients stay the owner\'s, the CLI name older releases wrote included', async () => {
    for (const originator of ['codex_cli_rs', 'codex-tui']) expect([originator, await basis({ source: 'cli', originator })]).toEqual([originator, 'session_user']);
    for (const originator of ['codex_cli_rs', 'codex-tui', 'codex_vscode', 'Codex Desktop', 'codex_work_desktop', 'codex_chatgpt_ios_remote']) {
      expect([originator, await basis({ source: 'vscode', originator })]).toEqual([originator, 'session_user']);
    }
  });

  test('a rollout with no originator keeps the source rule; exec and sub-agents stay speaker-unknown', async () => {
    expect(await basis({ source: 'cli' })).toBe('session_user');
    expect(await basis({ source: 'vscode' })).toBe('session_user');
    expect(await basis({ source: 'exec', originator: 'codex_exec' })).toBeUndefined();
    expect(await basis({ source: { subagent: { thread_spawn: { parent_thread_id: 'p' } } }, originator: 'codex-tui' })).toBeUndefined();
  });
});

for (const backend of testBackends()) describe(`[${backend}] pages (repo-less)`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pg = new PGLiteEngine(); await pg.connect({ engine: 'pglite' } as never); await pg.initSchema(); engine = pg; close = () => pg.disconnect(); }
  });
  afterAll(async () => { await close?.(); });
  beforeEach(async () => {
    for (const sql of ['DELETE FROM facts', 'DELETE FROM access_member_sources', 'DELETE FROM access_members', 'DELETE FROM raw_data', 'DELETE FROM pages',
      "DELETE FROM config WHERE key LIKE 'transcripts.archive.%' OR key IN ('access.owner_member', 'brain.audience')"]) await engine.executeRaw(sql);
    await addMember(engine, 'alice-example', { name: 'Alice Example', email: 'alice@example.com' });
    await setOwner(engine, 'alice-example');
  });

  const ingest = (paths: string[]) => runTranscriptsIngest(engine, { paths, sourceId: 'default', userPatternsPath: '/nonexistent-patterns.txt' });
  const page = async (sessionId: string) => {
    const [row] = await engine.executeRaw<{ slug: string; owner: { turns: number } | null; body: string }>(
      "SELECT slug, frontmatter->'speaker_owner' AS owner, compiled_truth AS body FROM pages WHERE source_id = 'default' AND frontmatter->'transcript_import'->>'session_id' = $1", [sessionId]);
    return { ...row!, status: (await readSpeakerOwners(engine, [{ source_id: 'default', slug: row!.slug }]))[0]!.status };
  };
  const leadLines = [claudeLine('user', at(0), PROMPT), claudeLine('user', at(1), LEAD + TEAMMATE), claudeLine('assistant', at(2), 'Both finished.')];

  test('import credits the owner only with what the owner typed', async () => {
    await ingest([jsonl('lead.jsonl', leadLines), jsonl('plugin.jsonl', codexLines('plugin', { source: 'vscode', originator: 'Claude Code' })), jsonl('tui.jsonl', codexLines('tui', { source: 'cli', originator: 'codex_cli_rs' }))]);
    const lead = await page('team-lead');
    expect(lead).toMatchObject({ status: 'trusted', owner: { turns: 1 } });
    expect(lead.body).not.toContain('example-city');
    expect((await page('plugin')).status).toBe('absent');
    expect((await page('tui')).status).toBe('trusted');
  });

  test('importing a session again corrects a page an earlier release saved, in place', async () => {
    const [part] = renderSessionParts({ redactionCount: 0, imperativesFlagged: 0, session: {
      meta: { harness: 'claude-code', sessionId: 'team-lead', startedAt: at(0), ownerBasis: 'session_user' },
      messages: [{ role: 'user', timestamp: at(0), text: PROMPT }, { role: 'user', timestamp: at(1), text: LEAD + TEAMMATE }, { role: 'assistant', timestamp: at(2), text: 'Both finished.' }],
    } }, { sourcePath: '', owner: { member: 'alice-example' } }).parts;
    await importFromContent(engine, part!.slug, part!.content, { noEmbed: true, sourceId: 'default', ingested_via: 'cli:transcripts-ingest', source_kind: 'transcript:claude-code' });
    const before = await page('team-lead');
    expect(before).toMatchObject({ status: 'trusted', owner: { turns: 2 } });
    expect(before.body).toContain('example-city');
    expect((await ingest([jsonl('lead.jsonl', leadLines)])).pages.imported).toBe(1);
    const after = await page('team-lead');
    expect(after).toMatchObject({ slug: before.slug, status: 'trusted', owner: { turns: 1 } });
    expect(after.body).not.toContain('example-city');
  });

  test('facts already filed on the owner from such a thread leave the owner at the next extraction', async () => {
    await importFromContent(engine, 'people/alice-example', '---\ntype: person\ntitle: Alice Example\nemails: [alice@example.com]\n---\n\nBrain owner.\n', { noEmbed: true, sourceId: 'default' });
    await ingest([jsonl('plugin.jsonl', codexLines('plugin', { source: 'vscode' }))]);
    const { slug, status } = await page('plugin');
    expect(status).toBe('trusted');
    const extract = async () => {
      await runExtractConversationFactsCore(engine, { sourceId: 'default', slugs: [slug], sleepMs: 0, overrideDisabled: true,
        extractor: async () => [{ fact: 'Wants the risks listed', kind: 'preference', confidence: 0.9, entity_slug: 'people/alice-example', attributed_to: 'user', source: 'test', notability: 'high' } as unknown as ExtractedFact] });
      return engine.executeRaw<{ entity_slug: string | null }>("SELECT entity_slug FROM facts WHERE source_markdown_slug = $1 AND fact = 'Wants the risks listed' AND expired_at IS NULL", [slug]);
    };
    expect(await extract()).toEqual([{ entity_slug: 'people/alice-example' }]);
    await ingest([jsonl('plugin.jsonl', codexLines('plugin', { source: 'vscode', originator: 'Claude Code' }))]);
    expect((await page('plugin')).status).toBe('absent');
    expect(await extract()).toEqual([{ entity_slug: null }]);
  });

  test('facts on a page long enough to be stored in segments leave the owner too', async () => {
    await importFromContent(engine, 'people/alice-example', '---\ntype: person\ntitle: Alice Example\nemails: [alice@example.com]\n---\n\nBrain owner.\n', { noEmbed: true, sourceId: 'default' });
    const long = (originator?: string) => jsonl('long.jsonl', [codexLines('long', { source: 'vscode', ...(originator ? { originator } : {}) })[0],
      ...Array.from({ length: 12 }, (_, i) => (i % 2
        ? { type: 'response_item', timestamp: at(i + 1), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `Answer ${i}.` + ' word'.repeat(24_000) }] } }
        : { type: 'event_msg', timestamp: at(i + 1), payload: { type: 'user_message', message: `Request ${i}.` + ' word'.repeat(24_000) } }))]);
    const extract = async () => {
      const { slug } = await page('long');
      let calls = 0;
      await runExtractConversationFactsCore(engine, { sourceId: 'default', slugs: [slug], sleepMs: 0, overrideDisabled: true,
        extractor: async () => [{ fact: `Preference ${++calls}`, kind: 'preference', confidence: 0.9, entity_slug: 'people/alice-example', attributed_to: 'user', source: 'test', notability: 'high' } as unknown as ExtractedFact] });
      const [{ n }] = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM facts WHERE source_markdown_slug = $1 AND fact LIKE 'Preference %' AND entity_slug = 'people/alice-example' AND expired_at IS NULL", [slug]);
      return { calls, onOwner: n };
    };
    await ingest([long()]);
    expect(await engine.executeRaw("SELECT body_storage FROM pages WHERE slug = $1 AND source_id = 'default'", [(await page('long')).slug])).toEqual([{ body_storage: 'segmented' }]);
    const before = await extract();
    expect(before.onOwner).toBeGreaterThan(0);
    await ingest([long()]);
    expect((await extract()).calls).toBe(0);
    await ingest([long('Claude Code')]);
    expect((await page('long')).status).toBe('absent');
    expect(await extract()).toEqual({ calls: before.calls, onOwner: 0 });
  });

  describe('the conversation archive', () => {
    const NOW = new Date('2026-04-20T12:00:00Z');
    const OLD = '2026-03-02';
    const root = (name: string, format: 'claude-code' | 'codex') => fileReader({ root: join(dir, name), format, extension: '.jsonl' });
    const day = async (harness: string, d = OLD) => (await archivedPages(engine)).find(p => p.slug.startsWith(`conversations/${harness}/${d}/`));
    const owned = (harness: 'claude-code' | 'codex', key: string, turns: Turn[]) => {
      const c = conversation(harness, key, turns);
      return staticReader(harness, [{ ...c, session: { ...c.session, meta: { ...c.session.meta, ownerBasis: 'session_user' as const } } }]);
    };
    const codexTurns: Turn[] = [['user', at(1, OLD), 'You are reviewing a change. List the risks.'], ['assistant', at(2, OLD), 'Two risks.']];
    const leadTurns: Turn[] = [['user', at(0, OLD), PROMPT], ['user', at(1, OLD), LEAD + TEAMMATE], ['assistant', at(2, OLD), 'Both finished.']];
    const leadFile = (name: string) => jsonl(`${name}/-tmp-example/team-lead.jsonl`, leadTurns.map(([type, ts, text]) => claudeLine(type, ts, text)));
    const backfill = (readers: ReturnType<typeof root>[]) => runTranscriptArchive(engine, { mode: 'backfill', from: '2026-01-01', readers, now: NOW });
    beforeEach(async () => {
      await engine.setConfig('brain.audience', 'personal');
      await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
      await setArchiveEnabled(engine, true);
    });
    /** Days as an earlier release wrote them: the relayed message is a turn, and both threads are the owner's. */
    const seed = async () => {
      expect((await backfill([owned('codex', 'plugin', codexTurns), owned('claude-code', 'team-lead', leadTurns)])).written).toBe(2);
      expect((await day('codex'))!.frontmatter.speaker_owner).toMatchObject({ turns: 1 });
      expect((await day('claude-code'))!.body).toContain('example-city');
    };

    test('backfill corrects finished days that name the wrong speaker, and leaves a right one alone', async () => {
      await seed();
      jsonl('arch/codex/rollout-plugin.jsonl', codexLines('plugin', { source: 'vscode', originator: 'Claude Code' }, OLD));
      leadFile('arch/claude');
      const readers = [root('arch/codex', 'codex'), root('arch/claude', 'claude-code')];
      const fixed = await backfill(readers);
      expect(fixed.errors).toEqual([]);
      expect(fixed.days.map(d => d.status)).toEqual(['written', 'written']);
      expect((await day('codex'))!.frontmatter.speaker_owner).toBeUndefined();
      expect((await day('codex'))!.body).toContain('List the risks');
      const lead = (await day('claude-code'))!;
      expect(lead.frontmatter.speaker_owner).toMatchObject({ turns: 1 });
      expect(lead.body).toContain(PROMPT);
      expect(lead.body).not.toContain('example-city');
      const again = await backfill(readers);
      expect({ written: again.written, unchanged: again.unchanged, live: again.days.length }).toEqual({ written: 0, unchanged: 2, live: 0 });
    });

    test('a day that still grows is rewritten without the teammate\'s message instead of being kept', async () => {
      await seed();
      jsonl('grow/-tmp-example/team-lead.jsonl', [...leadTurns.map(([type, ts, text]) => claudeLine(type, ts, text)), claudeLine('user', at(5, OLD), 'Now merge both.')]);
      const run = await runTranscriptArchive(engine, { mode: 'run', readers: [root('grow', 'claude-code')], now: new Date(`${OLD}T13:00:00Z`) });
      expect(run.days.map(d => d.status)).toEqual(['written']);
      const lead = (await day('claude-code'))!;
      expect(lead.body).toContain('Now merge both.');
      expect(lead.body).not.toContain('example-city');
    });

    test('the maintenance pass corrects days archived before this release once, after the first backfill has finished', async () => {
      await seed();
      await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify({ done: true, at: '2026-04-01T00:00:00.000Z', through: '2026-04-18' }));
      jsonl('maint/codex/rollout-plugin.jsonl', codexLines('plugin', { source: 'vscode', originator: 'Claude Code' }, OLD));
      leadFile('maint/claude');
      const readers = [root('maint/codex', 'codex'), root('maint/claude', 'claude-code')];
      const calls: string[] = [];
      const counted: typeof runTranscriptArchive = (e, o) => { calls.push(`${o.mode} ${o.from ?? ''}`.trim()); return runTranscriptArchive(e, o); };
      const first = await runArchiveMaintenance(engine, { runner: 'test', now: NOW, readers, run: counted });
      expect(first.record).toMatchObject({ status: 'ok', written: 2, errors: [] });
      expect((await day('codex'))!.frontmatter.speaker_owner).toBeUndefined();
      expect((await day('claude-code'))!.body).not.toContain('example-city');
      expect(calls).toEqual(['run', 'backfill 2000-01-01']);
      const second = await runArchiveMaintenance(engine, { runner: 'test', now: new Date(NOW.getTime() + 86_400_000), readers, run: counted });
      expect(second.record).toMatchObject({ status: 'ok', written: 0 });
      expect(calls.filter(c => c === 'backfill 2000-01-01')).toHaveLength(1);
    });

    test('the recheck archives no day the archive does not already hold', async () => {
      await seed();
      await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify({ done: true, at: '2026-04-01T00:00:00.000Z', through: '2026-04-18' }));
      jsonl('fresh/rollout-other.jsonl', codexLines('other', { source: 'cli' }, '2026-02-01'));
      const pass = await runArchiveMaintenance(engine, { runner: 'test', now: NOW, readers: [root('fresh', 'codex')] });
      expect(pass.record).toMatchObject({ status: 'ok', written: 0, errors: [] });
      expect(await day('codex', '2026-02-01')).toBeUndefined();
    });

    test('a page whose session file is gone is left as it was', async () => {
      await seed();
      mkdirSync(join(dir, 'gone'), { recursive: true });
      const before = await archivedPages(engine);
      expect((await backfill([root('gone', 'claude-code'), root('gone', 'codex')])).written).toBe(0);
      expect(await archivedPages(engine)).toEqual(before);
    });
  });
});
