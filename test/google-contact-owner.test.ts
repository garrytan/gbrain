import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { writeSingleFact } from '../src/core/facts/write-single.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { contact, googleConfig, json, options, withGoogleAccount } from './helpers/connector-fixture.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const slug = 'people/example-card';
const fact = 'Prefers morning meetings.';
const card = (organization: string) => ({
  ...contact('c1', 'Example Card'), organizations: [{ name: organization }],
});
const deleted = { resourceName: 'people/c1', metadata: { deleted: true } };

for (const backend of testBackends()) describe(`unmanaged Google contact ownership (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let root: string;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'gbrain-contact-owner-'));
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  });
  afterAll(async () => {
    await close();
    rmSync(root, { recursive: true, force: true });
  });

  async function source(sourceId: string, writeThrough = true) {
    const dir = join(root, sourceId);
    await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
      [sourceId, dir, JSON.stringify(googleConfig)]);
    await engine.setConfig('sync.write_through', String(writeThrough));
    _resetWriteThroughCacheForTest();
    const cfg = parseGoogleSourceConfig(googleConfig, dir);
    const env = { GBRAIN_HOME: root, CONNECTOR_TEST_TOKEN: 'synthetic-local-fixture', DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined };
    let token = 0;
    const sync = async (...connections: unknown[]) => {
      const fetch = withGoogleAccount(async url => {
        if (new URL(url).pathname.endsWith('people/me/connections')) return json({ connections, nextSyncToken: String(++token) });
        throw new Error('Unexpected fixture route');
      });
      const result = await withEnv(env, () => runGoogleSync(engine, sourceId, cfg, { ...options, sourceId }, fetch));
      expect(result.failedFiles ?? 0).toBe(0);
    };
    return {
      sync,
      file: join(dir, slug + '.md'),
      page: () => engine.getPage(slug, { sourceId }),
      remember: () => withEnv(env, () => writeSingleFact(engine, sourceId, { entity: slug, fact, remote: false, provenance: 'meeting notes' })),
    };
  }

  for (const change of ['update', 'rename', 'delete']) {
    test(`a contact with a stored fact accepts a subsequent ${change}`, async () => {
      const sourceId = 'contact-' + change;
      const s = await source(sourceId);
      await s.sync(card('First group'));
      await s.remember();
      await s.sync(card('Second group'));
      const file = readFileSync(s.file, 'utf8');
      expect(file).toContain('Second group');
      expect(file).toContain(fact);

      if (change === 'update') {
        await s.sync(card('Third group'));
        const body = (await s.page())?.compiled_truth;
        expect(body).toContain('Third group');
        expect(body).toContain(fact);
      } else {
        await s.sync(change === 'rename' ? contact('c1', 'Renamed Card') : deleted);
        const pages = await engine.listPages({ sourceId });
        expect(pages.map(page => page.slug)).toEqual(change === 'rename' ? ['people/renamed-card'] : []);
        expect(existsSync(s.file)).toBe(false);
      }
    });
  }

  test.each([true, false])('same-name contacts keep separate pages and delete independently (write-through %p)', async writeThrough => {
    const sourceId = writeThrough ? 'contact-files' : 'contact-db';
    const s = await source(sourceId, writeThrough);
    await s.sync(card('First group'), contact('c2', 'Example Card'));
    expect(existsSync(s.file)).toBe(writeThrough);
    const owners = async () => (await engine.listPages({ sourceId })).map(page => page.frontmatter.google_contact_id).sort();
    expect(await owners()).toEqual(['people/c1', 'people/c2']);
    await s.sync(deleted);
    expect(await owners()).toEqual(['people/c2']);
  });

  test('a hand-authored database page keeps its content', async () => {
    const sourceId = 'contact-notes';
    const s = await source(sourceId, false);
    await engine.putPage(slug, { type: 'person', title: 'Example Card', compiled_truth: 'Meeting notes' }, { sourceId });
    await s.sync(card('First group'));
    expect((await s.page())?.compiled_truth).toBe('Meeting notes');
  });

  test('a tombstone removes a contact stored only in the database', async () => {
    const s = await source('contact-tombstone', false);
    await s.sync(card('First group'));
    expect((await s.page())?.frontmatter.google_contact_id).toBe('people/c1');
    await s.sync(deleted);
    expect(await s.page()).toBeNull();
  });

  test('a dangling checkout link protects the stored page during updates and deletion', async () => {
    const s = await source('contact-dangling');
    await s.sync(card('First group'));
    rmSync(s.file);
    symlinkSync('missing.md', s.file, 'file');

    await s.sync(card('Second group'));
    await s.sync(deleted);
    expect(lstatSync(s.file, { throwIfNoEntry: false })?.isSymbolicLink()).toBe(true);
    expect(readlinkSync(s.file)).toBe('missing.md');
    expect((await s.page())?.compiled_truth).toContain('First group');
  });

  test.each([false, true])('removing the file owner protects the page (old marker in body %p)', async markerInBody => {
    const s = await source(markerInBody ? 'contact-body-marker' : 'contact-taken-over');
    await s.sync(card('First group'));
    const notes = markerInBody ? '\nPrevious metadata\ngoogle_contact_id: "people/c1"\n' : '\nMeeting notes\n';
    const edited = readFileSync(s.file, 'utf8').replace(/^google_contact_id:.*\n/m, '') + notes;
    writeFileSync(s.file, edited);
    await s.sync(deleted);
    expect(await s.page()).not.toBeNull();
    expect(readFileSync(s.file, 'utf8')).toBe(edited);
  });
});
