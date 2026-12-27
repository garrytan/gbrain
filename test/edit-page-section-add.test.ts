/**
 * edit_page section append/prepend without expected_revision.
 *
 * 1. Protects: agents that add to one page at the same moment all keep their text, once each, in different sections and
 *    in the same one, on inline and segmented pages, with and without a canonical file; nothing that was on the page is
 *    lost; a repeated request adds once; a missing section names the ones that exist; replacing text still needs the
 *    revision; a caller that may not write or see the page adds nothing and learns nothing about it.
 * 2. Fails when: an addition is lost, doubled or overwrites text, a retry adds again, a refusal is unclear or shows
 *    hidden text, or the file and the database disagree.
 * 3. PGLite always; PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { conversationBody } from './helpers/conversation-page.ts';
import { openAppendBrain, type AppendBrain } from './helpers/append-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { activateManagedPersistence, managedPersistenceEnabled } from '../src/core/persistence/ownership.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';
import { preparePageMutation } from '../src/core/persistence/page-prepare.ts';
import { mayReprepare } from '../src/core/persistence/semantic.ts';
import { assertAddNamesSource } from '../src/core/persistence/unsourced-put-fork.ts';
import { mintsRequestId } from '../src/core/mcp-client.ts';

const fm = (title: string, extra = '') => `---\ntitle: ${title}\ntype: note\n${extra}---\n\n`;
const BOARD = '## Risks\n\n- first risk\n\n## Status\n\n- first status\n\n## Notes\n\nclosing words';
const TIMELINE = '\n\n<!-- timeline -->\n\n- **2024-02-01** | log — an earlier entry';
const count = (text: string, part: string) => text.split(part).length - 1;

const ARMS = [['database only', false, false], ['files, managed writing off', true, false], ['files, managed writing on', true, true]] as const;
for (const kind of testBackends()) for (const [arm, repo, managed] of ARMS) {
  describe(`section adds without a revision (${kind}, ${arm})`, () => {
    let brain: AppendBrain;
    const add = (slug: string, heading: string, content: string, extra: Record<string, unknown> = {}, section: Record<string, unknown> = {}) =>
      brain.call('edit_page', { slug, section: { heading, mode: 'append', content, ...section }, request_id: randomUUID(), wait_ms: 30_000, ...extra }, { remote: true });
    const put = async (slug: string, body: string, extra = '', pin: Record<string, unknown> = {}) =>
      expect(await brain.call('put_page', { slug, content: fm('Board', extra) + body + '\n', request_id: randomUUID(), wait_ms: 30_000, ...pin })).toMatchObject({ isError: false });
    const sectionOf = (text: string, heading: string) => text.split(`## ${heading}\n`)[1]!.split('\n## ')[0]!;
    const fileAgrees = async (slug: string) => {
      if (!brain.root) return;
      const db = await brain.body(slug), file = readFileSync(join(brain.root, slug + '.md'), 'utf8');
      expect(file.slice(file.indexOf('\n---\n\n') + 6).trimEnd() === (db.truth + (db.timeline ? '\n\n<!-- timeline -->\n\n' + db.timeline : '')).trimEnd()).toBe(true);
    };
    beforeAll(async () => { 
      brain = await openAppendBrain(kind, { repo });
      if (managed) await activateManagedPersistence(brain.engine, { confirmQuiesced: true });
      expect(await managedPersistenceEnabled(brain.engine)).toBe(managed);
    }, 600_000);
    afterAll(() => brain.close(), 120_000);

    for (const large of [false, true]) test(`agents adding at once all keep their text, once (${large ? 'segmented' : 'inline'} page)`, async () => {
      const slug = `notes/board-${large ? 'large' : 'small'}`;
      const filler = large ? '\n\n## Log\n\n' + conversationBody(1_200_000, { seed: 21 }) : '';
      await put(slug, BOARD + filler + TIMELINE);
      const before = await brain.body(slug);
      expect(before.storage).toBe(large ? 'segmented' : 'inline');
      const adds = [['Risks', '- risk alpha'], ['Status', '- status bravo'], ['Status', '- status charlie'], ['Risks', '- risk delta'], ['Handoff', '- handoff echo'], ['Handoff', '- handoff foxtrot'],
        ['Status', '- status golf'], ['Notes', 'note hotel']] as const;
      const answers = await Promise.all(adds.map(([heading, text]) => add(slug, heading, text, {}, heading === 'Handoff' ? { create_if_missing: true } : {})));
      expect(answers.map(a => [a.isError, a.body.state ?? a.body.code])).toEqual(adds.map(() => [false, 'committed']));
      const after = await brain.body(slug);
      for (const [heading, text] of adds) {
        expect(count(after.truth, text)).toBe(1);
        expect(sectionOf(after.truth, heading)).toContain(text);
      }
      expect(count(after.truth, '## Handoff')).toBe(1);
      const kept = after.truth.split('\n').filter(line => !adds.some(([, text]) => line === text) && line !== '## Handoff' && line !== '');
      expect(kept.join('\n') === before.truth.split('\n').filter(line => line !== '').join('\n')).toBe(true);
      expect(after.timeline).toBe(before.timeline);
      await fileAgrees(slug);
    }, 600_000);

    test('a retry adds once, and the same id with other text is refused', async () => {
      await put('notes/retry', BOARD);
      const request_id = randomUUID();
      const [one, two] = await Promise.all([add('notes/retry', 'Status', '- once only', { request_id }), add('notes/retry', 'Status', '- once only', { request_id })]);
      expect([one.isError, two.isError]).toEqual([false, false]);
      const three = await add('notes/retry', 'Status', '- once only', { request_id });
      expect(three.body.revision).toBe(one.body.revision);
      expect((await add('notes/retry', 'Status', '- other text', { request_id })).body.error).toBe('idempotency_conflict');
      const { truth } = await brain.body('notes/retry');
      expect([count(truth, '- once only'), count(truth, '- other text')]).toEqual([1, 0]);
      await fileAgrees('notes/retry');
    }, 120_000);

    test('a put_page with an old revision cannot drop an addition, and an addition keeps the put', async () => {
      await put('notes/mixed', BOARD);
      const { revision } = (await brain.call('get_page', { slug: 'notes/mixed' }, { remote: true })).body;
      const [added, replaced] = await Promise.all([add('notes/mixed', 'Status', '- added meanwhile'),
        brain.call('put_page', { slug: 'notes/mixed', content: fm('Board') + BOARD + '\n\nput text\n', expected_revision: revision, request_id: randomUUID() }, { remote: true })]);
      expect(added.isError).toBe(false);
      const { truth } = await brain.body('notes/mixed');
      expect(count(truth, '- added meanwhile')).toBe(1);
      if (!replaced.isError) expect(count(truth, 'put text')).toBe(1);
      else expect(replaced.body.error).toBe('revision_conflict');
      await fileAgrees('notes/mixed');
    }, 120_000);

    test('refusals are clear and change nothing', async () => {
      await put('notes/refuse', BOARD + '\n\n## Twice\n\none\n\n## Twice\n\ntwo');
      const before = await brain.body('notes/refuse');
      const missing = await add('notes/refuse', 'Budget', '- x');
      expect(missing).toMatchObject({ isError: true, body: { code: 'edit_no_match' } });
      expect(missing.body.message).toContain('"Risks", "Status", "Notes"');
      expect(missing.body.suggestion).toContain('create_if_missing');
      expect((await add('notes/refuse', 'Twice', '- x')).body.code).toBe('edit_ambiguous_match');
      expect((await add('notes/none', 'Risks', '- x')).body.code).toBe('page_not_found');
      for (const params of [{ section: { heading: 'Risks', mode: 'replace', content: 'x' } }, { section: { heading: 'Twice', mode: 'append', content: 'x', occurrence: 2 } },
        { edits: [{ old_text: '- first risk', new_text: 'x' }] }]) {
        const refused = await brain.call('edit_page', { slug: 'notes/refuse', request_id: randomUUID(), ...params }, { remote: true });
        expect(refused.body.code).toBe('invalid_params');
        expect(refused.body.message).toContain('expected_revision');
      }
      expect((await add('notes/refuse', 'Risks', '- x', { request_id: undefined, expected_revision: '' })).body.message).toContain('request_id');
      const unnamed = await add('notes/refuse', 'Risks', '- x', { request_id: undefined });
      expect(unnamed.body.code).toBe('invalid_params');
      expect(unnamed.body.message).toContain('request_id');
      expect((await add('notes/refuse', 'Risks', '- x', { expected_revision: randomUUID() })).body.error).toBe('revision_conflict');
      expect(await brain.body('notes/refuse')).toEqual(before);
    }, 120_000);

    for (const large of [false, true]) test(`a page made private while an add waits shows no heading in its refusal (${large ? 'segmented' : 'inline'} page)`, async () => {
      const slug = `notes/turned-private-${large ? 'large' : 'small'}`;
      const filler = large ? '\n\n## Log\n\n' + conversationBody(1_200_000, { seed: 22 }) : '';
      await put(slug, BOARD + filler);
      expect(await add(slug, 'Status', '- while shared')).toMatchObject({ isError: false });
      const [row] = await brain.engine.executeRaw<WriteRequest>("SELECT * FROM persistence_requests WHERE slug=$1 AND operation='edit_page'", [slug]);
      const waiting = { ...row!, intent: { slug, section: { heading: 'Absent', mode: 'append', content: '- x' } } } as WriteRequest;
      const refusal = (row = waiting) => preparePageMutation(brain.engine, row, { engine: kind }).then(() => null, error => error);
      expect(await refusal()).toMatchObject({ code: 'edit_no_match' });
      expect(await refusal({ ...waiting, authority: { ...waiting.authority, stdioMember: 'charlie-example' } })).toMatchObject({ code: 'access_member_disabled' });
      const { revision } = (await brain.engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      await put(slug, BOARD + '\n\n## Hidden heading\n\nhidden words' + filler, 'visibility: private\n', { expected_revision: revision });
      const refused = await refusal();
      expect(refused.code).toBe('page_not_found');
      expect(JSON.stringify([refused.message, refused.detail, refused.suggestion])).not.toContain('Hidden heading');
    }, 600_000);

    test('a caller that may not write or see the page adds nothing and learns nothing', async () => {
      await put('people/alice-example', '## Hidden heading\n\nhidden words');
      await put('notes/private', '## Hidden heading\n\nhidden words', 'visibility: private\n');
      for (const slug of ['people/alice-example', 'notes/private']) for (const heading of ['Hidden heading', 'Guess']) {
        const before = await brain.body(slug);
        const refused = await add(slug, heading, '- planted');
        expect(refused.body.code).toBe(slug === 'notes/private' ? 'page_not_found' : 'permission_denied');
        const shown = JSON.stringify(refused.body);
        expect(shown).not.toContain('hidden words');
        if (heading === 'Guess') expect(shown).not.toContain('Hidden heading');
        expect(await brain.body(slug)).toEqual(before);
      }
    }, 120_000);
  });
}

describe('what counts as a section add', () => {
  test('a connection that reads several sources must name one', () => {
    const p = { slug: 'notes/a' };
    const remote = (allowedSources: string[]) => ({ remote: true, sourceId: 'default', auth: { token: 't', clientId: 'c', scopes: ['write'], sourceId: 'default', allowedSources } }) as never;
    expect(() => assertAddNamesSource(remote(['default', 'team']), 'default', p)).toThrow('source_id');
    expect(() => assertAddNamesSource(remote(['default', 'team']), 'default', { ...p, source_id: 'default' })).not.toThrow();
    expect(() => assertAddNamesSource(remote(['default']), 'default', p)).not.toThrow();
    const local = { remote: false, sourceId: 'default', localFederatedSourceIds: ['default', 'team'] };
    expect(() => assertAddNamesSource({ ...local, localSourceImplicit: true } as never, 'default', p)).toThrow('source_id');
    expect(() => assertAddNamesSource(local as never, 'default', p)).not.toThrow();
  });
  const section = { heading: 'Status', mode: 'append', content: 'x' };
  test('only an unpinned add prepares again after a concurrent write', () => {
    const row = (intent: Record<string, unknown>) => ({ operation: 'edit_page', intent }) as never;
    const conflict = { code: 'revision_conflict' };
    expect(mayReprepare(row({ section }), conflict)).toBe(true);
    expect(mayReprepare(row({ section, expected_revision: randomUUID() }), conflict)).toBe(false);
    expect(mayReprepare(row({ section: { ...section, mode: 'replace' } }), conflict)).toBe(false);
    expect(mayReprepare(row({ section: { ...section, occurrence: 1 } }), conflict)).toBe(false);
    expect(mayReprepare(row({ section }), { code: 'edit_no_match' })).toBe(false);
  });
  test('the stdio bridge leaves the request_id of an unpinned add to the agent', () => {
    expect(mintsRequestId('edit_page', { section })).toBe(false);
    expect(mintsRequestId('edit_page', { section, expected_revision: null })).toBe(false);
    expect(mintsRequestId('edit_page', { section, expected_revision: randomUUID() })).toBe(true);
    expect(mintsRequestId('put_page', {})).toBe(true);
  });
});
