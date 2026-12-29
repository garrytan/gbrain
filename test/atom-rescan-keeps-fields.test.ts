/**
 * Which `visibility` an atom has after its source was extracted again.
 * 1. Protects: a stored `visibility: private` (set with put_page over MCP and locally, in the file, or copied from the
 *    source) stays while the body and the extracted fields update, also after the source was renamed; an atom opened by
 *    hand stays open.
 * 2. Fails when: extraction changes it, or unchanged text costs a new model call because atom and source differ.
 * 3. Real seams: runPhaseExtractAtoms, dispatchToolCall with remote: true and two bound tokens, importFromContent (what
 *    sync runs per file), renamePageOntoSlug, managed persistence on and off, PGLite and (with DATABASE_URL) Postgres.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { ChatResult } from '../src/core/ai/gateway.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { renamePageOntoSlug } from '../src/commands/sync/rename-collision.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { runPhaseExtractAtoms } from '../src/core/cycle/extract-atoms.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const OWNER = 'alice-example';
const OTHER = 'bob-example';
const SRC = 'default';
const TITLES = ['Set over MCP', 'Set locally', 'Set in the file', 'Left alone'] as const;
type Title = typeof TITLES[number] | 'Made while closed' | 'Made after' | 'Made later';
const PROSE = 'The harbor ledger team moved its review to a new week because the old one was too short for the work.';

for (const backend of testBackends()) for (const managed of [false, true]) {
  describe(`atom fields set by hand (${backend}, managed ${managed ? 'on' : 'off'})`, () => {
    test('stay through later extractions', async () => {
      const home = mkdtempSync(join(tmpdir(), 'gb-atom-rescan-'));
      const { engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined);
      try {
        await withEnv({ GBRAIN_HOME: home }, () => scenario(engine, managed));
      } finally {
        await disposePersistenceConsumer(engine);
        await close();
        __resetPrivateVisibilityCacheForTests();
        rmSync(home, { recursive: true, force: true });
      }
    }, 180_000);
  });
}

async function scenario(engine: BrainEngine, managed: boolean): Promise<void> {
  let NOTE = 'notes/harbor-plan', calls = 0;
  __resetPrivateVisibilityCacheForTests();
  await addMember(engine, OWNER);
  await addMember(engine, OTHER);
  await setOwner(engine, OWNER);
  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const tokens = new Map<string, string>();
  for (const member of [OWNER, OTHER]) {
    const minted = await mintLegacyToken(engine, { name: `token-${member}`, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [SRC] });
    await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
    tokens.set(member, minted.token);
  }
  const call = async (member: string | null, op: string, params: Record<string, unknown>) => {
    const auth = member ? await provider.verifyAccessToken(tokens.get(member)!) as unknown as AuthInfo : undefined;
    const out = await dispatchToolCall(engine, op, params, member
      ? { remote: true, transport: 'http', auth, sourceId: SRC, takesHoldersAllowList: ['world'], inboundFrameBytes: 4 << 20 }
      : { remote: false, sourceId: SRC });
    await disposePersistenceConsumer(engine);
    return { isError: out.isError === true, text: out.content.map(c => c.text).join('\n') };
  };
  const persistence = async (on: boolean) => {
    if (!managed) return;
    await engine.executeRaw('UPDATE persistence_brain SET enabled = $1 WHERE singleton = 1', [on]);
    if (on) await engine.setConfig('sync.write_through', 'false');
  };
  const file = async (slug: string, text: string) => {
    await persistence(false);
    await importFromContent(engine, slug, text, { noEmbed: true, sourceId: SRC });
    await persistence(true);
  };
  const note = (visibility: 'world' | 'private', prose: string, extra: string[] = []) =>
    file(NOTE, ['---', 'type: note', 'title: Harbor plan', `visibility: ${visibility}`, ...extra, '---', '', prose, ''].join('\n'));
  const extract = async (titles: readonly Title[], round: string) => {
    const page = (await engine.getPage(NOTE, { sourceId: SRC }))!;
    const res = await runPhaseExtractAtoms(engine, {
      sourceId: SRC, _transcripts: [], _pages: [{ slug: NOTE, content: page.compiled_truth, contentHash: page.content_hash! }],
      _chat: async (): Promise<ChatResult> => {
        calls++;
        return { text: JSON.stringify(titles.map(title => ({ title, atom_type: 'insight', body: `${title}, ${round}.` }))), blocks: [], stopReason: 'end',
          usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' };
      },
    });
    await disposePersistenceConsumer(engine);
    expect(res.status).toBe('ok');
  };
  const atom = async (title: Title) => {
    const [row] = await engine.executeRaw<{ slug: string; body: string; visibility: string | null }>(
      `SELECT slug, compiled_truth AS body, frontmatter->>'visibility' AS visibility
         FROM pages WHERE source_id = $1 AND type = 'atom' AND title = $2 AND frontmatter->>'source_slug' = $3 AND deleted_at IS NULL`, [SRC, title, NOTE]);
    return row!;
  };
  const reads = async (member: string, title: Title, round: string) =>
    (await call(member, 'get_page', { slug: (await atom(title)).slug, include_content: true })).text.includes(`${title}, ${round}.`);
  const withVisibility = async (slug: string, visibility: string) => {
    const snapshot = (await engine.readPageSnapshot(slug, { sourceId: SRC }))!;
    return { revision: snapshot.revision, content: serializeMarkdown({ ...snapshot.page.frontmatter, visibility }, snapshot.page.compiled_truth, snapshot.page.timeline,
      { type: 'atom', title: snapshot.page.title, tags: snapshot.tags }) };
  };
  const put = async (member: string | null, title: Title, visibility: string) => {
    const { slug } = await atom(title);
    const { revision, content } = await withVisibility(slug, visibility);
    const out = await call(member, 'put_page', { slug, content, expected_revision: revision });
    expect(out.isError, out.text).toBe(false);
  };
  const setByHand = ['Set over MCP', 'Set locally', 'Set in the file'] as const;

  await persistence(true);
  await note('world', PROSE);
  await extract(TITLES, 'round 1');
  for (const title of TITLES) expect(await atom(title)).toMatchObject({ visibility: 'world' });

  await put(OWNER, 'Set over MCP', 'private');
  await put(null, 'Set locally', 'private');
  const inFile = await atom('Set in the file');
  await file(inFile.slug, (await withVisibility(inFile.slug, 'private')).content);
  for (const title of setByHand) expect(await atom(title)).toMatchObject({ visibility: 'private' });

  for (const round of ['round 2', 'round 3']) {
    await note('world', `${PROSE} Added in ${round}.`);
    await extract(TITLES, round);
    for (const title of setByHand) {
      expect(await atom(title)).toMatchObject({ visibility: 'private', body: expect.stringContaining(round) });
      expect(await reads(OTHER, title, round)).toBe(false);
      expect(await reads(OWNER, title, round)).toBe(true);
    }
    expect(await atom('Left alone')).toMatchObject({ visibility: 'world', body: expect.stringContaining(round) });
    expect(await reads(OTHER, 'Left alone', round)).toBe(true);
  }

  // The source closes and opens again: what is private by then stays, and only new atoms follow the source.
  await note('private', `${PROSE} Added in round 4.`);
  await extract([...TITLES, 'Made while closed'], 'round 4');
  for (const title of [...TITLES, 'Made while closed'] as const) expect(await atom(title)).toMatchObject({ visibility: 'private' });
  await note('world', `${PROSE} Added in round 5.`);
  await extract([...TITLES, 'Made while closed', 'Made after'], 'round 5');
  for (const title of [...TITLES, 'Made while closed'] as const) expect(await atom(title)).toMatchObject({ visibility: 'private', body: expect.stringContaining('round 5') });
  expect(await atom('Made after')).toMatchObject({ visibility: 'world' });

  // The same prose under another content hash needs no new model call, although atoms differ from the source.
  const before = calls;
  await note('world', `${PROSE} Added in round 5.`, ['reviewed: "yes"']);
  await extract([...TITLES, 'Made while closed', 'Made after'], 'round 5 again');
  expect(calls).toBe(before);

  await put(null, 'Set locally', 'world');
  await note('world', `${PROSE} Added in round 6.`);
  await extract(TITLES, 'round 6');
  expect(await atom('Set locally')).toMatchObject({ visibility: 'world', body: expect.stringContaining('round 6') });
  expect(await atom('Set over MCP')).toMatchObject({ visibility: 'private', body: expect.stringContaining('round 6') });

  // A renamed source gives its atoms new slugs: the same title keeps its value, also when a new page takes the old slug,
  // when the source moves again or back, and when the owner opens or closes the atom in between.
  const HOME = NOTE, slugs = new Set([(await atom('Set over MCP')).slug]);
  const move = async (to: string) => {
    await persistence(false);
    await renamePageOntoSlug(engine, { sourceId: SRC, oldSlug: NOTE, newSlug: to, to: `${to}.md` });
    NOTE = to;
  };
  const check = async (round: string, values: Record<typeof setByHand[number], 'world' | 'private'>) => {
    await note('world', `${PROSE} Added in ${round}.`);
    await extract(TITLES, round);
    for (const title of setByHand) {
      expect(await atom(title), `${title}, ${round}`).toMatchObject({ visibility: values[title], body: expect.stringContaining(round) });
      expect(await reads(OTHER, title, round)).toBe(values[title] === 'world');
    }
  };
  await move('notes/harbor-plan-moved');
  await file(HOME, '---\ntype: note\ntitle: Moved\n---\n\nThe harbor plan has moved.\n');
  await check('round 7', { 'Set over MCP': 'private', 'Set locally': 'world', 'Set in the file': 'private' });
  slugs.add((await atom('Set over MCP')).slug);
  await put(OWNER, 'Set over MCP', 'world');
  await put(OWNER, 'Set locally', 'private');
  await check('round 8', { 'Set over MCP': 'world', 'Set locally': 'private', 'Set in the file': 'private' });
  await move('notes/harbor-plan-again');
  await check('round 9', { 'Set over MCP': 'world', 'Set locally': 'private', 'Set in the file': 'private' });
  slugs.add((await atom('Set over MCP')).slug);
  expect(slugs.size).toBe(3);
  await put(OWNER, 'Set over MCP', 'private');
  await move('notes/harbor-plan-moved');
  await check('round 10', { 'Set over MCP': 'private', 'Set locally': 'private', 'Set in the file': 'private' });

  // Another atom with the same title, or one made from a transcript of the page, says nothing about this one.
  await put(OWNER, 'Set over MCP', 'world');
  const row = async (slug: string, title: string, origin: Record<string, string>) => {
    await persistence(false);
    await engine.putPage(slug, { type: 'atom', title, compiled_truth: 'Another atom.', frontmatter: { ...origin, visibility: 'private', extracted_by: 'extract_atoms-v0.41.2.1' } }, { sourceId: SRC });
    await engine.addLinksBatch([{ from_slug: NOTE, to_slug: slug, link_source: 'atom-provenance', from_source_id: SRC, to_source_id: SRC }]);
    await persistence(true);
  };
  await row('atoms/2026-12-23/same-title-0a0a0a0a', 'set over mcp', { source_slug: NOTE });
  await row('atoms/2026-12-23/from-transcript-0b0b0b0b', 'Made later', { source_path: 'sessions/harbor.jsonl' });
  await note('world', `${PROSE} Added in round 11.`);
  await extract([...TITLES, 'Made later'], 'round 11');
  expect(await atom('Set over MCP')).toMatchObject({ visibility: 'world', body: expect.stringContaining('round 11') });
  expect(await atom('Made later')).toMatchObject({ visibility: 'world' });
}
