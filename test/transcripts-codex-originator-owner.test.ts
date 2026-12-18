/**
 * GST-3216 marks a Codex session's user turns as the owner's when `session_meta.source` is `cli` or `vscode`. Since
 * Codex 0.159 the app-server records `source: "vscode"` for every client that opens a thread, and the client's name goes
 * in `session_meta.originator`: Codex's terminal UI (`codex-tui`), IDE extension (`codex_vscode`), desktop app (`Codex
 * Desktop`, `codex_work_desktop`), and other programs under their own names: Claude Code's Codex plugin writes
 * `Claude Code`, and its prompts are Claude Code's, not the person's. Pinned here: Codex's own interactive clients and a
 * rollout with no originator keep the owner basis; another program's thread, `codex exec` and a sub-agent do not; a
 * plugin-driven rollout lands without a `speaker_owner` marker. PGLite, and Postgres with DATABASE_URL; synthetic only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { codexAdapter } from '../src/core/transcripts/codex.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gbrain-codex-originator-')); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** One rollout whose session_meta carries this source and originator (undefined leaves the key out). */
function rollout(name: string, source: unknown, originator?: string): string {
  const lines = [
    { type: 'session_meta', timestamp: '2026-11-12T09:00:00.000Z', payload: { id: `codex-${name}`, cwd: '/home/alice-example/project', timestamp: '2026-11-12T09:00:00.000Z', cli_version: '0.162.1', source, ...(originator === undefined ? {} : { originator }) } },
    { type: 'event_msg', timestamp: '2026-11-12T09:00:01.000Z', payload: { type: 'user_message', message: 'Review the diff and list the risky changes.' } },
    { type: 'response_item', timestamp: '2026-11-12T09:00:05.000Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Two changes touch the migration.' }] } },
  ];
  const path = join(dir, `rollout-2026-11-12T09-00-00-${name}.jsonl`);
  writeFileSync(path, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  return path;
}

async function ownerBasis(path: string): Promise<string | undefined> {
  for await (const s of codexAdapter.parse(path)) return s.meta.ownerBasis;
  return undefined;
}

describe("whose a Codex session's user turns are", () => {
  test("another program's thread through the app-server is not the owner's", async () => {
    expect(await ownerBasis(rollout('plugin', 'vscode', 'Claude Code'))).toBeUndefined();
    expect(await ownerBasis(rollout('other-tool', 'vscode', 'acme-review-bot'))).toBeUndefined();
  });

  test("Codex's own interactive clients, and a rollout with no originator, stay the owner's; exec and sub-agents do not", async () => {
    for (const [name, source, originator] of [
      ['tui-old', 'cli', 'codex-tui'], ['tui', 'vscode', 'codex-tui'], ['ide', 'vscode', 'codex_vscode'],
      ['desktop', 'vscode', 'Codex Desktop'], ['work-desktop', 'vscode', 'codex_work_desktop'], ['legacy-cli', 'cli', undefined], ['legacy-ide', 'vscode', undefined],
    ] as Array<[string, string, string | undefined]>) {
      expect({ name, basis: await ownerBasis(rollout(name, source, originator)) }).toEqual({ name, basis: 'session_user' });
    }
    expect(await ownerBasis(rollout('exec', 'exec', 'codex_exec'))).toBeUndefined();
    expect(await ownerBasis(rollout('sub', { subagent: { other: 'guardian' } }, 'codex-tui'))).toBeUndefined();
  });
});

for (const backend of testBackends()) describe(`[${backend}] a plugin-driven Codex rollout is not stamped as the owner's`, () => {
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

  test('transcripts ingest writes no speaker_owner marker for it, and keeps it for the TUI', async () => {
    await addMember(engine, 'alice-example');
    await setOwner(engine, 'alice-example');
    const result = await runTranscriptsIngest(engine, { paths: [rollout('e2e-plugin', 'vscode', 'Claude Code'), rollout('e2e-tui', 'vscode', 'codex-tui')], sourceId: 'default', userPatternsPath: '/nonexistent-patterns.txt' });
    expect(result.pages.imported).toBe(2);
    const rows = await engine.executeRaw<{ session: string; owner: unknown }>(
      "SELECT frontmatter->'transcript_import'->>'session_id' AS session, frontmatter->'speaker_owner' AS owner FROM pages WHERE source_id = 'default' AND type = 'conversation' ORDER BY 1");
    expect(rows.map(r => [r.session, r.owner ? 'owner' : 'unknown'])).toEqual([['codex-e2e-plugin', 'unknown'], ['codex-e2e-tui', 'owner']]);
  }, 60_000);
});
