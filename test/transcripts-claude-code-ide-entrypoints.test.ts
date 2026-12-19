/**
 * GST-3216 marks a Claude Code session's user turns as the owner's when a person typed them, and read that only from
 * `entrypoint: cli`. Claude Code names the VS Code panel `claude-vscode` and Claude Desktop's Code tab `claude-desktop`
 * (`claude-desktop-3p` on a third-party deployment), both surfaces a person types into, so their sessions stayed
 * speaker-unknown while a Codex IDE session is the owner's. Pinned here: those entrypoints, alone or mixed with `cli`,
 * make the session the owner's; `claude -p` and SDK runs, a Slack-hosted session, a record with no entrypoint and any
 * mix with them stay speaker-unknown; a VS Code session lands with the trusted marker naming the owner member.
 * PGLite, and Postgres with DATABASE_URL; synthetic sessions only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { claudeCodeAdapter } from '../src/core/transcripts/claude-code.ts';
import { readSpeakerOwners } from '../src/core/identity/speaker-owner.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gbrain-cc-entrypoints-')); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** One Claude Code session file whose user records carry these entrypoints (undefined leaves the key out). */
function session(name: string, entrypoints: Array<string | undefined>): string {
  const lines = entrypoints.flatMap((entrypoint, i) => {
    const base = { parentUuid: null, isSidechain: false, sessionId: `session-${name}`, cwd: '/home/alice-example/project', version: '2.1.330', userType: 'external' };
    return [
      { ...base, type: 'user', uuid: `u-${i}`, timestamp: `2026-11-12T10:0${i}:00.000Z`, ...(entrypoint === undefined ? {} : { entrypoint }), message: { role: 'user', content: `question ${i}` } },
      { ...base, type: 'assistant', uuid: `a-${i}`, timestamp: `2026-11-12T10:0${i}:30.000Z`, message: { role: 'assistant', content: [{ type: 'text', text: `answer ${i}` }] } },
    ];
  });
  const path = join(dir, `${name}.jsonl`);
  writeFileSync(path, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  return path;
}

async function ownerBasis(path: string): Promise<string | undefined> {
  for await (const s of claudeCodeAdapter.parse(path)) return s.meta.ownerBasis;
  return undefined;
}

describe("whose a Claude Code session's user turns are", () => {
  test('the VS Code panel and Claude Desktop\'s Code tab are surfaces a person types into', async () => {
    expect(await ownerBasis(session('vscode', ['claude-vscode', 'claude-vscode']))).toBe('session_user');
    expect(await ownerBasis(session('desktop', ['claude-desktop']))).toBe('session_user');
    expect(await ownerBasis(session('desktop-3p', ['claude-desktop-3p']))).toBe('session_user');
    expect(await ownerBasis(session('terminal-then-vscode', ['cli', 'claude-vscode']))).toBe('session_user');
  });

  test('a terminal session stays the owner\'s; programs, Slack, no entrypoint and any mix with them do not', async () => {
    expect(await ownerBasis(session('cli', ['cli', 'cli']))).toBe('session_user');
    for (const [name, entrypoints] of [
      ['print', ['sdk-cli']], ['sdk-ts', ['sdk-ts']], ['sdk-py', ['sdk-py']], ['slack', ['claude-in-slack']],
      ['worker', [undefined, undefined]], ['vscode-and-sdk', ['claude-vscode', 'sdk-ts']], ['desktop-and-none', ['claude-desktop', undefined]],
    ] as Array<[string, Array<string | undefined>]>) {
      expect({ name, basis: await ownerBasis(session(name, entrypoints)) }).toEqual({ name, basis: undefined });
    }
  });
});

for (const backend of testBackends()) describe(`[${backend}] a VS Code session is stamped as the owner's`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pg = new PGLiteEngine(); await pg.connect({ engine: 'pglite' } as never); await pg.initSchema(); engine = pg; close = () => pg.disconnect(); }
  }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);
  beforeEach(async () => {
    for (const sql of ['DELETE FROM access_member_sources', 'DELETE FROM access_members', 'DELETE FROM raw_data', 'DELETE FROM pages', "DELETE FROM config WHERE key = 'access.owner_member'"]) await engine.executeRaw(sql);
  });

  test('transcripts ingest writes the trusted speaker_owner marker', async () => {
    await addMember(engine, 'alice-example');
    await setOwner(engine, 'alice-example');
    const result = await runTranscriptsIngest(engine, { paths: [session('e2e-vscode', ['claude-vscode', 'claude-vscode', 'claude-vscode'])], sourceId: 'default', userPatternsPath: '/nonexistent-patterns.txt' });
    expect(result.pages.imported).toBe(1);
    const [page] = await engine.executeRaw<{ slug: string; frontmatter: Record<string, unknown> }>(
      "SELECT slug, frontmatter FROM pages WHERE source_id = 'default' AND frontmatter->'transcript_import'->>'session_id' = 'session-e2e-vscode'");
    expect(page!.frontmatter.speaker_owner).toEqual({ label: 'User', basis: 'session_user', turns: 3, member: 'alice-example' });
    expect((await readSpeakerOwners(engine, [{ source_id: 'default', slug: page!.slug }]))[0]!.status).toBe('trusted');
  }, 60_000);
});
