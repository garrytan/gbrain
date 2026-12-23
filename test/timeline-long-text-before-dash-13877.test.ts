/**
 * A dated line with a long paragraph before its first dash is one entry with its whole text (#13877): the page is saved by
 * sync, put_page and timeline-add, an entry stored under the older reading isn't doubled, and a file held for it before the
 * upgrade is imported by the next sync. Runs on PGLite and Postgres.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { parseTimelineEntries } from '../src/core/link-extraction.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { readGitHold, writeGitHold } from '../src/core/persistence/sync-holds.ts';
import { TIMELINE_SOURCE_MAX_BYTES } from '../src/core/timeline-citations.ts';
import { extractTimelineFromContent } from '../src/core/timeline-extract.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (root: string) => { git(root, 'add', '-A'); git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'notes'); };
const file = (title: string, ...events: string[]) => `---\ntype: concept\ntitle: ${title}\n---\n\nAn example page.\n\n## Timeline\n\n${events.map(event => `- ${event}`).join('\n')}\n`;
const sync = (engine: BrainEngine) => performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
const events = async (engine: BrainEngine, slug: string) => (await engine.getTimeline(slug, { sourceId: 'default' })).map(row => [row.source, row.summary, row.detail]);

/** `bytes` of words that don't compress, the same on every run. */
function words(bytes: number): string {
  let seed = 7, text = '';
  while (text.length < bytes) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const at = (seed >> 8) % 62;
    text += text.length % 9 === 8 ? ' ' : String.fromCharCode(at < 26 ? 97 + at : at < 52 ? 39 + at : at - 4);
  }
  return `${text.slice(0, bytes - 1)}x`;
}
const LONG = `${words(6000)} — sent by the team`;
/** Longer than the limit, but it compressed well enough to be stored as a source before. */
const REPEATED = 'The same well-known words. '.repeat(120).trim();

afterEach(() => installFaultHook(undefined));

test('both timeline readings keep a line whole when the text before its dash is over the limit', () => {
  const at = words(TIMELINE_SOURCE_MAX_BYTES), over = `é${at.slice(1)}`;
  const text = `- **2026-03-02** | ${at} — inside\n- **2026-03-03** | ${over} — outside\n`;
  const want = [{ date: '2026-03-02', source: at, summary: 'inside' }, { date: '2026-03-03', source: 'markdown', summary: `${over} — outside` }];
  expect(extractTimelineFromContent(text, 'notes/a')).toEqual(want.map(entry => ({ slug: 'notes/a', ...entry })));
  expect(parseTimelineEntries(text).map(({ date, source, summary }) => ({ date, source: source!, summary }))).toEqual(want);
});

