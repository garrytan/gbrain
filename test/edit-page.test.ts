/**
 * #5616 edit_page (O-DX-3, O-ENG-6): exact-string partial edits through the
 * coordinated write path, matched against the caller's authorized view.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test as bunTest } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { buildToolDefs } from '../src/mcp/tool-defs.ts';
import { operations } from '../src/core/operations.ts';
import { registerLocalWriter, withVerifiedLocalRegistration, type LocalRegistration } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { renderTakesFence } from '../src/core/takes-fence.ts';
import { applyPageEdits, applyPageSectionEdit, editDiff, editableView } from '../src/core/persistence/page-edit.ts';
import { materializedPage } from '../src/core/persistence/segmented-apply.ts';
import { filterOpsForSurface, STARTER_OPS } from '../src/mcp/surface.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import type { Page } from '../src/core/types.ts';
import { unquoteTranscriptText } from '../src/core/search/transcript-quote.ts';

let engine: PGLiteEngine;
let fixture: string;
let remoteRegistration: LocalRegistration;
let cliRegistration: LocalRegistration;
const remoteAuth = { token: 'fixture', clientId: 'fixture-client', scopes: ['read', 'write'], sourceId: 'default', boundSlugPrefixes: ['notes'] };
const SECRET_FACT = 'private-fact-canary-example';
const SECRET_TAKE = 'private-take-canary-example';

beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => {
  await disposePersistenceConsumer(engine);
  await resetPgliteState(engine);
  _resetWriteThroughCacheForTest();
  fixture = mkdtempSync(join(tmpdir(), 'gb-edit-page-'));
  mkdirSync(join(fixture, 'brain'));
  await engine.setConfig('sync.repo_path', join(fixture, 'brain'));
});
afterEach(async () => { await disposePersistenceConsumer(engine); rmSync(fixture, { recursive: true, force: true }); });

function test(name: string, run: () => Promise<void>, timeout = 30_000) {
  bunTest(name, () => withEnv({ GBRAIN_HOME: join(fixture, 'home') }, async () => {
    remoteRegistration = await registerLocalWriter(engine, 'stdio', { sourceIds: ['*'], operations: null, scopes: ['read', 'write'], slugPrefixes: ['notes'] });
    cliRegistration = await registerLocalWriter(engine, 'cli');
    try { await run(); } finally { await disposePersistenceConsumer(engine); }
  }), timeout);
}

async function call(name: string, params: Record<string, unknown>, remote = true) {
  const response = await withVerifiedLocalRegistration(engine, remote ? remoteRegistration : cliRegistration, () => dispatchToolCall(engine, name, params, {
    remote, config: { engine: 'pglite' }, sourceId: 'default', ...(remote ? { auth: remoteAuth } : {}),
    logger: { info() {}, warn() {}, error() {} },
  }));
  const text = (response.content[0] as { text: string }).text;
  return { isError: response.isError === true, body: JSON.parse(text), text };
}
async function read(slug: string, remote = true) {
  const result = await call('get_page', { slug, include_content: true }, remote);
  expect(result.isError).toBe(false);
  return result.body as { content: string; revision: string };
}
async function edit(slug: string, edits: Array<{ old_text: string; new_text: string }>, opts: { remote?: boolean; revision?: string; request_id?: string } = {}) {
  const revision = opts.revision ?? (await read(slug, opts.remote ?? true)).revision;
  const params = { slug, expected_revision: revision, edits, request_id: opts.request_id ?? randomUUID() };
  return { ...await call('edit_page', params, opts.remote ?? true), params };
}
const fm = (title: string) => `---\ntitle: ${title}\ntype: note\n---\n\n`;
const fencedBody = () => [
  'Intro line.',
  'Line one.',
  renderTakesFence([{ rowNum: 1, claim: SECRET_TAKE, kind: 'take', holder: 'people/alice-example', weight: 0.6, active: true } as never]),
  'Line two to change.',
  renderFactsTable([
    { rowNum: 1, claim: 'Public fact example', kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', active: true } as never,
    { rowNum: 2, claim: SECRET_FACT, kind: 'fact', confidence: 1, visibility: 'private', notability: 'medium', active: true } as never,
  ]),
  'Line three.',
].join('\n\n');
async function seed(slug: string, body: string) {
  const put = await call('put_page', { slug, content: fm('Example') + body, request_id: randomUUID() }, false);
  expect({ isError: put.isError, text: put.text }).toMatchObject({ isError: false });
}
const versions = async (slug: string) => (await engine.executeRaw<{ n: number }>(
  'SELECT count(*)::int AS n FROM page_versions v JOIN pages p ON p.id=v.page_id WHERE p.slug=$1', [slug]))[0].n;

describe('edit_page schema and catalog', () => {
  bunTest('tools/list shows the nested, closed edit and section schemas (expect_matches hidden on starter)', () => {
    const def = buildToolDefs(operations.filter(op => op.name === 'edit_page'))[0];
    expect(def.inputSchema.required).toEqual(['slug', 'expected_revision']);
    expect(def.inputSchema.properties.edits).toMatchObject({ type: 'array', items: {
      type: 'object', required: ['old_text', 'new_text'], additionalProperties: false,
      properties: { old_text: { type: 'string' }, new_text: { type: 'string' }, expect_matches: { type: 'integer' } } } });
    expect(def.inputSchema.properties.section).toMatchObject({
      type: 'object', required: ['heading', 'mode', 'content'], additionalProperties: false,
      properties: { heading: { type: 'string' }, mode: { type: 'string', enum: ['replace', 'append', 'prepend'] }, content: { type: 'string' } },
    });
    expect(def.description).toContain('prefer this over put_page');
    expect(STARTER_OPS.has('edit_page')).toBe(true);
  });
});

describe('edit_page receipt diff', () => {
  bunTest('each change block lists removed lines before added lines', () => {
    const { diff } = editDiff('notes/order', 'Keep.\nOld one.\nOld two.\nKeep too.\nOld three.\n', 'Keep.\nNew one.\nNew two.\nKeep too.\nNew three.\n');
    expect(diff.split('\n').filter(l => /^[-+ ]/.test(l) && !/^(---|\+\+\+) /.test(l))).toEqual([
      ' Keep.', '-Old one.', '-Old two.', '+New one.', '+New two.', ' Keep too.', '-Old three.', '+New three.',
    ]);
  });
});

describe('edit_page matching', () => {
  test('a unique match publishes one new revision with a caller-view diff and write-through', async () => {
    await seed('notes/a', 'First line.\n\nSecond line.\n');
    const before = await read('notes/a');
    const result = await edit('notes/a', [{ old_text: 'Second line.', new_text: 'Second line, edited.' }]);
    expect({ isError: result.isError, text: result.text }).toMatchObject({ isError: false });
    expect(result.body.state).toBe('committed');
    expect(result.body.revision).toBeString();
    expect(result.body.revision).not.toBe(before.revision);
    expect(result.body.diff).toContain('-Second line.');
    expect(result.body.diff).toContain('+Second line, edited.');
    expect(result.body.diff.indexOf('-Second line.')).toBeLessThan(result.body.diff.indexOf('+Second line, edited.'));
    expect((await read('notes/a')).content).toBe(before.content.replace('Second line.', 'Second line, edited.'));
    expect(readFileSync(join(fixture, 'brain', 'notes/a.md'), 'utf8')).toContain('Second line, edited.');
  });

  test('zero and multiple matches refuse with the edit index and match count, admitting nothing', async () => {
    await seed('notes/b', 'Repeat.\n\nRepeat.\n\nOnce.\n');
    const requests = async () => (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM persistence_requests')).at(0)!.n;
    const admitted = await requests();
    const none = await edit('notes/b', [{ old_text: 'Once.', new_text: 'One.' }, { old_text: 'Missing', new_text: 'x' }]);
    expect(none.body).toMatchObject({ error: 'edit_no_match', detail: 'edit_index=1 match_count=0' });
    const many = await edit('notes/b', [{ old_text: 'Repeat.', new_text: 'x' }]);
    expect(many.body).toMatchObject({ error: 'edit_ambiguous_match', detail: 'edit_index=0 match_count=2' });
    const empty = await edit('notes/b', [{ old_text: '', new_text: 'x' }]);
    expect(empty.body).toMatchObject({ error: 'edit_invalid', detail: 'edit_index=0' });
    expect(await requests()).toBe(admitted);
  });

  test('edits apply in order against the previous result, and a failing third edit rolls back all three', async () => {
    await seed('notes/c', 'Alpha.\n\nBeta.\n');
    const before = await read('notes/c');
    const chained = await edit('notes/c', [{ old_text: 'Alpha.', new_text: 'Gamma.' }, { old_text: 'Gamma.', new_text: 'Delta.' }]);
    expect(chained.isError).toBe(false);
    expect((await read('notes/c')).content).toContain('Delta.');
    const mid = await read('notes/c');
    const failed = await edit('notes/c', [{ old_text: 'Delta.', new_text: 'One.' }, { old_text: 'Beta.', new_text: 'Two.' }, { old_text: 'Alpha.', new_text: 'Three.' }]);
    expect(failed.body).toMatchObject({ error: 'edit_no_match', detail: 'edit_index=2 match_count=0' });
    expect(await read('notes/c')).toEqual(mid);
    expect(mid.revision).not.toBe(before.revision);
  });

  test('a large edit still commits; its retained diff is capped at 8 KB encoded and marked truncated', async () => {
    const lines = Array.from({ length: 400 }, (_, i) => `Line ${i} "quoted" text with a tab\tand more words to widen it.`);
    await seed('notes/big', `${lines.join('\n')}\n`);
    const result = await edit('notes/big', [{ old_text: lines.join('\n'), new_text: lines.map(line => `${line} Edited.`).join('\n') }]);
    expect({ isError: result.isError, text: result.text.slice(0, 300) }).toMatchObject({ isError: false });
    expect(result.body.diff_truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result.body.diff))).toBeLessThanOrEqual(8 * 1024);
    const poll = await call('get_write_request', { request_id: result.params.request_id });
    expect(poll.body.outcome.diff).toBe(result.body.diff);
  });

  test('a one-line edit on a 50k-line page commits with a windowed line diff', async () => {
    const lines = Array.from({ length: 50_000 }, (_, i) => `Row ${i} of the long page.`);
    await seed('notes/long', `${lines.join('\n')}\n`);
    const head = await call('get_page', { slug: 'notes/long', body: 'none' });
    const result = await edit('notes/long', [{ old_text: 'Row 25000 of the long page.', new_text: 'Row 25000 was edited.' }], { revision: head.body.revision });
    expect({ isError: result.isError, text: result.text.slice(0, 300) }).toMatchObject({ isError: false });
    const snapshot = (await engine.readPageSnapshot('notes/long', { sourceId: 'default' }))!;
    // Wave B: the 50k-line page is over 1 MiB, so it may be stored in segments; read it back whole (within 24 MiB) to locate the line.
    const line = editableView(await materializedPage(engine, snapshot.page as Page), snapshot.tags, true).split('\n').indexOf('Row 25000 was edited.') + 1;
    expect(line).toBeGreaterThan(25_000);
    expect(result.body.diff).toBe([
      '--- a/notes/long.md',
      '+++ b/notes/long.md',
      `@@ -${line - 3},7 +${line - 3},7 @@`,
      ...[24_997, 24_998, 24_999].map(i => ` Row ${i} of the long page.`),
      '-Row 25000 of the long page.',
      '+Row 25000 was edited.',
      ...[25_001, 25_002, 25_003].map(i => ` Row ${i} of the long page.`),
      '',
    ].join('\n'));
    expect(result.body.diff_truncated).toBeUndefined();
    expect(result.body.diff_coarse).toBeUndefined();
  }, 120_000);

  test('a stale revision is a revision_conflict that carries the current revision', async () => {
    await seed('notes/d', 'Body.\n');
    const stale = (await read('notes/d')).revision;
    expect((await edit('notes/d', [{ old_text: 'Body.', new_text: 'Changed.' }])).isError).toBe(false);
    const current = (await read('notes/d')).revision;
    const conflict = await edit('notes/d', [{ old_text: 'Changed.', new_text: 'Again.' }], { revision: stale });
    expect(conflict.body).toMatchObject({ error: 'revision_conflict', detail: `current_revision=${current}` });
  });

  test('a bound client cannot edit outside its slug prefix', async () => {
    await seed('other/e', 'Body.\n');
    const refused = await call('edit_page', { slug: 'other/e', expected_revision: (await read('other/e', false)).revision,
      edits: [{ old_text: 'Body.', new_text: 'x' }], request_id: randomUUID() });
    expect(refused.body.error).toBe('permission_denied');
  });
});

describe('edit_page protected fences and privacy', () => {
  test('protected text never matches; canonical fences stay in place; private rows never reach diff, receipt, replay or poll', async () => {
    await seed('notes/f', fencedBody());
    const canonicalBefore = (await read('notes/f', false)).content;
    expect(canonicalBefore).toContain(SECRET_FACT);
    expect(canonicalBefore).toContain(SECRET_TAKE);
    // Local callers see the fences but may not edit inside them.
    expect((await edit('notes/f', [{ old_text: SECRET_TAKE, new_text: 'x' }], { remote: false })).body.error).toBe('edit_protected_span');
    expect((await edit('notes/f', [{ old_text: 'Public fact example', new_text: 'x' }], { remote: false })).body.error).toBe('edit_protected_span');
    // Remote callers cannot see hidden rows: they do not match and are never echoed.
    const hidden = await edit('notes/f', [{ old_text: SECRET_FACT, new_text: 'x' }]);
    expect(hidden.body.error).toBe('edit_no_match');
    expect(hidden.text).not.toContain(SECRET_FACT);
    expect((await edit('notes/f', [{ old_text: 'Public fact example', new_text: 'x' }])).body.error).toBe('edit_protected_span');
    expect((await edit('notes/f', [{ old_text: 'Line one.\n\n\n\nLine two', new_text: 'x' }])).body.error).toBe('edit_protected_span');
    const result = await edit('notes/f', [{ old_text: 'Line two to change.', new_text: 'Line two, changed.' }]);
    expect({ isError: result.isError, text: result.text }).toMatchObject({ isError: false });
    const replay = await call('edit_page', result.params);
    const poll = await call('get_write_request', { request_id: result.params.request_id });
    for (const surface of [result.text, replay.text, poll.text]) {
      expect(surface).not.toContain(SECRET_FACT);
      expect(surface).not.toContain(SECRET_TAKE);
    }
    expect(replay.body.revision).toBe(result.body.revision);
    expect(result.body.diff).toContain('+Line two, changed.');
    const canonicalAfter = (await read('notes/f', false)).content;
    expect(canonicalAfter).toBe(canonicalBefore.replace('Line two to change.', 'Line two, changed.'));
  });

  // GST-687: an agent-written page reaches a remote reader quoted; the edit surface is the content inside the quote fence.
  test('the edit surface is byte-equal to get_page content for remote and local readers', async () => {
    const bodies = ['Plain body.\n', fencedBody(), `${fencedBody()}\n\n<!-- timeline -->\n\n- 2026-01-02 Example entry`,
      `Body.\n\n<!-- timeline -->\n\n${renderTakesFence([{ rowNum: 1, claim: SECRET_TAKE, kind: 'take', holder: 'people/alice-example', weight: 0.5, active: true } as never])}`];
    for (const [i, body] of bodies.entries()) {
      const slug = `notes/view-${i}`;
      await seed(slug, body);
      const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      for (const remote of [true, false]) {
        const content: string = (await read(slug, remote)).content;
        const unquoted = unquoteTranscriptText(content, slug);
        expect({ slug, remote, quoted: unquoted !== content }).toEqual({ slug, remote, quoted: remote });
        expect({ slug, remote, view: editableView(snapshot.page as Page, snapshot.tags, remote) }).toEqual({ slug, remote, view: unquoted });
      }
      expect(serializePageToMarkdown(snapshot.page as Page, snapshot.tags)).toBe((await read(slug, false)).content);
    }
  });
});

describe('edit_page timeline semantics', () => {
  test('removing a materialized timeline bullet deletes its row in one version; replay changes nothing', async () => {
    await seed('notes/t', 'Body.\n');
    // A database-only row: the next coordinated write materializes it with a marker.
    await engine.addTimelineEntry('notes/t', { date: '2026-03-04', summary: 'Example milestone', source: 'conformance' }, { sourceId: 'default' });
    expect((await edit('notes/t', [{ old_text: 'Body.', new_text: 'Body, touched.' }])).isError).toBe(false);
    const view = (await read('notes/t')).content;
    const lines = view.split('\n');
    const bullet = lines.findIndex(line => line.includes('Example milestone'));
    expect(bullet).toBeGreaterThan(0);
    expect(lines[bullet - 1]).toContain('gbrain:materialized');
    const versionsBefore = await versions('notes/t');
    const removed = await edit('notes/t', [{ old_text: `${lines[bullet - 1]}\n${lines[bullet]}`, new_text: '' }]);
    expect({ isError: removed.isError, text: removed.text }).toMatchObject({ isError: false });
    expect((await read('notes/t')).content).not.toContain('Example milestone');
    expect(await engine.getTimeline('notes/t', { sourceId: 'default' })).toEqual([]);
    expect(await versions('notes/t')).toBe(versionsBefore + 1);
    const poll = await call('get_write_request', { request_id: removed.params.request_id });
    expect(poll.body.operation).toBe('edit_page');
    const replay = await call('edit_page', removed.params);
    expect(replay.body.revision).toBe(removed.body.revision);
    expect(await versions('notes/t')).toBe(versionsBefore + 1);
    expect(await engine.getTimeline('notes/t', { sourceId: 'default' })).toEqual([]);
  });
});

describe('edit_page section edits and expect_matches guard (ossgb-1206 A1)', () => {
  const sectionedBody = [
    '# Project Alpha',
    '',
    'Intro text.',
    '',
    '## Goals',
    '',
    'Ship widget v1.',
    '---',
    'Keep horizontal rule in Goals.',
    '',
    '### Sub-goals',
    '',
    'Sub-goal detail.',
    '',
    '## Notes',
    '',
    'Note body.',
    '',
    '<!-- timeline -->',
    '',
    '- 2026-01-05: Timeline entry stays intact.',
  ].join('\n') + '\n';

  test('section replace, append, prepend preserve outside bytes, horizontal rules, and timeline', async () => {
    await seed('notes/sec', sectionedBody);
    const rev1 = (await read('notes/sec')).revision;
    const rep = await call('edit_page', {
      slug: 'notes/sec', expected_revision: rev1, request_id: randomUUID(),
      section: { heading: 'goals', mode: 'replace', content: 'Ship widget v2.' },
    });
    expect({ isError: rep.isError, text: rep.text }).toMatchObject({ isError: false });
    const afterRep = (await read('notes/sec')).content;
    expect(afterRep).toContain('## Goals\n\nShip widget v2.\n\n## Notes\n\nNote body.');
    expect(afterRep).not.toContain('Sub-goal detail.');
    expect(afterRep).toContain('Timeline entry stays intact.');
    // Write-through to local git-backed fixture matches DB
    expect(readFileSync(join(fixture, 'brain', 'notes/sec.md'), 'utf8')).toContain('Ship widget v2.');

    // Replacing with content that already starts with the matching heading does not duplicate the heading
    const rev2 = rep.body.revision;
    const repWithHeading = await call('edit_page', {
      slug: 'notes/sec', expected_revision: rev2, request_id: randomUUID(),
      section: { heading: 'Goals', mode: 'replace', content: '## Goals\n\nShip widget v3.' },
    });
    expect({ isError: repWithHeading.isError, text: repWithHeading.text }).toMatchObject({ isError: false });
    const afterRepH = (await read('notes/sec')).content;
    expect(afterRepH.match(/## Goals/g)?.length).toBe(1);
    expect(afterRepH).toContain('Ship widget v3.');

    // Append to Notes
    const app = await call('edit_page', {
      slug: 'notes/sec', expected_revision: repWithHeading.body.revision, request_id: randomUUID(),
      section: { heading: 'Notes', mode: 'append', content: 'Appended line.' },
    });
    expect({ isError: app.isError, text: app.text }).toMatchObject({ isError: false });
    const afterApp = (await read('notes/sec')).content;
    expect(afterApp).toContain('Note body.\nAppended line.');
    expect(afterApp).toContain('Timeline entry stays intact.');

    // Prepend to Goals
    const pre = await call('edit_page', {
      slug: 'notes/sec', expected_revision: app.body.revision, request_id: randomUUID(),
      section: { heading: 'Goals', mode: 'prepend', content: 'Top priority.' },
    });
    expect({ isError: pre.isError, text: pre.text }).toMatchObject({ isError: false });
    const afterPre = (await read('notes/sec')).content;
    expect(afterPre).toContain('## Goals\n\nTop priority.\n\nShip widget v3.');
  });

  test('section create_if_missing appends ## heading before timeline; miss without it lists headings', async () => {
    await seed('notes/sec-create', sectionedBody);
    const rev = (await read('notes/sec-create')).revision;
    const miss = await call('edit_page', {
      slug: 'notes/sec-create', expected_revision: rev, request_id: randomUUID(),
      section: { heading: 'Decisions', mode: 'append', content: '- Adopt A1' },
    });
    expect(miss.isError).toBe(true);
    expect(miss.body.error).toBe('edit_no_match');
    expect(miss.body.message).toContain('"Goals"');
    expect(miss.body.message).toContain('"Notes"');

    const created = await call('edit_page', {
      slug: 'notes/sec-create', expected_revision: rev, request_id: randomUUID(),
      section: { heading: 'Decisions', mode: 'append', content: '- Adopt A1', create_if_missing: true },
    });
    expect({ isError: created.isError, text: created.text }).toMatchObject({ isError: false });
    const after = (await read('notes/sec-create')).content;
    expect(after).toContain('## Decisions\n\n- Adopt A1');
    expect(after.indexOf('## Decisions')).toBeLessThan(after.indexOf('<!-- timeline -->'));
  });

  test('saving a new "C" section leaves the "C#" section alone, and "C#" is found and appended to once (#13234)', async () => {
    await seed('notes/langs', '# Languages\n\n## C#\n\nMy long C# notes.\n');
    const readSection = await call('get_page', { slug: 'notes/langs', section: 'C#' });
    expect({ isError: readSection.isError, text: readSection.text }).toMatchObject({ isError: false });
    expect(readSection.body.section.text).toContain('My long C# notes.');

    const plain = await call('edit_page', {
      slug: 'notes/langs', expected_revision: (await read('notes/langs')).revision, request_id: randomUUID(),
      section: { heading: 'C', mode: 'replace', content: 'Plain C notes.', create_if_missing: true },
    });
    expect({ isError: plain.isError, text: plain.text }).toMatchObject({ isError: false });
    let after = (await read('notes/langs')).content;
    expect(after).toContain('## C#\n\nMy long C# notes.\n\n## C\n\nPlain C notes.');

    let revision = plain.body.revision;
    for (const heading of ['F#', 'F#']) {
      const appended = await call('edit_page', {
        slug: 'notes/langs', expected_revision: revision, request_id: randomUUID(),
        section: { heading, mode: 'append', content: '- one note', create_if_missing: true },
      });
      expect({ isError: appended.isError, text: appended.text }).toMatchObject({ isError: false });
      revision = appended.body.revision;
    }
    const echoed = await call('edit_page', {
      slug: 'notes/langs', expected_revision: revision, request_id: randomUUID(),
      section: { heading: 'C#', mode: 'replace', content: '## C#\n\nNew C# notes.' },
    });
    expect({ isError: echoed.isError, text: echoed.text }).toMatchObject({ isError: false });
    after = (await read('notes/langs')).content;
    expect(after.match(/^## .*$/gm)).toEqual(['## C#', '## C', '## F#']);
    expect(after).toContain('## C#\n\nNew C# notes.\n\n## C\n\nPlain C notes.\n\n## F#\n\n- one note\n- one note');
  });

  test('duplicate headings require explicit occurrence on write', async () => {
    await seed('notes/sec-dup', '# Doc\n\n## Status\n\nFirst status.\n\n## Status\n\nSecond status.\n');
    const rev = (await read('notes/sec-dup')).revision;
    const ambig = await call('edit_page', {
      slug: 'notes/sec-dup', expected_revision: rev, request_id: randomUUID(),
      section: { heading: 'Status', mode: 'replace', content: 'Updated.' },
    });
    expect(ambig.isError).toBe(true);
    expect(ambig.body.error).toBe('edit_ambiguous_match');
    expect(ambig.body.detail).toContain('match_count=2');

    const ok2 = await call('edit_page', {
      slug: 'notes/sec-dup', expected_revision: rev, request_id: randomUUID(),
      section: { heading: 'Status', mode: 'replace', content: 'Updated second.', occurrence: 2 },
    });
    expect({ isError: ok2.isError, text: ok2.text }).toMatchObject({ isError: false });
    const after = (await read('notes/sec-dup')).content;
    expect(after).toContain('First status.');
    expect(after).toContain('Updated second.');
    expect(after).not.toContain('Second status.');

    const oob = await call('edit_page', {
      slug: 'notes/sec-dup', expected_revision: ok2.body.revision, request_id: randomUUID(),
      section: { heading: 'Status', mode: 'replace', content: 'x', occurrence: 3 },
    });
    expect(oob.isError).toBe(true);
    expect(oob.body.error).toBe('edit_no_match');
  });

  test('section refuses protected_fence_in_section when target contains takes/facts fence and never leaks hidden headings', async () => {
    const bodyWithFence = [
      '## Protected Section',
      '',
      fencedBody(),
      '',
      '## Clean Section',
      '',
      'Editable prose.',
    ].join('\n') + '\n';
    await seed('notes/sec-fence', bodyWithFence);
    for (const remote of [true, false]) {
      const rev = (await read('notes/sec-fence', remote)).revision;
      const refused = await call('edit_page', {
        slug: 'notes/sec-fence', expected_revision: rev, request_id: randomUUID(),
        section: { heading: 'Protected Section', mode: 'replace', content: 'Wipe it' },
      }, remote);
      expect(refused.isError).toBe(true);
      expect(refused.body.error).toBe('protected_fence_in_section');
      expect(refused.text).not.toContain(SECRET_TAKE);
      expect(refused.text).not.toContain(SECRET_FACT);
    }
    // Sibling clean section succeeds and preserves canonical fences byte-for-byte
    const canonicalBefore = (await read('notes/sec-fence', false)).content;
    const clean = await call('edit_page', {
      slug: 'notes/sec-fence', expected_revision: (await read('notes/sec-fence')).revision, request_id: randomUUID(),
      section: { heading: 'Clean Section', mode: 'replace', content: 'Updated prose.' },
    });
    expect({ isError: clean.isError, text: clean.text }).toMatchObject({ isError: false });
    const canonicalAfter = (await read('notes/sec-fence', false)).content;
    expect(canonicalAfter).toBe(canonicalBefore.replace('Editable prose.', 'Updated prose.'));
  });

  test('mutual exclusivity between edits and section, and OCC conflict on section edit', async () => {
    await seed('notes/sec-excl', '## One\n\nBody.\n');
    const rev = (await read('notes/sec-excl')).revision;
    const both = await call('edit_page', {
      slug: 'notes/sec-excl', expected_revision: rev, request_id: randomUUID(),
      edits: [{ old_text: 'Body.', new_text: 'B2.' }],
      section: { heading: 'One', mode: 'replace', content: 'B3.' },
    });
    expect(both.isError).toBe(true);
    expect(both.body.error).toBe('edit_invalid');

    const neither = await call('edit_page', {
      slug: 'notes/sec-excl', expected_revision: rev, request_id: randomUUID(),
    });
    expect(neither.isError).toBe(true);
    expect(neither.body.error).toBe('edit_invalid');

    // Advance revision once, then send a section edit pinned to the prior revision
    const first = await call('edit_page', {
      slug: 'notes/sec-excl', expected_revision: rev, request_id: randomUUID(),
      section: { heading: 'One', mode: 'replace', content: 'B2.' },
    });
    expect(first.isError).toBe(false);
    const current = (await read('notes/sec-excl')).revision;
    const stale = await call('edit_page', {
      slug: 'notes/sec-excl', expected_revision: rev, request_id: randomUUID(),
      section: { heading: 'One', mode: 'replace', content: 'B3.' },
    });
    expect(stale.isError).toBe(true);
    expect(stale.body).toMatchObject({ error: 'revision_conflict', detail: `current_revision=${current}` });
  });

  test('expect_matches replaces exact non-overlapping count and aborts atomically on mismatch', async () => {
    await seed('notes/em', 'aaaa\n\nTODO one\nTODO two\nTODO three\nKeep.\n');
    const rev = (await read('notes/em')).revision;
    // Non-overlapping: "aaaa" has 2 non-overlapping "aa" matches, not 3
    const overlapMismatch = await call('edit_page', {
      slug: 'notes/em', expected_revision: rev, request_id: randomUUID(),
      edits: [
        { old_text: 'Keep.', new_text: 'Changed.' },
        { old_text: 'aa', new_text: 'bb', expect_matches: 3 },
      ],
    });
    expect(overlapMismatch.isError).toBe(true);
    expect(overlapMismatch.body.error).toBe('edit_ambiguous_match');
    expect(overlapMismatch.body.detail).toContain('edit_index=1');
    expect(overlapMismatch.body.detail).toContain('match_count=2');
    // Atomic rollback: edit 0 did not apply
    expect((await read('notes/em')).content).toContain('Keep.');

    // Exact non-overlapping replace works atomically across multiple edits
    const ok = await call('edit_page', {
      slug: 'notes/em', expected_revision: rev, request_id: randomUUID(),
      edits: [
        { old_text: 'aa', new_text: 'bb', expect_matches: 2 },
        { old_text: 'TODO', new_text: 'DONE', expect_matches: 3 },
      ],
    });
    expect({ isError: ok.isError, text: ok.text }).toMatchObject({ isError: false });
    const after = (await read('notes/em')).content;
    expect(after).toContain('bbbb');
    expect(after).toContain('DONE one\nDONE two\nDONE three');
    expect(after).not.toContain('TODO');

    // Too many matches stops early and reports match_count with at_least
    await seed('notes/em-many', Array.from({ length: 50 }, (_, i) => `item ${i} dup`).join('\n') + '\n');
    const revMany = (await read('notes/em-many')).revision;
    const tooMany = await call('edit_page', {
      slug: 'notes/em-many', expected_revision: revMany, request_id: randomUUID(),
      edits: [{ old_text: 'dup', new_text: 'x', expect_matches: 2 }],
    });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.body.error).toBe('edit_ambiguous_match');
    expect(tooMany.body.detail).toContain('edit_index=0');
    expect(tooMany.body.detail).toContain('match_count={"at_least":3}');
  });

  test('section.content strips U+0000 and section.heading refuses U+0000; explicit inline ceilings refuse cleanly', async () => {
    await seed('notes/sec-nul', '## Goals\n\nOld.\n');
    const rev = (await read('notes/sec-nul')).revision;
    const badHeading = await call('edit_page', {
      slug: 'notes/sec-nul', expected_revision: rev, request_id: randomUUID(),
      section: { heading: 'Go\u0000als', mode: 'replace', content: 'New.' },
    });
    expect(badHeading.isError).toBe(true);

    const nulBody = await call('edit_page', {
      slug: 'notes/sec-nul', expected_revision: rev, request_id: randomUUID(),
      section: { heading: 'Goals', mode: 'replace', content: 'Clean\u0000 body.' },
    });
    expect({ isError: nulBody.isError, text: nulBody.text }).toMatchObject({ isError: false });
    expect((await read('notes/sec-nul')).content).toContain('Clean body.');
    expect((await read('notes/sec-nul')).content).not.toContain('\u0000');

    const snap = (await engine.readPageSnapshot('notes/sec-nul', { sourceId: 'default' }))!;
    expect(() => applyPageEdits(snap.page, snap.tags, false, [{ old_text: 'Clean', new_text: 'X'.repeat(2000) }], undefined, undefined, { maxGrowthBytes: 512 })).toThrow(/net byte growth/);
    expect(() => applyPageSectionEdit(snap.page, snap.tags, false, { heading: 'Goals', mode: 'replace', content: 'X'.repeat(2000) }, undefined, { maxGrowthBytes: 512 })).toThrow(/net byte growth/);
    expect(() => applyPageSectionEdit(snap.page, snap.tags, false, { heading: 'Goals', mode: 'replace', content: 'ok' }, undefined, { maxScanBytes: 4 })).toThrow(/scan work/);
  });

  test('section edit refuses timeline delimiters (marker, dash+Timeline, cross-boundary dash, bare dated Timeline) and preserves siblings past nested code fences', async () => {
    const doc = [
      '---',
      'title: Delimiter Guard',
      'type: note',
      '---',
      '',
      '## Example',
      '',
      '````markdown',
      '```',
      'inside fence',
      '~~~',
      '````',
      '',
      '## Timeline',
      '',
      'Prose timeline notes in truth.',
      '',
      '<!-- timeline -->',
      '',
      '- 2026-01-01: Real timeline entry.',
      '',
    ].join('\n');
    await seed('notes/sec-delim', doc);
    const rev0 = (await read('notes/sec-delim')).revision;

    // 1. Explicit timeline marker in section.content
    for (const badContent of [
      'Before\n<!-- timeline -->\nAfter',
      'Before\n--- timeline ---\nAfter',
      'Before\n---\n\n## Timeline\n\n- 2026-01-02: Split',
      'Before\n\n## Timeline\n\n- 2026-01-02: Bare dated split',
      'Horizontal rule right before existing Timeline heading\n\n---',
    ]) {
      const r = await call('edit_page', {
        slug: 'notes/sec-delim', expected_revision: rev0, request_id: randomUUID(),
        section: { heading: 'Example', mode: 'replace', content: badContent },
      });
      expect(r.isError).toBe(true);
      expect(r.text).toContain('edit_invalid');
    }

    // 1b. Left splice edge: appending ## Timeline after a section ending in --- is refused
    await seed('notes/sec-left-dash', '---\ntitle: Left Dash\ntype: note\n---\n\n## Intro\n\nText.\n\n---\n\n## Tail\n\nKeep me.\n');
    const dashRev = (await read('notes/sec-left-dash')).revision;
    const leftEdge = await call('edit_page', {
      slug: 'notes/sec-left-dash', expected_revision: dashRev, request_id: randomUUID(),
      section: { heading: 'Intro', mode: 'append', content: '## Timeline\n\nProse under timeline.' },
    });
    expect(leftEdge.isError).toBe(true);
    expect(leftEdge.text).toContain('edit_invalid');
    expect((await read('notes/sec-left-dash')).content).toContain('## Tail\n\nKeep me.');

    // 2. Replace ## Example (which has nested 4-backtick + 3-backtick + ~~~ fence) MUST NOT swallow ## Timeline sibling
    const okReplace = await call('edit_page', {
      slug: 'notes/sec-delim', expected_revision: rev0, request_id: randomUUID(),
      section: { heading: 'Example', mode: 'replace', content: 'Clean updated example.' },
    });
    expect({ isError: okReplace.isError, text: okReplace.text }).toMatchObject({ isError: false });
    const after = await read('notes/sec-delim');
    expect(after.content).toContain('## Example\n\nClean updated example.');
    expect(after.content).toContain('## Timeline\n\nProse timeline notes in truth.');
    expect(after.content).toContain('- 2026-01-01: Real timeline entry.');
  });

  test('explicit expect_matches: 1 uses non-overlapping count while omitted expect_matches keeps legacy uniqueness refusal', async () => {
    await seed('notes/em-overlap', '---\ntitle: Overlap\ntype: note\n---\n\nValue: aaa.\n');
    const rev0 = (await read('notes/em-overlap')).revision;

    // Omitted expect_matches retains legacy overlapping ambiguity check ("aa" matches at 0 and 1 in "aaa")
    const legacy = await call('edit_page', {
      slug: 'notes/em-overlap', expected_revision: rev0, request_id: randomUUID(),
      edits: [{ old_text: 'aa', new_text: 'X' }],
    });
    expect(legacy.isError).toBe(true);
    expect(legacy.text).toContain('edit_ambiguous_match');

    // Explicit expect_matches: 1 counts non-overlapping matches (1 match of "aa" in "aaa")
    const explicit1 = await call('edit_page', {
      slug: 'notes/em-overlap', expected_revision: rev0, request_id: randomUUID(),
      edits: [{ old_text: 'aa', new_text: 'X', expect_matches: 1 }],
    });
    expect({ isError: explicit1.isError, text: explicit1.text }).toMatchObject({ isError: false });
    expect((await read('notes/em-overlap')).content).toContain('Value: Xa.');
  });

  test('missing-section refusal redacts credential-like tokens in stored headings before persisting error details', async () => {
    const fakeTok = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
    await seed('notes/sec-redact', `---\ntitle: Redact Headings\ntype: note\n---\n\n## Token ${fakeTok}\n\nBody.\n`);
    const rev = (await read('notes/sec-redact')).revision;
    const miss = await call('edit_page', {
      slug: 'notes/sec-redact', expected_revision: rev, request_id: randomUUID(),
      section: { heading: 'Missing', mode: 'replace', content: 'x' },
    });
    expect(miss.isError).toBe(true);
    expect(miss.text).toContain('edit_no_match');
    expect(miss.text).not.toContain(fakeTok);
  });
});

describe('repo-less keyless PGLite parity for get_page section + edit_page section & expect_matches', () => {
  let dbOnly: PGLiteEngine;
  beforeAll(async () => {
    dbOnly = new PGLiteEngine();
    await dbOnly.connect({});
    await dbOnly.initSchema();
  }, 120_000);
  afterAll(async () => { await dbOnly?.disconnect(); });

  bunTest('full read/write section symmetry and expect_matches work with zero git checkout configured', async () => {
    const dispatch = (tool: string, args: Record<string, unknown>, surface: 'starter' | 'full' = 'starter') =>
      dispatchToolCall(dbOnly, tool, args, {
        remote: true, transport: 'stdio', surface,
        allowedOps: new Set(filterOpsForSurface(operations, surface).map(o => o.name)),
        sourceId: 'default',
      }).then(r => ({ isError: Boolean(r.isError), body: JSON.parse(r.content[0]?.text ?? '{}') }));

      const put = await dispatch('put_page', {
        slug: 'notes/repoless',
        content: '---\ntitle: Repoless\ntype: note\n---\n\n## Plan\n\nTODO step 1\nTODO step 2\n',
        request_id: randomUUID(),
      });
      expect(put.isError).toBe(false);

      const secRead = await dispatch('get_page', { slug: 'notes/repoless', section: 'Plan' }, 'starter');
      expect(secRead.isError).toBe(false);
      expect(secRead.body.section.heading).toBe('Plan');
      expect(secRead.body.edit_target?.revision).toBe(secRead.body.revision);

      const app = await dispatch('edit_page', {
        slug: 'notes/repoless', expected_revision: secRead.body.revision, request_id: randomUUID(),
        section: { heading: 'Plan', mode: 'append', content: 'TODO step 3' },
      }, 'starter');
      expect(app.isError).toBe(false);

      const create = await dispatch('edit_page', {
        slug: 'notes/repoless', expected_revision: app.body.revision, request_id: randomUUID(),
        section: { heading: 'Risks', mode: 'replace', content: 'None yet.', create_if_missing: true },
      }, 'starter');
      expect(create.isError).toBe(false);

      const em = await dispatch('edit_page', {
        slug: 'notes/repoless', expected_revision: create.body.revision, request_id: randomUUID(),
        edits: [{ old_text: 'TODO', new_text: 'DONE', expect_matches: 3 }],
      }, 'starter');
      expect(em.isError).toBe(false);

    const finalPage = await dispatch('get_page', { slug: 'notes/repoless', include_content: true }, 'starter');
    expect(finalPage.body.content).toContain('DONE step 1\nDONE step 2\nDONE step 3');
    expect(finalPage.body.content).toContain('## Risks\n\nNone yet.');
  }, 120_000);
});
