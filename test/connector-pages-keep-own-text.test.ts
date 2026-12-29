/**
 * #13306: text somebody wrote into a page of Apple Contacts, Slack, iMessage, meetings or GitHub stays when the connector
 * writes the page again, as it does on Google's (google-pages-keep-own-text.test.ts): it moves to "Notes added to this
 * page". What the provider said earlier is not such text. Managed writes on and off. PGLite, and PostgreSQL when
 * DATABASE_URL is set. Synthetic data only, no network.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readSummaryBody } from '../src/core/conversation-parser/body.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { createConnectorFixture, settleConnectorWrites } from './helpers/connector-fixture.ts';
import { CONNECTOR_SETUPS, stopContactsStub, type ConnectorSetup } from './helpers/connector-sources.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const HEADING = '## Notes added to this page';
const NOTE = 'She prefers mornings.\n\n- Ask about the harbor trip\n- Door code 4512';
const { engines, env, home, setup, teardown } = createConnectorFixture(testBackends());
beforeAll(setup, 180_000);
afterAll(async () => { stopContactsStub(); await teardown(); });

let sources = 0;
async function start(engine: BrainEngine, make: ConnectorSetup, managed: boolean) {
  _resetWriteThroughCacheForTest();
  await disposePersistenceConsumer(engine);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  const item = await make(engine, mkdtempSync(join(home, 'own-')), `-${++sources}`);
  if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  const { id, root } = item;
  const at = { sourceId: id };
  const ctx = { engine, config: { engine: engine.kind }, remote: false, dryRun: false, ...at, logger: { info() {}, warn() {}, error() {} } } as never;
  const settled = async () => { if (managed) await settleConnectorWrites(engine, id); };
  const live = () => engine.executeRaw<{ id: number; slug: string; source_path: string }>('SELECT id, slug, source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND slug=COALESCE($2,slug) AND ($3::text IS NULL OR frontmatter->>\'apple_contact_id\'=$3)', [id, item.slug ?? null, item.contact ?? null]);
  const page = async () => {
    const rows = await live();
    expect(rows).toHaveLength(1);
    const stored = (await engine.getPage(rows[0]!.slug, at))!;
    const [provided, notes, ...more] = stored.compiled_truth.split(HEADING);
    expect(more).toEqual([]);
    return { ...stored, provided: provided!, notes: notes === undefined ? null : notes.replace(/<!---.*?-->/g, '').trim(),
      file: root && !managed ? readFileSync(join(root, rows[0]!.source_path), 'utf8') : null };
  };
  const sync = async (change?: () => void, full = true) => {
    change?.();
    expect((await item.sync(full) as { failedFiles?: number }).failedFiles ?? 0).toBe(0);
    await settled();
  };
  const says = async (text: string) => {
    await sync(() => item.say(text));
    const now = await page();
    expect(now.provided).toContain(text);
    return now;
  };
  const act = async (operation: string, params: Record<string, unknown>) => {
    const { slug } = await page();
    await operationsByName[operation]!.handler(ctx, { slug, request_id: randomUUID(), ...params } as never);
    await settled();
  };
  const write = async (content: (now: string) => string) => {
    const { slug } = await page();
    const read = await operationsByName.get_page!.handler(ctx, { slug, include_content: true } as never) as { revision: string; content: string };
    await act('put_page', { expected_revision: read.revision, content: content(read.content) });
  };
  /** As an older gbrain left the page: nothing says which text was the connector's. */
  const forgetWriters = async () => {
    for (const { id: pageId } of await live()) for (const [table, key] of [['pages', 'id'], ['page_versions', 'page_id']] as const) await engine.executeRaw(
      `UPDATE ${table} SET write_origin=NULL${table === 'pages' ? ', content_author=NULL, content_author_hash=NULL' : ''} WHERE ${key}=$1 AND (write_origin IS NULL OR write_origin->>'channel' LIKE 'connector:%')`, [pageId]);
  };
  return { ...item, live, page, sync, says, act, write, forgetWriters };
}

