/**
 * Finishing the removal of a connector page whose item was deleted upstream (unmanaged Git-recorded sources): the file
 * leaves the checkout and the latest commit once Git accepts the commit, however many commits failed and however old
 * the item is by then. facts rows gbrain wrote and recorded never count as an operator's edit;
 * anything else always stays, and the item is remembered until its file is gone. Synthetic data only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { runImport } from '../src/commands/import.ts';
import { createStagedConnectorGitBatch, flushStagedConnectorGit, publishConnectorPage, type ConnectorPublishCtx } from '../src/core/connectors/api-source.ts';
import { connectorDbCursorKey, readConnectorDbCursor, writeConnectorDbCursor } from '../src/core/connectors/db-cursor.ts';
import { CONNECTOR_OWN_TEXT_OP } from '../src/core/connectors/own-text.ts';
import { requestHoldRetry } from '../src/core/connectors/item-holds-store.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { purgeStaleCheckpoints } from '../src/core/op-checkpoint.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { writeFactsToFence } from '../src/core/facts/fence-write.ts';
import { forgetFactInFence } from '../src/core/facts/forget.ts';
import { connectorFactsSession } from '../src/core/facts/retire.ts';
import { runMeetingsSync } from '../src/core/meetings/meetings-source.ts';
import { firefliesProvider } from '../src/core/meetings/providers/fireflies.ts';
import { parseMeetingsSourceConfig } from '../src/core/meetings/source-config.ts';
import { connectorIdentity } from '../src/core/persistence/connector-identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { runSlackSync } from '../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../src/core/slack/source-config.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { json, options } from './helpers/connector-fixture.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { slackFetch, slackTestToken, slackTs, type FakeSlack } from './helpers/slack-fixture.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-06-15T12:00:00Z');
const OWNER = 'owner@example.invalid';
const NOTE = '\n## My notes\n\nAlice Example asked for the quarterly numbers.\n';

interface FakeMeeting { id: string; title: string; at: number; overview: string }

function registerSuite(backend: TestBackend) {
  describe(`connector page removal after a failed commit [${backend}]`, () => {
    let engine: BrainEngine;
    let closePg: (() => Promise<void>) | undefined;
    let home: string;
    let repo: string;
    let hook: string;

    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    const inHead = (file: string) => git('ls-tree', '-r', '--name-only', 'HEAD').split('\n').includes(relative(repo, file));
    const failCommits = () => { writeFileSync(hook, '#!/bin/sh\nexit 1\n'); chmodSync(hook, 0o755); };
    const allowCommits = () => rmSync(hook, { force: true });

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), `gbrain-page-removal-${backend}-`));
      repo = join(home, 'brain');
      mkdirSync(repo, { recursive: true });
      git('init', '-q', '-b', 'main');
      git('config', 'user.email', 'test@example.invalid');
      git('config', 'user.name', 'Test Example');
      git('commit', '-q', '--allow-empty', '-m', 'init');
      hook = join(repo, '.git', 'hooks', 'pre-commit');
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        closePg = pg.close;
      } else {
        engine = await connectTemplateBrain(join(home, 'database'));
      }
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    }, 180_000);

    afterEach(() => allowCommits());

    afterAll(async () => {
      await disposePersistenceConsumer(engine);
      await engine.disconnect();
      await closePg?.();
      rmSync(home, { recursive: true, force: true });
    });

    async function createSource(id: string, config: Record<string, unknown>) {
      const dir = join(repo, id);
      mkdirSync(dir, { recursive: true });
      const full = { ...config, [config.kind === 'slack' ? 's_dir' : 'm_dir']: dir, federated: false };
      await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [id, dir, JSON.stringify(full)]);
      return { dir, config: full };
    }

    const livePages = async (sourceId: string) =>
      engine.executeRaw<{ slug: string; source_path: string }>('SELECT slug, source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY slug', [sourceId]);

    const activeFacts = async (sourceId: string) =>
      (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL ORDER BY fact', [sourceId])).map((r) => r.fact);

    async function meetingsSource(id: string, meetings: FakeMeeting[]) {
      const { dir, config } = await createSource(id, { kind: 'meetings', m_provider: 'fireflies', m_record: 'git' });
      const fetchImpl = async (_url: string, init: RequestInit) => {
        const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> };
        if (query.includes('GbrainUser')) return json({ data: { user: { user_id: `u-${id}`, email: OWNER, name: 'Owner Example' } } });
        if (query.includes('GbrainTranscripts')) {
          return json({ data: { transcripts: Number(variables.skip ?? 0) > 0 ? [] : meetings.map((m) => ({ id: m.id, title: m.title, date: m.at })) } });
        }
        const m = meetings.find((x) => x.id === variables.id);
        return json({ data: { transcript: m ? { id: m.id, title: m.title, date: m.at, duration: 30, organizer_email: OWNER, participants: [OWNER],
          meeting_attendees: [{ email: OWNER, displayName: 'Owner Example' }], summary: { overview: m.overview, action_items: [], keywords: [] } } : null } });
      };
      const cfg = parseMeetingsSourceConfig(config, '');
      const sync = (at: number, extra: Record<string, unknown> = {}) =>
        withEnv({ GBRAIN_HOME: home }, () => runMeetingsSync(engine, id, cfg, { ...options, ...extra }, {
          now: () => at,
          provider: firefliesProvider({ token: 'synthetic-local-key', userAgent: 'gbrain-test', fetchImpl: fetchImpl as never, sleep: async () => {}, now: () => at }),
        }));
      return { id, dir, cfg, sync };
    }

    async function addOwnFacts(sourceId: string, dir: string, slug: string, file: string, commit = true, facts = ['Alpha launch is in May']) {
      await withEnv({ GBRAIN_HOME: home }, () => writeFactsToFence(engine, { sourceId, localPath: dir, slug, resolutionSource: 'exact_page' } as never,
        facts.map((fact) => ({ fact, kind: 'fact', notability: 'high', source: 'sync:import', visibility: 'world', embedding: null, sessionId: connectorFactsSession(sourceId, slug) })) as never));
      expect(readFileSync(file, 'utf8')).toContain(facts[0]!);
      if (commit) git('commit', '-q', '-m', 'notes: facts', '--', file);
    }

    const importDir = (f: { id: string; dir: string }) =>
      withEnv({ GBRAIN_HOME: home }, () => runImport(engine, [f.dir, '--source', f.id, '--no-embed']));

    async function cursorKey(sourceId: string) {
      const [source] = await engine.executeRaw<{ incarnation: string; local_path: string; config: Record<string, unknown> }>('SELECT incarnation::text AS incarnation, local_path, config FROM sources WHERE id=$1', [sourceId]);
      return connectorDbCursorKey(sourceId, source!.incarnation, connectorIdentity(source!.config.kind as 'meetings' | 'slack', source!.config, source!.local_path));
    }
    const state = async (sourceId: string) => (await readConnectorDbCursor(engine, await cursorKey(sourceId))).state as Record<string, any>;

    async function stderrOf<T>(fn: () => Promise<T>): Promise<{ result: T; stderr: string }> {
      let stderr = '';
      const original = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array) => { stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'); return true; }) as typeof process.stderr.write;
      try { return { result: await fn(), stderr }; } finally { process.stderr.write = original; }
    }

    /** A meetings source with one meeting to delete (its page carries its own facts table) and one that stays. */
    async function fenced(id: string, commit = true) {
      const meetings: FakeMeeting[] = [
        { id: `${id}-a`, title: `${id} alpha`, at: NOW - DAY, overview: 'Alpha v1.' },
        { id: `${id}-b`, title: `${id} keeper`, at: NOW - DAY + 60_000, overview: 'Keeper.' },
      ];
      const src = await meetingsSource(id, meetings);
      await src.sync(NOW);
      const page = (await livePages(id)).find((p) => p.source_path.includes('alpha'))!;
      const file = join(src.dir, page.source_path);
      await addOwnFacts(id, src.dir, page.slug, file, commit);
      const expectGone = async () => {
        expect(existsSync(file)).toBe(false);
        expect(inHead(file)).toBe(false);
        expect(git('status', '--porcelain', '--', file)).toBe('');
        expect((await livePages(id)).map((p) => p.source_path)).toEqual([expect.stringContaining('keeper')]);
        expect(await activeFacts(id)).toEqual([]);
        expect(Object.keys((await state(id)).seen)).not.toContain(`${id}-a`);
      };
      return { ...src, meetings, page, file, expectGone };
    }

    test('a commit that fails once is finished by the next sync, with the page facts retired meanwhile', async () => {
      const f = await fenced('m-once');
      f.meetings.shift();
      failCommits();
      const failed = await f.sync(NOW + HOUR);
      expect(failed.failedFiles).toBe(1);
      expect(existsSync(f.file)).toBe(true);
      expect(await activeFacts(f.id)).toEqual([]);
      allowCommits();
      expect((await f.sync(NOW + 2 * HOUR)).deleted).toBe(1);
      await f.expectGone();
      expect((await f.sync(NOW + 3 * HOUR)).status).toBe('up_to_date');
    });

    test('the meeting is remembered through repeated failures and past the lookback, then its file goes', async () => {
      const f = await fenced('m-many');
      f.meetings.shift();
      failCommits();
      for (const hours of [1, 2, 3, 24, 24 * 5, 24 * 20, 24 * 40]) {
        const run = await f.sync(NOW + hours * HOUR);
        expect(run.failedFiles).toBe(1);
        expect((await state(f.id)).seen['m-many-a']).toMatchObject({ path: f.page.source_path, deleting: expect.any(String) });
        expect(existsSync(f.file)).toBe(true);
      }
      allowCommits();
      expect((await f.sync(NOW + 41 * DAY)).deleted).toBe(1);
      await f.expectGone();
    });

    test('a deletion an earlier release held and forgot is finished when the held meeting is retried', async () => {
      const f = await fenced('m-held');
      f.meetings.shift();
      failCommits();
      for (const hours of [1, 2, 3]) await f.sync(NOW + hours * HOUR);
      const { ['m-held-a']: _forgotten, ...seen } = (await state(f.id)).seen;
      await writeConnectorDbCursor(engine, await cursorKey(f.id), { ...await state(f.id), seen });
      allowCommits();
      const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [f.id]);
      await requestHoldRetry(engine, f.id, source!.incarnation, ['m-held-a']);
      expect((await f.sync(NOW + 40 * DAY)).deleted).toBe(1);
      await f.expectGone();
    });

    test('with no failed commit: repeated upstream corrections apply and a later deletion removes the file', async () => {
      const f = await fenced('m-fix');
      for (const [hours, overview] of [[1, 'Alpha v2.'], [2, 'Alpha v3.']] as const) {
        f.meetings[0]!.overview = overview;
        const run = await f.sync(NOW + hours * HOUR);
        expect(run.failedFiles ?? 0).toBe(0);
        expect(run.modified).toBe(1);
        expect(readFileSync(f.file, 'utf8')).toContain(overview);
      }
      f.meetings[0]!.overview = 'Alpha v4.';
      await addOwnFacts(f.id, f.dir, f.page.slug, f.file, true, ['Alpha moved to June']);
      expect((await f.sync(NOW + 3 * HOUR)).modified).toBe(1);
      expect(git('status', '--porcelain', '--', f.file)).not.toBe('');
      f.meetings.shift();
      expect((await f.sync(NOW + 4 * HOUR)).deleted).toBe(1);
      await f.expectGone();
    });

    test('facts gbrain extracted onto the page and has not committed do not keep the file', async () => {
      const f = await fenced('m-extract', false);
      expect(git('diff', '--', f.file)).toContain('Alpha launch is in May');
      f.meetings.shift();
      expect((await f.sync(NOW + HOUR)).deleted).toBe(1);
      await f.expectGone();
    });

    test('a file already missing from the checkout still leaves the latest commit', async () => {
      const f = await fenced('m-missing');
      rmSync(f.file);
      f.meetings.shift();
      failCommits();
      expect((await f.sync(NOW + HOUR)).failedFiles).toBe(1);
      allowCommits();
      expect((await f.sync(NOW + 2 * HOUR)).deleted).toBe(1);
      await f.expectGone();
    });

    test.each([['missing from', 'm-broken'], ['still in', 'm-broken-disk']])('a deletion Git cannot answer for is not forgotten, the file %s the checkout', async (where, id) => {
      const f = await fenced(id);
      if (where === 'missing from') rmSync(f.file);
      f.meetings.shift();
      const head = join(repo, '.git', 'HEAD');
      const ref = readFileSync(head, 'utf8');
      writeFileSync(head, `${'0'.repeat(39)}1\n`);
      try {
        expect((await f.sync(NOW + HOUR)).failedFiles).toBe(1);
        expect((await livePages(f.id)).length).toBe(2);
      } finally {
        writeFileSync(head, ref);
      }
      expect((await f.sync(NOW + 2 * HOUR)).deleted).toBe(1);
      await f.expectGone();
    });

    test('a meeting that is back upstream after a failed deletion keeps its page and file', async () => {
      const f = await fenced('m-back');
      const [alpha] = f.meetings.splice(0, 1);
      failCommits();
      await f.sync(NOW + HOUR);
      allowCommits();
      f.meetings.push(alpha!);
      for (const hours of [2, 24 * 30]) expect((await f.sync(NOW + hours * HOUR)).deleted).toBe(0);
      expect(existsSync(f.file)).toBe(true);
      expect(inHead(f.file)).toBe(true);
      expect((await livePages(f.id)).length).toBe(2);
    });

    test('an operator note added after a failed commit stays; discarding it finishes the removal', async () => {
      const f = await fenced('m-note');
      f.meetings.shift();
      failCommits();
      await f.sync(NOW + HOUR);
      allowCommits();
      appendFileSync(f.file, NOTE);
      const kept = await stderrOf(() => f.sync(NOW + 2 * HOUR));
      expect(kept.result.deleted).toBe(1);
      expect(kept.result.failedFiles ?? 0).toBe(0);
      expect(kept.stderr).toContain(`${f.page.source_path} was removed upstream`);
      expect(kept.stderr).toContain('uncommitted local edits');
      for (const days of [1, 30]) {
        const again = await stderrOf(() => f.sync(NOW + days * DAY));
        expect(again.result.status).toBe('up_to_date');
        expect(again.stderr).not.toContain('was removed upstream');
        expect(readFileSync(f.file, 'utf8')).toContain(NOTE);
        expect((await state(f.id)).seen['m-note-a'].deleting).toEqual(expect.any(String));
      }
      git('checkout', '--', f.file);
      await f.sync(NOW + 31 * DAY);
      await f.expectGone();
    });

    for (const [when, days, renamed] of [['inside', 1, false], ['outside', 30, true]] as const) {
      test(`a meeting back upstream ${when} the lookback, after its file was kept, is published again and never removed`, async () => {
        const f = await fenced(`m-return-${when}`);
        const [meeting] = f.meetings.splice(0, 1);
        appendFileSync(f.file, NOTE);
        expect((await f.sync(NOW + HOUR)).deleted).toBe(1);
        f.meetings.push(renamed ? { ...meeting!, title: 'Renamed while away' } : meeting!);
        for (const hours of [0, 1]) await f.sync(NOW + days * DAY + hours * HOUR);
        expect(readFileSync(f.file, 'utf8')).toContain(NOTE);
        expect((await livePages(f.id)).length).toBe(1);
        git('checkout', '--', f.file);
        for (const hours of [2, 3]) expect((await f.sync(NOW + days * DAY + hours * HOUR)).deleted).toBe(0);
        expect((await livePages(f.id)).map((p) => p.source_path)).toContain(f.page.source_path);
        expect((await livePages(f.id)).length).toBe(2);
        expect(readFileSync(f.file, 'utf8')).toContain('Alpha v1.');
        expect(git('status', '--porcelain', '--', f.file)).toBe('');
        expect((await state(f.id)).seen[`${f.id}-a`]?.deleting).toBeUndefined();
      });
    }

    test('an operator who commits the kept file keeps it', async () => {
      const f = await fenced('m-commit');
      f.meetings.shift();
      appendFileSync(f.file, NOTE);
      await f.sync(NOW + HOUR);
      git('commit', '-q', '-m', 'notes: keep mine', '--', f.file);
      for (const hours of [2, 3]) await f.sync(NOW + hours * HOUR);
      expect(readFileSync(f.file, 'utf8')).toContain(NOTE);
      expect(inHead(f.file)).toBe(true);
      expect((await state(f.id)).seen[`${f.id}-a`]).toBeUndefined();
    });

    test('a kept file the operator commits and then moves is not removed from the latest commit', async () => {
      const f = await fenced('m-moved');
      f.meetings.shift();
      appendFileSync(f.file, NOTE);
      await f.sync(NOW + HOUR);
      git('commit', '-q', '-m', 'notes: keep mine', '--', f.file);
      rmSync(f.file);
      for (const hours of [2, 3]) await f.sync(NOW + hours * HOUR);
      expect(inHead(f.file)).toBe(true);
    });

    test('a version the operator commits between a failed removal and its retry stays', async () => {
      const f = await fenced('m-rewrite');
      f.meetings.shift();
      failCommits();
      await f.sync(NOW + HOUR);
      allowCommits();
      writeFileSync(f.file, '# My own page\n');
      git('commit', '-q', '-m', 'notes: my own page', '--', f.file);
      for (const hours of [2, 3]) await f.sync(NOW + hours * HOUR);
      expect(readFileSync(f.file, 'utf8')).toBe('# My own page\n');
      expect(inHead(f.file)).toBe(true);
      expect((await livePages(f.id)).length).toBe(1);
      expect((await state(f.id)).seen[`${f.id}-a`]).toBeUndefined();
    });

    test('gbrain facts rows another writer commits after a failed removal do not keep the file', async () => {
      const f = await fenced('m-swept');
      f.meetings.shift();
      failCommits();
      await f.sync(NOW + HOUR);
      allowCommits();
      expect(git('diff', '--', f.file)).toContain('retired: the meeting was deleted upstream');
      git('commit', '-q', '-m', 'brain: nightly', '--', f.file);
      expect((await f.sync(NOW + 2 * HOUR)).deleted).toBe(1);
      await f.expectGone();
    });

    test('a page the operator puts at a kept path, commits and imports is not the deleted item', async () => {
      const f = await fenced('m-replaced');
      f.meetings.shift();
      appendFileSync(f.file, NOTE);
      await f.sync(NOW + HOUR);
      writeFileSync(f.file, '---\ntype: note\ntitle: Mine\n---\n\nAlice Example owns this.\n');
      git('commit', '-q', '-m', 'notes: mine', '--', f.file);
      await importDir(f);
      expect((await livePages(f.id)).length).toBe(2);
      for (const hours of [2, 3]) await f.sync(NOW + hours * HOUR);
      expect(readFileSync(f.file, 'utf8')).toContain('Alice Example owns this.');
      expect(inHead(f.file)).toBe(true);
      expect((await livePages(f.id)).length).toBe(2);
    });

    test.each([['restored', false], ['missing', true]])('an edit that is only staged stays, the working file %s', async (_name, missing) => {
      const f = await fenced(`m-staged-${missing}`);
      const committed = readFileSync(f.file, 'utf8');
      appendFileSync(f.file, NOTE);
      git('add', '--', f.file);
      if (missing) rmSync(f.file); else writeFileSync(f.file, committed);
      f.meetings.shift();
      for (const hours of [1, 2]) await f.sync(NOW + hours * HOUR);
      expect(git('show', `:${relative(repo, f.file)}`)).toContain(NOTE);
      expect(inHead(f.file)).toBe(true);
      git('restore', '--staged', '--worktree', '--', f.file);
      await f.sync(NOW + 3 * HOUR);
      await f.expectGone();
    });

    test('a run interrupted after it kept a file does not take a later commit for the page', async () => {
      const f = await fenced('m-interrupted', false);
      git('commit', '-q', '-m', 'meetings(m-interrupted): alpha', '--', f.file);
      f.meetings.shift();
      appendFileSync(f.file, NOTE);
      const remove = engine.deletePages.bind(engine);
      engine.deletePages = async (...args) => { await remove(...args); throw Object.assign(new Error('interrupted'), { name: 'AbortError' }); };
      try { await f.sync(NOW + HOUR).catch(() => undefined); } finally { engine.deletePages = remove; }
      expect((await livePages(f.id)).length).toBe(1);
      git('commit', '-q', '--amend', '--no-edit', '--', f.file);
      for (const hours of [2, 3]) await f.sync(NOW + hours * HOUR);
      expect(readFileSync(f.file, 'utf8')).toContain(NOTE);
      expect(inHead(f.file)).toBe(true);
    });

    test('a committed file whose page the operator deleted from the brain stays when they committed it last', async () => {
      const f = await fenced('m-unpaged');
      appendFileSync(f.file, NOTE);
      git('commit', '-q', '-m', 'notes: keep mine', '--', f.file);
      await engine.deletePages([f.page.slug], { sourceId: f.id });
      f.meetings.shift();
      for (const hours of [1, 2]) await f.sync(NOW + hours * HOUR);
      expect(inHead(f.file)).toBe(true);
      expect(readFileSync(f.file, 'utf8')).toContain(NOTE);
    });

    test('an operator who folds the kept edit into the connector commit keeps it', async () => {
      const f = await fenced('m-amend', false);
      git('commit', '-q', '-m', 'meetings(m-amend): alpha', '--', f.file);
      f.meetings.shift();
      appendFileSync(f.file, NOTE);
      await f.sync(NOW + HOUR);
      git('commit', '-q', '--amend', '--no-edit', '--', f.file);
      for (const days of [1, 30]) await f.sync(NOW + days * DAY);
      expect(readFileSync(f.file, 'utf8')).toContain(NOTE);
      expect(inHead(f.file)).toBe(true);
    });

    const importedEdits: Array<[string, boolean, (text: string, slug: string) => string]> = [
      ['a row struck with a reason of their own', true, (text) => text.replace('| Alpha launch is in May |', '| ~~Alpha launch is in May~~ |').replace('| sync:import |  |', '| sync:import | retired: moved, ask the team |')],
      ['a dated row struck with a reason of their own', true, (text) => text.replace('| Alpha launch is in May |', '| ~~Alpha launch is in May~~ |').replace('|  | sync:import |  |', '| 2026-06-15 | sync:import | retired: the meeting changed upstream, ask the team |')],
      ['a reworded extracted row', false, (text) => text.replace('Alpha launch is in May', 'Alpha launch is in July')],
      ['a private mark on an extracted row', false, (text) => text.replace('| world | high |', '| private | high |')],
      ['a note on an extracted row', false, (text) => text.replace('| sync:import |  |', '| sync:import | per Alice |')],
      ['a note after the page name on an extracted row', false, (text, slug) => text.replace('| sync:import |  |', `| sync:import | ${slug} per Alice |`)],
      ['words in the claim period cell', false, (text) => text.replace('| source | context |', '| source | context | claim_metric | claim_value | claim_unit | claim_period |')
        .replace('|--------|---------|', '|--------|---------|---|---|---|---|').replace('| sync:import |  |', '| sync:import |  |  |  |  | per Alice |')],
      ['a source of their own on an extracted row', false, (text) => text.replace('| sync:import |', '| per Alice on a call |')],
      ['a bare strike on an extracted row', false, (text) => text.replace('| Alpha launch is in May |', '| ~~Alpha launch is in May~~ |')],
      ['words in the row number cell', false, (text) => text.replace('| 1 | Alpha', '| 1 per Alice | Alpha')],
    ];
    for (const [index, [name, committed, edit]] of importedEdits.entries()) {
      test.each([['imported', false], ['imported and reconciled', true]] as Array<[string, boolean]>)(`${name} is an operator edit even once %s`, async (_name, reconcile) => {
        const f = await fenced(`m-imp${index}-${reconcile}`, committed);
        const edited = edit(readFileSync(f.file, 'utf8'), f.page.slug);
        expect(edited).not.toBe(readFileSync(f.file, 'utf8'));
        writeFileSync(f.file, edited);
        await importDir(f);
        if (reconcile) await runExtractFacts(engine, { sourceId: f.id, slugs: [f.page.slug] });
        f.meetings.shift();
        for (const hours of [1, 2]) await f.sync(NOW + hours * HOUR);
        const kept = readFileSync(f.file, 'utf8');
        for (const cell of ['ask the team', 'in July', '| private |', 'per Alice', '~~Alpha launch is in May~~']) if (edited.includes(cell)) expect(kept).toContain(cell);
        expect(inHead(f.file)).toBe(true);
        expect((await state(f.id)).seen[`${f.id}-a`].deleting).toEqual(expect.any(String));
      });
    }

    test('facts gbrain extracted, reconciled and retired for a correction do not keep the file', async () => {
      const f = await fenced('m-reconciled', false);
      await runExtractFacts(engine, { sourceId: f.id, slugs: [f.page.slug] });
      f.meetings[0]!.overview = 'Alpha v2.';
      expect((await f.sync(NOW + HOUR)).modified).toBe(1);
      await runExtractFacts(engine, { sourceId: f.id, slugs: [f.page.slug] });
      f.meetings.shift();
      expect((await f.sync(NOW + 2 * HOUR)).deleted).toBe(1);
      await f.expectGone();
    });

    test('a forgotten row whose reason the operator gave stays with the file', async () => {
      const f = await fenced('m-forgot');
      const [fact] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id=$1', [f.id]);
      await withEnv({ GBRAIN_HOME: home }, () => forgetFactInFence(engine, Number(fact!.id), { sourceId: f.id, reason: 'Alice moved the launch' }));
      expect(readFileSync(f.file, 'utf8')).toContain('Alice moved the launch');
      f.meetings.shift();
      await f.sync(NOW + HOUR);
      expect(readFileSync(f.file, 'utf8')).toContain('Alice moved the launch');
    });

    test('a changed meeting back upstream long after a failed removal gets its missing file and new text', async () => {
      const f = await fenced('m-late');
      const [alpha] = f.meetings.splice(0, 1);
      rmSync(f.file);
      failCommits();
      await f.sync(NOW + HOUR);
      allowCommits();
      f.meetings.push({ ...alpha!, overview: 'Alpha v2.' });
      for (const days of [40, 41]) await f.sync(NOW + days * DAY);
      expect(readFileSync(f.file, 'utf8')).toContain('Alpha v2.');
      expect((await state(f.id)).seen[`${f.id}-a`]?.deleting).toBeUndefined();
    });

    test('a returned meeting blocked by an operator edit stays reported after it leaves the lookback', async () => {
      const f = await fenced('m-blocked');
      const [alpha] = f.meetings.splice(0, 1);
      appendFileSync(f.file, NOTE);
      await f.sync(NOW + HOUR);
      f.meetings.push(alpha!);
      for (const hours of [2, 3, 4]) expect((await f.sync(NOW + hours * HOUR)).failedFiles).toBe(1);
      for (const days of [30, 31]) expect((await f.sync(NOW + days * DAY)).connectorHolds?.held).toBe(1);
      expect(readFileSync(f.file, 'utf8')).toContain(NOTE);
    });

    const handEdits: Array<[string, (text: string) => string]> = [
      ['a reworded claim', (text) => text.replace('Alpha launch is in May', 'Alpha launch is in July')],
      ['an added row', (text) => text.replace('<!--- gbrain:facts:end -->', '| 2 | Alice owns the launch | fact | 1.0 | world | high |  |  | notes |  |\n<!--- gbrain:facts:end -->')],
      ['a note in a struck row', (text) => text.replace('retired: the meeting changed upstream', 'retired: the meeting changed upstream, ask Alice')],
      ['a row struck by hand', (text) => text.replace('| Alpha launch is in May |', '| ~~Alpha launch is in May~~ |').replace('| sync:import |  |', '| sync:import | retired: wrong |')],
      ['a removed row', (text) => text.replace(/^\| 1 \|.*\n/m, '')],
    ];
    for (const [index, [name, edit]] of handEdits.entries()) {
      test(`${name} in the facts table is an operator edit and stays`, async () => {
        const f = await fenced(`m-hand${index}`);
        if (name.includes('struck row')) {
          f.meetings[0]!.overview = 'Alpha v2.';
          await f.sync(NOW + HOUR);
        }
        const edited = edit(readFileSync(f.file, 'utf8'));
        expect(edited).not.toBe(readFileSync(f.file, 'utf8'));
        writeFileSync(f.file, edited);
        f.meetings.shift();
        const kept = await stderrOf(() => f.sync(NOW + 2 * HOUR));
        expect(kept.stderr).toContain('uncommitted local edits');
        expect(readFileSync(f.file, 'utf8')).toBe(edited);
        expect((await state(f.id)).seen[`${f.id}-a`].deleting).toEqual(expect.any(String));
      });
    }

    async function userFact(f: { id: string; dir: string; page: { slug: string } }, fact: string, visibility: 'world' | 'private') {
      await withEnv({ GBRAIN_HOME: home }, () => writeFactsToFence(engine, { sourceId: f.id, localPath: f.dir, slug: f.page.slug, resolutionSource: 'exact_page' } as never,
        [{ fact, kind: 'fact', notability: 'high', source: 'user', visibility, embedding: null, sessionId: 'chat-1' }] as never));
    }

    test.each(['world', 'private'] as const)('a %s fact the user stated and has not committed is never committed by a correction, and stays with the file on deletion', async (visibility) => {
      const f = await fenced(`m-said-${visibility}`);
      await userFact(f, 'Alice prefers mornings', visibility);
      f.meetings[0]!.overview = 'Alpha v2.';
      expect((await f.sync(NOW + HOUR)).failedFiles).toBe(1);
      expect(readFileSync(f.file, 'utf8')).toContain('Alice prefers mornings');
      expect(git('log', '-p', '--', f.file)).not.toContain('Alice prefers mornings');
      await addOwnFacts(f.id, f.dir, f.page.slug, f.file, false, ['Alpha has a new owner']);
      f.meetings.shift();
      for (const hours of [2, 3]) await f.sync(NOW + hours * HOUR);
      expect(readFileSync(f.file, 'utf8')).toContain('Alice prefers mornings');
      expect(git('log', '-p', '--', f.file)).not.toContain('Alice prefers mornings');
    });

    const ownRecord = async (f: { id: string; page: { slug: string } }) =>
      (await engine.executeRaw<{ texts: string[] }>('SELECT completed_keys AS texts FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [CONNECTOR_OWN_TEXT_OP, `${f.id}:${f.page.slug}`]))[0]?.texts;

    test('what gbrain wrote is recorded as hashes only, outlives checkpoint cleanup and goes with the page', async () => {
      const f = await fenced('m-record', false);
      expect(await ownRecord(f)).toEqual([expect.stringMatching(/^[0-9a-f]{40}:[0-9a-f]{64}$/)]);
      await engine.executeRaw(`UPDATE op_checkpoints SET updated_at=now() - interval '90 days' WHERE op=$1`, [CONNECTOR_OWN_TEXT_OP]);
      await purgeStaleCheckpoints(engine);
      expect(await ownRecord(f)).toHaveLength(1);
      f.meetings.shift();
      expect((await f.sync(NOW + HOUR)).deleted).toBe(1);
      await f.expectGone();
      expect(await ownRecord(f)).toBeUndefined();
    });

    test.each([['missing', null], ['unreadable', '[{"text":1}]'], ['for another text', `["${'0'.repeat(40)}:${'0'.repeat(64)}"]`]])('gbrain facts whose record is %s keep the file, and the deletion stays pending', async (_name, record) => {
      const f = await fenced(`m-norecord-${String(record).length}`, false);
      if (record === null) await engine.executeRaw('DELETE FROM op_checkpoints WHERE op=$1', [CONNECTOR_OWN_TEXT_OP]);
      else await engine.executeRaw('UPDATE op_checkpoints SET completed_keys=$1::text::jsonb WHERE op=$2', [record, CONNECTOR_OWN_TEXT_OP]);
      const text = readFileSync(f.file, 'utf8');
      f.meetings.shift();
      const kept = await stderrOf(() => f.sync(NOW + HOUR));
      expect(kept.stderr).toContain('uncommitted local edits');
      expect(readFileSync(f.file, 'utf8')).toContain(text.slice(0, text.indexOf('<!---')));
      expect(readFileSync(f.file, 'utf8')).toContain('Alpha launch is in May');
      git('checkout', '--', f.file);
      await f.sync(NOW + 2 * HOUR);
      await f.expectGone();
    });

    test('gbrain facts written on top of an uncommitted note never make the note its own', async () => {
      const f = await fenced('m-ontop');
      appendFileSync(f.file, NOTE);
      await importDir(f);
      await addOwnFacts(f.id, f.dir, f.page.slug, f.file, false, ['Alpha has a new owner']);
      f.meetings.shift();
      for (const hours of [1, 2]) await f.sync(NOW + hours * HOUR);
      expect(readFileSync(f.file, 'utf8')).toContain(NOTE.trim());
      expect(inHead(f.file)).toBe(true);
    });

    test('a committed note taken back out of the branch before the deletion stays in the file', async () => {
      const f = await fenced('m-reset');
      appendFileSync(f.file, NOTE);
      git('commit', '-q', '-m', 'notes: mine', '--', f.file);
      await importDir(f);
      await addOwnFacts(f.id, f.dir, f.page.slug, f.file, false, ['Alpha has a new owner']);
      git('reset', '-q', 'HEAD~1');
      f.meetings.shift();
      for (const hours of [1, 2]) await f.sync(NOW + hours * HOUR);
      expect(readFileSync(f.file, 'utf8')).toContain(NOTE.trim());
    });

    test.each([['git mv', true], ['a staged copy', false]])('an edit staged only at the new name survives the removal of the old one, after %s', async (_name, moved) => {
      const f = await fenced(`m-renamed-${moved}`);
      const committed = readFileSync(f.file, 'utf8');
      const mine = join(repo, `mine-${moved}.md`);
      if (moved) git('mv', f.file, mine); else writeFileSync(mine, committed);
      writeFileSync(mine, committed + NOTE);
      git('add', '--', mine);
      writeFileSync(mine, committed);
      f.meetings.shift();
      for (const hours of [1, 2]) await f.sync(NOW + hours * HOUR);
      expect(git('show', `:${relative(repo, mine)}`)).toContain(NOTE.trim());
      expect(inHead(mine)).toBe(false);
      expect(readFileSync(mine, 'utf8')).toBe(committed);
      await f.expectGone();
      git('rm', '-q', '-f', '--cached', '--', mine);
      rmSync(mine);
    });

    for (const missing of [false, true]) {
      const where = missing ? 'missing' : 'restored';
      test(`an edit that is only staged, the working file ${where}, is not replaced by a correction or a return`, async () => {
        const f = await fenced(`m-staged-back-${missing}`);
        const committed = readFileSync(f.file, 'utf8');
        const stage = () => {
          writeFileSync(f.file, committed + NOTE);
          git('add', '--', f.file);
          if (missing) rmSync(f.file); else writeFileSync(f.file, committed);
        };
        const staged = () => git('show', `:${relative(repo, f.file)}`);
        stage();
        f.meetings[0]!.overview = 'Alpha v2.';
        expect((await f.sync(NOW + HOUR)).failedFiles).toBe(1);
        expect(staged()).toContain(NOTE.trim());
        const [alpha] = f.meetings.splice(0, 1);
        await f.sync(NOW + 2 * HOUR);
        f.meetings.push({ ...alpha!, overview: 'Alpha v1.' });
        expect((await f.sync(NOW + 3 * HOUR)).failedFiles).toBe(1);
        expect(staged()).toContain(NOTE.trim());
      });
    }

    for (const [name, prepare] of [
      ['committed', async () => {}],
      ['committed and imported', async (f: { id: string; dir: string }) => importDir(f)],
      ['committed and moved away', async (f: { file: string }) => rmSync(f.file)],
    ] as Array<[string, (f: { id: string; dir: string; file: string }) => Promise<unknown>]>) {
      test(`a version ${name} after the deletion was found is not replaced when the meeting returns`, async () => {
        const f = await fenced(`m-later-${name.replace(/ /g, '-')}`);
        const [alpha] = f.meetings.splice(0, 1);
        appendFileSync(f.file, NOTE);
        await f.sync(NOW + HOUR);
        git('commit', '-q', '-m', 'notes: keep mine', '--', f.file);
        await prepare(f);
        f.meetings.push({ ...alpha!, overview: 'Alpha v2.' });
        expect((await f.sync(NOW + 2 * HOUR)).failedFiles).toBe(1);
        expect(git('show', `HEAD:${relative(repo, f.file)}`)).toContain(NOTE.trim());
      });
    }

    test('a facts cycle between a failed removal and its retry does not strand the file', async () => {
      const f = await fenced('m-cycle', false);
      f.meetings.shift();
      failCommits();
      await f.sync(NOW + HOUR);
      allowCommits();
      await runExtractFacts(engine, { sourceId: f.id, slugs: [f.page.slug] });
      await f.sync(NOW + 2 * HOUR);
      await f.expectGone();
    });

    test('a retry of a held deletion with no record keeps a version the operator committed meanwhile', async () => {
      const f = await fenced('m-held-later');
      f.meetings.shift();
      failCommits();
      for (const hours of [1, 2, 3]) await f.sync(NOW + hours * HOUR);
      const { ['m-held-later-a']: _forgotten, ...seen } = (await state(f.id)).seen;
      await writeConnectorDbCursor(engine, await cursorKey(f.id), { ...await state(f.id), seen });
      allowCommits();
      appendFileSync(f.file, NOTE);
      git('commit', '-q', '-m', 'notes: keep mine', '--', f.file);
      const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [f.id]);
      await requestHoldRetry(engine, f.id, source!.incarnation, ['m-held-later-a']);
      expect((await f.sync(NOW + 40 * DAY)).deleted).toBe(1);
      expect(readFileSync(f.file, 'utf8')).toContain(NOTE.trim());
      expect(inHead(f.file)).toBe(true);
    });

    async function withBrokenGit<T>(fn: () => Promise<T>): Promise<T> {
      const head = join(repo, '.git', 'HEAD');
      const ref = readFileSync(head, 'utf8');
      writeFileSync(head, `${'0'.repeat(39)}1\n`);
      try { return await fn(); } finally { writeFileSync(head, ref); }
    }

    test('a deletion found at the end of the lookback while Git is broken is still finished later, and a commit made meanwhile stays', async () => {
      const f = await fenced('m-edge');
      f.meetings.shift();
      expect((await withBrokenGit(() => f.sync(NOW + 40 * DAY))).failedFiles).toBe(1);
      expect((await state(f.id)).seen['m-edge-a'].deleting).toBeNull();
      expect((await f.sync(NOW + 41 * DAY)).deleted).toBe(1);
      expect(existsSync(f.file)).toBe(false);
      expect(inHead(f.file)).toBe(false);

      const g = await fenced('m-edge-mine');
      g.meetings.shift();
      await withBrokenGit(() => g.sync(NOW + HOUR));
      appendFileSync(g.file, NOTE);
      git('commit', '-q', '-m', 'notes: keep mine', '--', g.file);
      await g.sync(NOW + 2 * HOUR);
      expect(readFileSync(g.file, 'utf8')).toContain(NOTE.trim());
    });

    test('a kept file whose recorded version was pruned from Git does not block the source', async () => {
      const f = await fenced('m-pruned');
      f.meetings.shift();
      failCommits();
      await f.sync(NOW + HOUR);
      allowCommits();
      git('commit', '-q', '-m', 'brain: nightly', '--', f.file);
      const saved = await state(f.id);
      saved.seen['m-pruned-a'].deleting = 'f'.repeat(40);
      await writeConnectorDbCursor(engine, await cursorKey(f.id), saved);
      expect((await f.sync(NOW + 2 * HOUR)).failedFiles ?? 0).toBe(0);
      expect(inHead(f.file)).toBe(true);
      expect((await livePages(f.id)).length).toBe(1);
    });

    async function slackSource(id: string, extra: Record<string, unknown> = {}, maxRequests?: number) {
      const fake: FakeSlack = { teamId: `T${id.toUpperCase().replace(/\W/g, '')}`, users: { UALICE0001: { name: 'Alice Example' } }, calls: [],
        channels: [{ id: 'CGENERAL01', name: 'general', messages: [{ ts: slackTs(NOW - DAY, 1), user: 'UALICE0001', text: 'Launch notes.' }] }] };
      const { dir, config } = await createSource(id, { kind: 'slack', s_channels: ['CGENERAL01'], s_record: 'git', ...extra });
      const cfg = parseSlackSourceConfig(config, '');
      const sync = (at: number, limit = maxRequests) => withEnv({ GBRAIN_HOME: home }, () => runSlackSync(engine, id, cfg, options, {
        now: () => at, api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: slackFetch(fake) as never, sleep: async () => {}, now: () => at, maxRequests: limit }) }));
      await sync(NOW, undefined);
      const page = (await livePages(id))[0]!;
      return { id, dir, sync, fake, channel: fake.channels[0]!, page, file: join(dir, page.source_path) };
    }

    test.each(['database', 'git'])('an emptied Slack day on a %s source is removed without another history read', async (record) => {
      const s = await slackSource(`s-budget-${record}`, { s_record: record });
      s.channel.messages = [];
      s.fake.calls.length = 0;
      expect((await s.sync(NOW + HOUR, 3)).deleted).toBe(1);
      expect(s.fake.calls.filter((call) => call.startsWith('conversations.history'))).toHaveLength(1);
      expect(await livePages(s.id)).toEqual([]);
    });

    test('an emptied Slack day is remembered through repeated failures and past the lookback, then its file goes', async () => {
      const s = await slackSource('s-many');
      await addOwnFacts(s.id, s.dir, s.page.slug, s.file);
      s.channel.messages = [];
      failCommits();
      for (const hours of [1, 2, 3, 24 * 5, 24 * 40]) {
        expect((await s.sync(NOW + hours * HOUR)).failedFiles).toBe(1);
        expect(Object.values((await state(s.id)).channels.CGENERAL01.days)).toEqual([expect.objectContaining({ path: s.page.source_path, deleting: expect.any(String) })]);
      }
      allowCommits();
      expect((await s.sync(NOW + 41 * DAY)).deleted).toBe(1);
      expect(existsSync(s.file)).toBe(false);
      expect(inHead(s.file)).toBe(false);
      expect(await livePages(s.id)).toEqual([]);
      expect((await state(s.id)).channels.CGENERAL01.days).toEqual({});
    });

    test('a Slack day whose messages are back after a failed deletion is published again, not deleted', async () => {
      const s = await slackSource('s-back');
      const messages = s.channel.messages;
      s.channel.messages = [];
      failCommits();
      await s.sync(NOW + HOUR);
      allowCommits();
      s.channel.messages = messages;
      for (const days of [1, 40]) expect((await s.sync(NOW + days * DAY)).deleted).toBe(0);
      expect(existsSync(s.file)).toBe(true);
      expect(inHead(s.file)).toBe(true);
    });

    test('a kept Slack day file stays with its operator note until the note is discarded', async () => {
      const s = await slackSource('s-note');
      appendFileSync(s.file, NOTE);
      s.channel.messages = [];
      for (const days of [1, 40]) await s.sync(NOW + days * DAY);
      expect(readFileSync(s.file, 'utf8')).toContain(NOTE);
      expect(await livePages(s.id)).toEqual([]);
      git('checkout', '--', s.file);
      await s.sync(NOW + 41 * DAY);
      expect(existsSync(s.file)).toBe(false);
      expect(inHead(s.file)).toBe(false);
    });

    for (const [when, days] of [['inside', 1], ['outside', 40]] as const) {
      test(`a Slack day back upstream ${when} the lookback, after its file was kept, is published again and never removed`, async () => {
        const s = await slackSource(`s-return-${when}`);
        const messages = s.channel.messages;
        appendFileSync(s.file, NOTE);
        s.channel.messages = [];
        await s.sync(NOW + HOUR);
        expect(await livePages(s.id)).toEqual([]);
        s.channel.messages = messages;
        await s.sync(NOW + days * DAY);
        expect(readFileSync(s.file, 'utf8')).toContain(NOTE);
        git('checkout', '--', s.file);
        for (const hours of [1, 2]) expect((await s.sync(NOW + days * DAY + hours * HOUR)).deleted).toBe(0);
        expect((await livePages(s.id)).map((p) => p.source_path)).toEqual([s.page.source_path]);
        expect(readFileSync(s.file, 'utf8')).toContain('Launch notes.');
        expect(inHead(s.file)).toBe(true);
        for (const day of Object.values((await state(s.id)).channels.CGENERAL01.days) as Array<{ deleting?: string }>) expect(day.deleting).toBeUndefined();
      });
    }

    test('a private Slack day that returns leaves a file that is not its page', async () => {
      const s = await slackSource('s-private-other');
      const messages = s.channel.messages;
      appendFileSync(s.file, NOTE);
      s.channel.messages = [];
      await s.sync(NOW + HOUR);
      writeFileSync(s.file, '# Local only\n\nAlice Example wrote this.\n');
      s.channel.messages = messages;
      s.channel.isPrivate = true;
      await s.sync(NOW + 40 * DAY);
      expect(readFileSync(s.file, 'utf8')).toContain('Alice Example wrote this.');
      expect((await livePages(s.id)).length).toBe(1);
      s.channel.messages.push({ ts: slackTs(NOW - DAY + HOUR, 2), user: 'UALICE0001', text: 'One more.' } as never);
      const saved = await state(s.id);
      Object.assign(saved.channels.CGENERAL01, { committed_to: null, window: null });
      await writeConnectorDbCursor(engine, await cursorKey(s.id), saved);
      expect((await s.sync(NOW + 2 * DAY)).modified).toBe(1);
      expect(readFileSync(s.file, 'utf8')).toContain('Alice Example wrote this.');
      expect(inHead(s.file)).toBe(true);
    });

    test('a window that ends inside a day does not remove a day with later messages', async () => {
      const s = await slackSource('s-partial');
      const today = [{ ts: slackTs(NOW + HOUR / 2, 9), user: 'UALICE0001', text: 'Morning.' }];
      s.channel.messages.push(...today as never[]);
      await s.sync(NOW + HOUR);
      const file = join(s.dir, (await livePages(s.id)).find((p) => p.source_path.includes('2026-06-15'))!.source_path);
      s.channel.messages = s.channel.messages.filter((m) => !today.includes(m as never));
      failCommits();
      await s.sync(NOW + 2 * HOUR);
      allowCommits();
      const key = await cursorKey(s.id);
      const saved = await state(s.id);
      saved.channels.CGENERAL01.window = { from: new Date(NOW - 7 * DAY).toISOString(), to: new Date(NOW + 2 * HOUR).toISOString(), done: [] };
      await writeConnectorDbCursor(engine, key, saved);
      s.channel.messages.push({ ts: slackTs(NOW + 3 * HOUR, 10), user: 'UALICE0001', text: 'Afternoon.' } as never);
      expect((await s.sync(NOW + 4 * HOUR)).deleted).toBe(0);
      expect(readFileSync(file, 'utf8')).toContain('Afternoon.');
    });

    test('a page that became private leaves the latest commit after a failed commit', async () => {
      const s = await slackSource('s-private');
      s.channel.isPrivate = true;
      failCommits();
      expect((await s.sync(NOW + HOUR)).failedFiles).toBeGreaterThan(0);
      allowCommits();
      expect((await s.sync(NOW + 2 * HOUR)).failedFiles ?? 0).toBe(0);
      expect(existsSync(s.file)).toBe(false);
      expect(inHead(s.file)).toBe(false);
      expect(await livePages(s.id)).toHaveLength(1);
    });

    test('a channel that became private while Git was broken still leaves the latest commit long after the lookback, and nothing else', async () => {
      const s = await slackSource('s-private-late');
      const other = join(s.dir, 'other.md');
      writeFileSync(other, 'Alice Example keeps this.\n');
      s.channel.isPrivate = true;
      expect((await withBrokenGit(() => s.sync(NOW + HOUR))).failedFiles).toBeGreaterThan(0);
      for (const days of [40, 41]) await s.sync(NOW + days * DAY);
      expect(existsSync(s.file)).toBe(false);
      expect(inHead(s.file)).toBe(false);
      expect(readFileSync(other, 'utf8')).toBe('Alice Example keeps this.\n');
      expect(git('status', '--porcelain', '--', other)).toContain('??');
      expect(await livePages(s.id)).toHaveLength(1);
    });

    test('a staged private removal leaves the latest commit after a failed commit', async () => {
      const { dir } = await createSource('w-staged', { kind: 'meetings', m_provider: 'fireflies', m_record: 'git' });
      const relPath = 'works/talk-example.md';
      const markdown = (visibility: string) => `---\ntype: note\ntitle: Talk Example\nvisibility: ${visibility}\n---\n\nA synthetic talk.\n`;
      const publish = async (visibility: string) => {
        const ctx: ConnectorPublishCtx = { engine, sourceId: 'w-staged', managed: null, label: 'Published Works', tag: 'published-works', record: 'git', dir, stagedGit: createStagedConnectorGitBatch(),
          summary: { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0 } };
        await withEnv({ GBRAIN_HOME: home }, async () => {
          await publishConnectorPage(ctx, { relPath, markdown: markdown(visibility), commitMessage: 'published-works(w-staged): talk', privateMessage: 'published-works(w-staged): private', retireReason: 'updated' });
          await flushStagedConnectorGit(ctx, 'published-works(w-staged): sync 1 work(s)');
        });
      };
      await publish('world');
      expect(inHead(join(dir, relPath))).toBe(true);
      failCommits();
      await expect(publish('private')).rejects.toThrow();
      allowCommits();
      const file = join(dir, relPath);
      writeFileSync(file, markdown('world') + NOTE);
      git('add', '--', file);
      rmSync(file);
      await expect(publish('private')).rejects.toThrow('local edits');
      expect(git('show', `:${relative(repo, file)}`)).toContain(NOTE.trim());
      git('restore', '--staged', '--', file);
      await publish('private');
      expect(existsSync(join(dir, relPath))).toBe(false);
      expect(inHead(join(dir, relPath))).toBe(false);
    });
  });
}

for (const backend of testBackends()) registerSuite(backend);
