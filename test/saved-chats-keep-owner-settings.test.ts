/**
 * A chat that goes on after its page was archived or imported writes that page again. The settings somebody put into the
 * page's header stay, on every way the archive writes: straight into the database, through the write coordinator, and as
 * files in a checkout. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeContext } from '../src/cli/main.ts';
import { allowDeletedDay } from '../src/core/transcripts/archive-deleted.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { performSync } from '../src/commands/sync.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled, type ArchiveChannel } from '../src/core/transcripts/archive.ts';
import { keepPartSettings } from '../src/core/transcripts/ingest.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { conversation, staticReader, type Turn } from './helpers/transcript-archive.ts';
import { withEnv } from './helpers/with-env.ts';

const SETTINGS: Array<[key: string, value: unknown]> = [['visibility', 'private'], ['access', 'private'], ['confidentiality', 'secret'], ['readable_by', ['alice-example']]];
const MODES = ['database', 'coordinator', 'repo'] as const;
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function registerSuite(backend: TestBackend) {
  describe(`a saved chat keeps the settings of its page [${backend}]`, () => {
    let engine: BrainEngine;
    let closePg: (() => Promise<void>) | undefined;
    let home: string;
    let n = 0;

    beforeAll(async () => {
      home = realpathSync(mkdtempSync(join(tmpdir(), `gbrain-saved-chats-${backend}-`)));
      if (backend === 'postgres') ({ engine, close: closePg } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else engine = await connectTemplateBrain(join(home, 'database'));
      await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
      await setArchiveEnabled(engine, true);
      await engine.setConfig('content_sanity.bytes_block', '400000');
    }, 180_000);

    afterAll(async () => {
      await disposePersistenceConsumer(engine);
      await engine.disconnect();
      await closePg?.();
      rmSync(home, { recursive: true, force: true });
    });

    const sync = (sourceId: string, repoPath: string) => performSync(engine, { repoPath, sourceId, noPull: true, noEmbed: true, noExtract: true } as never);

    async function start(mode: typeof MODES[number]) {
      const source = `chats-${++n}`;
      const root = join(home, source);
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      if (mode === 'repo') {
        mkdirSync(root);
        git(root, 'init', '-q', '-b', 'main');
        git(root, 'commit', '-q', '--allow-empty', '-m', 'init');
      }
      await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}'::jsonb)", [source, mode === 'repo' ? root : null]);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [mode === 'coordinator']);
      const env = { GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined };
      const turns: Turn[] = [];
      const key = `rollout-${source}`;
      const say = async (text: string, channel?: ArchiveChannel) => {
        turns.push(['user', `2026-10-01T10:${String(turns.length).padStart(2, '0')}:00.000Z`, text]);
        const result = await withEnv(env, () => runTranscriptArchive(engine, { mode: 'backfill', from: '2026-10-01', to: '2026-10-01', sourceId: source, readers: [staticReader('codex', [conversation('codex', key, [...turns], channel)])],
          makeContext: async (id: string) => makeContext(engine, { source: id, dry_run: false }), now: new Date('2026-10-10T00:00:00Z'),
          commitPaths: async (dir: string, paths: string[], message: string) => { git(dir, 'add', '-A', '--', ...paths); git(dir, 'commit', '-q', '-m', message); },
          syncSource: async (_: BrainEngine, id: string, dir: string) => { await sync(id, dir); } } as never));
        expect({ errors: result.errors, mode: result.write_mode }).toEqual({ errors: [], mode });
        return pages();
      };
      const pages = () => engine.executeRaw<{ slug: string; frontmatter: Record<string, unknown>; compiled_truth: string }>(
        "SELECT slug, frontmatter, compiled_truth FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND slug LIKE 'conversations/codex/%' ORDER BY slug", [source]);
      const call = async (name: string, params: Record<string, unknown>, remote: boolean) => {
        const out = await withEnv(env, () => dispatchToolCall(engine, name, params, { remote, sourceId: source, config: { engine: engine.kind } as never, logger: { info() {}, warn() {}, error() {} },
          ...(remote ? { transport: 'http', auth: { token: 't', clientId: 'agent-example', scopes: ['read'], sourceId: source, allowedSources: [source] } } : {}) } as never));
        return out.content.map(c => (c as { text?: string }).text ?? '').join('\n');
      };
      const set = async (slug: string, name: string, value: unknown) => {
        if (mode === 'repo') {
          const file = join(root, `${slug}.md`);
          writeFileSync(file, readFileSync(file, 'utf8').replace('---\n', `---\n${name}: ${JSON.stringify(value)}\n`));
          git(root, 'commit', '-q', '-am', 'edit');
          await withEnv(env, () => sync(source, root));
          return;
        }
        const page = JSON.parse(await call('get_page', { slug, include_content: true }, false)) as { revision: string; content: string };
        const said = await call('put_page', { slug, expected_revision: page.revision, request_id: randomUUID(), content: page.content.replace('---\n', `---\n${name}: ${JSON.stringify(value)}\n`) }, false);
        expect(said).toContain('"slug"');
      };
      const agentReads = async (slug: string, words: string) => (await call('get_page', { slug }, true)).includes(words);
      const remove = async (slug: string) => {
        if (mode === 'repo') {
          git(root, 'rm', '-q', `${slug}.md`);
          git(root, 'commit', '-q', '-m', 'remove');
          await withEnv(env, () => sync(source, root));
          return;
        }
        const { revision } = JSON.parse(await call('get_page', { slug }, false)) as { revision: string };
        expect(await call('delete_page', { slug, expected_revision: revision }, false)).toContain('"slug"');
      };
      return { source, root, say, set, remove, agentReads };
    }

    for (const mode of MODES) {
      test(`when it goes on, ${mode}`, async () => {
        for (const [name, value] of SETTINGS) {
          const s = await start(mode);
          const [page] = await s.say('My zebrafish note.');
          expect(await s.agentReads(page!.slug, 'zebrafish')).toBe(true);
          await s.set(page!.slug, name, value);
          expect(await s.agentReads(page!.slug, 'zebrafish')).toBe(false);
          const [next, ...others] = await s.say('Also the axolotl note.');
          expect(others).toEqual([]);
          expect(next!.compiled_truth).toContain('axolotl');
          expect({ name, value: next!.frontmatter[name], read: await s.agentReads(next!.slug, 'zebrafish') }).toEqual({ name, value, read: false });
          if (mode === 'repo') expect(readFileSync(join(s.root, `${next!.slug}.md`), 'utf8')).toMatch(new RegExp(`^${name}:`, 'm'));
        }
      }, 180_000);

      test(`when it goes on after its page was deleted, ${mode}`, async () => {
        const s = await start(mode);
        const [page] = await s.say('My zebrafish note.');
        await s.set(page!.slug, 'visibility', 'private');
        await s.remove(page!.slug);
        expect(await allowDeletedDay(engine, s.source, page!.slug)).not.toBeNull();
        const [back] = await s.say('Also the axolotl note.');
        expect({ slug: back!.slug, visibility: back!.frontmatter.visibility, read: await s.agentReads(back!.slug, 'zebrafish') }).toEqual({ slug: page!.slug, visibility: 'private', read: false });
      }, 180_000);

      test(`when its page gets another name or another part, ${mode}`, async () => {
        const s = await start(mode);
        const [page] = await s.say('My zebrafish note.');
        await s.set(page!.slug, 'visibility', 'private');
        const [renamed, ...others] = await s.say('Also the axolotl note.', { verified: true, chatType: 'direct' });
        expect(others).toEqual([]);
        expect(renamed!.slug).not.toBe(page!.slug);
        expect({ visibility: renamed!.frontmatter.visibility, read: await s.agentReads(renamed!.slug, 'zebrafish') }).toEqual({ visibility: 'private', read: false });
        const line = 'the quokka sleeps in the shade of the tree\n';
        await s.say(line.repeat(5_000), { verified: true, chatType: 'direct' });
        const parts = await s.say(line.repeat(5_000), { verified: true, chatType: 'direct' });
        expect(parts.length).toBeGreaterThan(1);
        for (const part of parts) expect({ slug: part.slug, visibility: part.frontmatter.visibility, read: await s.agentReads(part.slug, 'quokka') }).toEqual({ slug: part.slug, visibility: 'private', read: false });
      }, 180_000);

      test(`when one of its pages is deleted and when two become one, ${mode}`, async () => {
        const s = await start(mode);
        const line = 'the quokka sleeps in the shade of the tree\n';
        await s.say(line.repeat(5_000));
        const [first, second, ...others] = await s.say(line.repeat(5_000));
        expect(others).toEqual([]);
        await s.set(second!.slug, 'visibility', 'private');
        await s.remove(second!.slug);
        expect(await allowDeletedDay(engine, s.source, second!.slug)).not.toBeNull();
        const back = await s.say('Also the axolotl note.');
        expect(await Promise.all(back.map(async part => [part.slug, part.frontmatter.visibility, await s.agentReads(part.slug, 'quokka')]))).toEqual([[first!.slug, undefined, true], [second!.slug, 'private', false]]);
        await engine.setConfig('content_sanity.bytes_block', '4000000');
        try {
          const one = await s.say('And the zebrafish note.');
          expect(await Promise.all(one.map(async part => [part.slug, part.frontmatter.visibility, await s.agentReads(part.slug, 'quokka')]))).toEqual([[first!.slug, 'private', false]]);
        } finally { await engine.setConfig('content_sanity.bytes_block', '400000'); }
      }, 180_000);
    }

    test('when its earlier pages have two names or their numbers move', async () => {
      const s = await start('database');
      const page = async (slug: string, mark?: string) => {
        await engine.putPage(slug, { type: 'conversation', title: slug, compiled_truth: 'My zebrafish note.', timeline: '', frontmatter: mark ? { visibility: mark } : {} } as never, { sourceId: s.source });
        return slug;
      };
      const next = async (slugs: string[], stale: string[]) => {
        const parts = slugs.map((slug, i) => ({ slug, part: i + 1, body: 'text', content: '', frontmatter: {} as Record<string, unknown> }));
        await keepPartSettings(engine, s.source, parts as never, stale);
        return parts.map(part => part.frontmatter.visibility);
      };
      const at = (name: string) => `conversations/codex/2026-10-01/${name}`;
      const old = await page(at('old'));
      const newer = await page(at('newer'), 'private');
      expect(await next([at('last'), at('last-p2')], [old, newer])).toEqual(['private', 'private']);
      const oldSecond = await page(at('old-p2'), 'private');
      expect(await next([at('last'), at('last-p2')], [old, oldSecond])).toEqual([undefined, 'private']);
      const first = await page(at('long'));
      const third = await page(at('long-p3'), 'private');
      const fourth = await page(at('long-p4'));
      expect(await next([first, at('long-p2')], [third, fourth])).toEqual(['private', 'private']);
    }, 180_000);

    test('when somebody wrote a header into its file that nobody can read: the file stays as it is, and the run says why it stopped', async () => {
      const s = await start('repo');
      const [page] = await s.say('My zebrafish note.');
      await s.set(page!.slug, 'visibility', 'private');
      const file = join(s.root, `${page!.slug}.md`);
      const readable = readFileSync(file, 'utf8');
      const edited = `${readable.replace('---\n', '---js\n')}\nMy own quokka remark.\n`;
      writeFileSync(file, edited);
      await expect(s.say('Also the axolotl note.')).rejects.toThrow('Unsupported frontmatter language');
      expect(readFileSync(file, 'utf8')).toBe(edited);
      expect(await s.agentReads(page!.slug, 'zebrafish')).toBe(false);
      writeFileSync(file, edited.replace('---js\n', '---\n'));
      const [next] = await s.say('And the walrus note.');
      for (const text of ['axolotl', 'walrus', 'My own quokka remark.']) expect(next!.compiled_truth).toContain(text);
      expect({ visibility: next!.frontmatter.visibility, read: await s.agentReads(next!.slug, 'zebrafish') }).toEqual({ visibility: 'private', read: false });
    }, 180_000);
  });
}

for (const backend of testBackends()) registerSuite(backend);