describe.each(testBackends())('a long paragraph before the dash of a dated line on %s', backend => {
  const brain = (run: Parameters<typeof managedBrain>[0]) => managedBrain(run, {
    databaseUrl: backend === 'postgres' ? process.env.DATABASE_URL : undefined,
    setup: ({ root }) => { mkdirSync(join(root, 'notes')); git(root, 'init', '-q'); writeFileSync(join(root, 'notes/seed.md'), file('Seed', '**2026-01-01** | Start')); commit(root); },
  });
  const call = async (engine: BrainEngine, remote: boolean, tool: string, args: Record<string, unknown>) => {
    const result = await dispatchToolCall(engine, tool, args, { remote, transport: 'stdio', sourceId: 'default', takesHoldersAllowList: ['world'], config: { engine: engine.kind, embedding_disabled: true } } as never);
    return { failed: result.isError === true, body: JSON.parse(result.content[0]!.text) as Record<string, any> };
  };

  test('is saved whole by a sync, and so are the notes after it', () => brain(async ({ engine, root }) => {
    writeFileSync(join(root, 'notes/a.md'), file('A', '**2026-03-01** | Kickoff'));
    writeFileSync(join(root, 'notes/b.md'), file('B', `**2026-03-02** | ${LONG}`));
    writeFileSync(join(root, 'notes/c.md'), file('C', '**2026-03-03** | Phone call — Agreed on the date'));
    commit(root);
    expect((await sync(engine)).status).toBe('first_sync');
    expect(await events(engine, 'notes/a')).toEqual([['markdown', 'Kickoff', '']]);
    expect(await events(engine, 'notes/b')).toEqual([['markdown', LONG, '']]);
    expect(await events(engine, 'notes/c')).toEqual([['Phone call', 'Agreed on the date', '']]);
  }), 240_000);

  test('is saved whole by put_page and timeline-add, and the longest source fits', () => brain(async ({ engine }) => {
    const at = words(TIMELINE_SOURCE_MAX_BYTES);
    for (const remote of [false, true]) {
      const slug = `notes/put-${remote}`;
      expect(await call(engine, remote, 'put_page', { slug, content: file('Put', `**2026-03-02** | ${LONG}`, `**2026-03-01** | ${at} — inside`) })).toMatchObject({ failed: false });
      expect(await call(engine, remote, 'add_timeline_entry', { slug, date: '2026-03-04', summary: `Again: ${LONG}` })).toMatchObject({ failed: false });
      expect((await events(engine, slug)).map(([, summary]) => summary).sort()).toEqual([`Again: ${LONG}`, LONG, 'inside'].sort());
      const refused = await call(engine, remote, 'add_timeline_entry', { slug, date: '2026-03-05', summary: 'Call', source: `${at}y` });
      expect(refused).toMatchObject({ failed: true, body: { code: 'invalid_params' } });
      expect(JSON.stringify(refused.body)).toContain(`source is ${TIMELINE_SOURCE_MAX_BYTES + 1} bytes`);
      expect(await events(engine, slug)).toHaveLength(3);
      // A source copied from a read counts without the quote marks the read put around it.
      const read = (await call(engine, remote, 'get_timeline', { slug })).body as unknown as Array<{ date: string; source: string }>;
      const { source } = read.find(row => row.date.startsWith('2026-03-01'))!;
      expect(source.length > at.length).toBe(remote);
      expect(await call(engine, remote, 'add_timeline_entry', { slug, date: '2026-03-06', summary: 'Copied', source })).toMatchObject({ failed: false });
      expect((await events(engine, slug)).find(([, summary]) => summary === 'Copied')).toEqual([at, 'Copied', '']);
    }
  }), 240_000);

  test('replaces the entry the older reading stored', () => brain(async ({ engine, root }) => {
    const line = `**2026-03-02** | ${REPEATED} — end`;
    writeFileSync(join(root, 'notes/b.md'), file('B', line)); commit(root);
    await sync(engine);
    // What an earlier release stored for this line.
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(
      "UPDATE timeline_entries t SET source=$1, summary='end' FROM pages p WHERE p.id=t.page_id AND p.slug='notes/b'", [REPEATED]), TEST_WRITE_ATTRIBUTION));
    expect(await events(engine, 'notes/b')).toEqual([[REPEATED, 'end', '']]);
    writeFileSync(join(root, 'notes/b.md'), file('B', line, '**2026-03-06** | Second call')); commit(root);
    await sync(engine);
    expect((await events(engine, 'notes/b')).map(([source, summary]) => [source, summary]).sort()).toEqual([['markdown', 'Second call'], ['markdown', `${REPEATED} — end`]].sort());
  }), 240_000);

  test('is imported by the first sync after the upgrade when the file was held', () => brain(async ({ engine, root }) => {
    await sync(engine);
    writeFileSync(join(root, 'notes/b.md'), file('B', `**2026-03-02** | ${LONG}`)); commit(root);
    installFaultHook(async (point, detail) => {
      if (point === 'publication:before_commit' && detail.operation === 'submit_job') throw Object.assign(new Error('index row size 5088 exceeds btree version 4 maximum 2704'), { code: '54000' });
    });
    for (let run = 0; run < 3; run++) await sync(engine);
    installFaultHook(undefined);
    const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'");
    const hold = (await readGitHold(engine, 'default', incarnation, 'notes/b.md'))!;
    expect(hold.code).toBe('page_write_failed');
    const { version: _version, held_at: _held, updated_at: _updated, ...record } = hold;
    await writeGitHold(engine, { ...record, meta: { ...record.meta, write_failure: { ...record.meta.write_failure!, gbrain_version: '0.60.800.0' } } });
    await sync(engine);
    expect(await readGitHold(engine, 'default', incarnation, 'notes/b.md')).toBeNull();
    expect(await events(engine, 'notes/b')).toEqual([['markdown', LONG, '']]);
  }), 240_000);
});