for (const managed of [true, false]) for (const [name, make] of Object.entries(CONNECTOR_SETUPS)) {
  // A managed source that records to Git needs a bound worktree; the connector's write is the same.
  if (managed && name === 'Slack, Git-recorded') continue;
  describe(`${name}, managed writes ${managed ? 'on' : 'off'}`, () => {
    const each = (title: string, body: (s: Awaited<ReturnType<typeof start>>, engine: BrainEngine) => Promise<void>) => test(title, () => withEnv({ ...env, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      for (const engine of engines) await body(await start(engine, make, managed), engine);
    }), 120_000);

    each('a note stays through every change of the item, once and word for word', async s => {
      await s.sync();
      for (const text of ['zebracorn one', 'zebracorn two']) expect((await s.says(text)).notes).toBeNull();
      await s.act('append_page', { text: `\n${NOTE}` });
      for (const text of ['zebracorn three', 'zebracorn four']) {
        const now = await s.says(text);
        expect(now.notes).toBe(NOTE);
        expect(now.provided).not.toContain('Door code');
        if (now.file !== null) expect(now.file).toContain(NOTE);
      }
      const before = await s.page();
      await s.sync();
      const again = await s.page();
      expect(again.compiled_truth).toBe(before.compiled_truth);
      // Without managed writes a GitHub page says when it was synced.
      if (managed || name !== 'GitHub') expect(again.knowledge_revision).toBe(before.knowledge_revision);

      await s.write(content => `${content.replace('She prefers mornings.', 'She prefers evenings.').trimEnd()}\n\nA later thought.\n`);
      expect((await s.says('zebracorn five')).notes).toBe(`${NOTE.replace('mornings', 'evenings')}\n\nA later thought.`);
      await s.write(content => content.slice(0, content.indexOf(HEADING)));
      expect((await s.says('zebracorn six')).notes).toBeNull();
    });

    each('on a page from before writers were recorded, only the note counts', async s => {
      await s.sync();
      for (const text of ['zebracorn one', 'zebracorn two']) await s.says(text);
      await s.forgetWriters();
      expect((await s.says('zebracorn three')).notes).toBeNull();
      await s.forgetWriters();
      await s.act('append_page', { text: `\n${NOTE}` });
      expect((await s.says('zebracorn four')).notes).toBe(NOTE);
      expect((await s.says('zebracorn five')).notes).toBe(NOTE);
    });

    if (['Slack, database-recorded', 'iMessage', 'meetings'].includes(name)) each('a note is not read as the last speaker\'s words', async s => {
      await s.sync();
      await s.act('append_page', { text: `\n${NOTE}` });
      const now = await s.says('zebracorn one');
      expect(now.notes).toBe(NOTE);
      expect(readSummaryBody(now)).toContain('zebracorn one');
      expect(readSummaryBody(now)).not.toContain('Door code');
    });

    if (name === 'Apple Contacts') each('what the brain holds goes along with a new name, and comes back with a deleted contact', async (s, engine) => {
      await s.sync();
      const { slug } = await s.page();
      await s.act('append_page', { text: `\n${NOTE}` });
      await s.act('add_tag', { tag: 'harbor-club' });
      await s.act('add_timeline_entry', { date: '2026-06-01', summary: 'Met at the harbor office' });
      await s.act('remember', { fact: 'The spare key is under the blue pot', kind: 'fact', entity: slug, provenance: 'a synthetic test' });
      const holds = async (at: string) => ({ tags: (await engine.getTags(at, { sourceId: s.id })).includes('harbor-club'),
        timeline: (await engine.getTimeline(at, { sourceId: s.id })).map(entry => entry.summary),
        facts: (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE source_id=$1 AND entity_slug=$2 AND expired_at IS NULL', [s.id, at])).map(row => row.fact) });
      const all = { tags: true, timeline: ['Met at the harbor office'], facts: ['The spare key is under the blue pot'] };
      expect(await holds(slug)).toEqual(all);
      await s.sync(() => s.rename!('Sample'));
      const renamed = await s.page();
      expect(renamed.slug).not.toBe(slug);
      expect(renamed.notes).toBe(NOTE);
      expect(await holds(renamed.slug)).toEqual(all);
      await s.sync(() => s.gone!(true), false);
      expect(await s.live()).toEqual([]);
      await s.sync(() => s.gone!(false), false);
      expect((await s.page()).notes).toBe(NOTE);
      expect(await holds(renamed.slug)).toEqual(all);
    });
  });
}
