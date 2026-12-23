/**
 * Saving a page removed the indentation of its first line (#11933): a page that opens with an indented code block came
 * back as a paragraph, and an indented list changed its nesting. Pages keep it now, and an upgraded brain, whose pages
 * were stored without it while their files kept it, reads none of those files as edited.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { runEmbedCore } from '../src/commands/embed.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { ContentHashStream } from '../src/core/page-body/content-hash-stream.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { parseMarkdown, serializePageToMarkdown } from '../src/core/markdown.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { contentHash } from '../src/core/utils.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const CODE = '    npm install thing\n    npm test\n\nThen read the output.';
const LIST = '  - alpha\n  - beta\n  - gamma';
const TIMELINE = '  - 2026-01-02: indented entry\n  - 2026-01-03: second entry';
const doc = (body: string, timeline = '', title = 'Example') =>
  `---\ntype: note\ntitle: ${title}\n---\n\n${body}\n${timeline ? `\n<!-- timeline -->\n\n${timeline}\n` : ''}`;

describe('parseMarkdown keeps the first line as written', () => {
  test.each([
    ['an indented code block', CODE, CODE],
    ['an indented list', LIST, LIST],
    ['a tab', '\tcode\nafter', '\tcode\nafter'],
    ['blank lines before it, some holding spaces', `\n   \n\t\n${CODE}`, CODE],
    ['CRLF blank lines before it', '\r\n  \r\n    code\r\nafter', '    code\r\nafter'],
    ['spaces and blank lines at the end', 'text  \n   \n\n', 'text'],
    ['only whitespace', '  \n \t\n', ''],
    ['a byte order mark', '\uFEFF# Heading', '# Heading'],
    ['a no-break space', '\u00a0 text', ' text'],
  ])('%s', (_name, body, stored) => {
    expect(parseMarkdown(`---\ntype: note\ntitle: Example\n---\n${body}`).compiled_truth).toBe(stored);
  });

  test('the timeline keeps its first line too', () => {
    const page = parseMarkdown(doc(CODE, TIMELINE));
    expect([page.compiled_truth, page.timeline]).toEqual([CODE, TIMELINE]);
  });

  test('a saved page reads back the same for any body', () => {
    const line = fc.constantFrom('', '  ', '\t', '    code', '  - item', '\titem', 'text', '# Heading', '```', '---', '## Timeline', '- 2026-01-02: entry');
    fc.assert(fc.property(fc.array(line, { maxLength: 8 }), lines => {
      const first = parseMarkdown(doc(lines.join('\n')));
      const page = { type: first.type, title: first.title, compiled_truth: first.compiled_truth, timeline: first.timeline, frontmatter: first.frontmatter };
      const again = parseMarkdown(serializePageToMarkdown(page as never, first.tags));
      expect([again.compiled_truth, again.timeline]).toEqual([first.compiled_truth, first.timeline]);
    }), { numRuns: 2000 });
  });
});

describe('the content hash leaves the indentation out', () => {
  const meta = { type: 'note' as const, title: 'Example', frontmatter: { a: 1 }, tags: ['x'] };
  test.each([[CODE, TIMELINE], [LIST, ''], ['\t \tcode', '\t- 2026-01-02: entry'], ['', TIMELINE], ['plain', '']])('%j with %j', (compiled_truth, timeline) => {
    const page = { ...meta, compiled_truth, timeline }, older = contentHash({ ...meta, compiled_truth: compiled_truth.trim(), timeline: timeline.trim() });
    expect(contentHash(page)).toBe(older);
    for (let at = 0; at <= compiled_truth.length; at++) {
      const resumed = ContentHashStream.fromState(ContentHashStream.begin(page).pushTruth(compiled_truth.slice(0, at)).exportState()).pushTruth(compiled_truth.slice(at));
      const cut = Math.min(at, timeline.length);
      expect(ContentHashStream.fromState(resumed.pushTimeline(timeline.slice(0, cut)).exportState()).pushTimeline(timeline.slice(cut)).finish(page)).toBe(older);
    }
  });

  test('unless it is asked for it', () => {
    const page = { ...meta, compiled_truth: CODE, timeline: TIMELINE };
    expect(ContentHashStream.begin(page, true).pushTruth(CODE).pushTimeline(TIMELINE).finish(page)).toBe(contentHash(page, true));
    expect(contentHash(page, true)).not.toBe(contentHash(page));
    expect(contentHash({ ...page, compiled_truth: 'plain', timeline: '' }, true)).toBe(contentHash({ ...page, compiled_truth: 'plain', timeline: '' }));
  });

  test('and keeps every later indentation', () => {
    expect(contentHash({ ...meta, compiled_truth: 'a\n    b' })).not.toBe(contentHash({ ...meta, compiled_truth: 'a\nb' }));
    expect(contentHash({ ...meta, compiled_truth: '\n    b' })).not.toBe(contentHash({ ...meta, compiled_truth: 'b' }));
  });
});

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid',
  '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commitAll = (root: string, message: string) => { git(root, 'add', '-A'); git(root, 'commit', '-qm', message); };
const OPTS = { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true };
const file = (root: string, slug: string) => readFileSync(join(root, `${slug}.md`), 'utf8');
const write = (root: string, slug: string, content: string) => { mkdirSync(join(root, slug, '..'), { recursive: true }); writeFileSync(join(root, `${slug}.md`), content); };
const holds = async (engine: BrainEngine) => (await engine.executeRaw<{ r: { path: string; code: string } }>(
  "SELECT completed_keys->0 AS r FROM op_checkpoints WHERE op='sync-hold' ORDER BY fingerprint")).map(({ r }) => `${r.path} ${r.code}`);
const stored = async (engine: BrainEngine, slug: string) => {
  const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
  return { body: page.compiled_truth, timeline: page.timeline ?? '', revision: page.knowledge_revision };
};
/** The page as a gbrain before the fix stored it: body and timeline trimmed, the hash of that, and its index up to date. */
async function storedFlush(engine: BrainEngine, slug: string): Promise<void> {
  const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
  const old = { ...page, compiled_truth: page.compiled_truth.trim(), timeline: (page.timeline ?? '').trim(), tags: await engine.getTags(slug, { sourceId: 'default' }) };
  await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
    await tx.executeRaw("UPDATE pages SET compiled_truth=$2, timeline=$3, content_hash=$4 WHERE source_id='default' AND slug=$1", [slug, old.compiled_truth, old.timeline, contentHash(old)]);
    await tx.executeRaw("UPDATE pages SET text_projection_revision=knowledge_revision WHERE source_id='default' AND slug=$1", [slug]);
  }, TEST_WRITE_ATTRIBUTION));
}
const put = async (ctx: OperationContext, slug: string, content: string) => {
  const page = await ctx.engine.getPage(slug, { sourceId: 'default' });
  await submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: randomUUID(), content, ...(page ? { expected_revision: page.knowledge_revision } : {}) } });
  await settleManagedGitEffects(ctx.engine);
};

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const setupWith = (entries: Record<string, string>) => ({ root }: { root: string }) => {
    git(root, 'init', '-q');
    for (const [slug, content] of Object.entries(entries)) write(root, slug, content);
    commitAll(root, 'pages');
  };

  test(`[${backend}] a managed page keeps the indentation in the page, its file and the next sync`, () => managedBrain(async ({ engine, root, ctx }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    expect(await stored(engine, 'notes/file')).toMatchObject({ body: CODE, timeline: TIMELINE });
    await put(ctx, 'notes/put', doc(LIST, '', 'Put'));
    expect((await stored(engine, 'notes/put')).body).toBe(LIST);
    expect(parseMarkdown(file(root, 'notes/put')).compiled_truth).toBe(LIST);
    const before = [await stored(engine, 'notes/file'), await stored(engine, 'notes/put')];
    await performManagedSync(engine, { ...OPTS, full: true });
    expect([await stored(engine, 'notes/file'), await stored(engine, 'notes/put')]).toEqual(before);
    expect(await holds(engine)).toEqual([]);
  }, { databaseUrl, setup: setupWith({ 'notes/file': doc(CODE, TIMELINE) }) }), 180_000);

  test(`[${backend}] an upgraded brain holds no untouched file, takes a write, and takes the indentation with the next edit`, () => managedBrain(async ({ engine, root, ctx }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    const slugs = ['notes/untouched', 'notes/put', 'notes/edited', 'notes/unindented'];
    for (const slug of slugs) await storedFlush(engine, slug);
    const [untouched, head] = [await stored(engine, 'notes/untouched'), git(root, 'rev-parse', 'HEAD')];
    await performManagedSync(engine, OPTS);
    expect(await holds(engine)).toEqual([]);
    expect(await stored(engine, 'notes/untouched')).toEqual(untouched);
    expect([git(root, 'rev-parse', 'HEAD'), git(root, 'status', '--porcelain')]).toEqual([head, '']);

    const { body } = await stored(engine, 'notes/put');
    await put(ctx, 'notes/put', doc(`${body}\n\nAdded.`, '', 'put'));
    expect((await stored(engine, 'notes/put')).body).toBe(`${body}\n\nAdded.`);
    expect(file(root, 'notes/put')).toContain('Added.');

    write(root, 'notes/edited', doc(`${CODE}\n\nEdited in the file.`, '', 'edited'));
    write(root, 'notes/unindented', doc(CODE.trim(), '', 'unindented').replace('Then read', 'Now read'));
    commitAll(root, 'edit');
    await performManagedSync(engine, OPTS);
    expect(await holds(engine)).toEqual([]);
    expect((await stored(engine, 'notes/edited')).body).toBe(`${CODE}\n\nEdited in the file.`);
    expect((await stored(engine, 'notes/unindented')).body).toBe(CODE.trim().replace('Then read', 'Now read'));
  }, { databaseUrl, setup: setupWith(Object.fromEntries(['untouched', 'put', 'edited', 'unindented'].map(name => [`notes/${name}`, doc(CODE, '', name)]))) }), 180_000);

  test(`[${backend}] an edit that changes only the indentation is stored, from a file and from put_page`, () => managedBrain(async ({ engine, root, ctx }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    write(root, 'notes/file', doc(CODE, '', 'file'));
    commitAll(root, 'indent');
    await performManagedSync(engine, OPTS);
    expect((await stored(engine, 'notes/file')).body).toBe(CODE);
    await put(ctx, 'notes/put', doc(CODE, '', 'put'));
    expect([(await stored(engine, 'notes/put')).body, parseMarkdown(file(root, 'notes/put')).compiled_truth]).toEqual([CODE, CODE]);
    write(root, 'notes/file', doc(CODE.trim(), '', 'file'));
    commitAll(root, 'unindent');
    await performManagedSync(engine, OPTS);
    expect((await stored(engine, 'notes/file')).body).toBe(CODE.trim());
    expect(await holds(engine)).toEqual([]);
  }, { databaseUrl, setup: setupWith({ 'notes/file': doc(CODE.trim(), '', 'file'), 'notes/put': doc(CODE.trim(), '', 'put') }) }), 180_000);

  test(`[${backend}] a write never replaces a file edit that changed only the indentation and that only the file holds`, () => managedBrain(async ({ engine, root, ctx }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    const edits = { 'notes/indented': CODE.trim(), 'notes/committed': CODE.trim(), 'notes/timeline': 'Text.' };
    write(root, 'notes/committed', doc(CODE, '', 'committed'));
    commitAll(root, 'indent');
    write(root, 'notes/indented', doc(CODE, '', 'indented'));
    write(root, 'notes/timeline', doc('Text.', TIMELINE, 'timeline'));
    for (const [slug, body] of Object.entries(edits)) {
      const edited = file(root, slug);
      const timeline = slug === 'notes/timeline' ? TIMELINE.trimStart() : '';
      await expect(put(ctx, slug, doc(`${body}\n\nFrom another writer.`, timeline, slug.slice(6)))).rejects.toThrow();
      await settleManagedGitEffects(engine);
      const now = parseMarkdown(file(root, slug)), before = parseMarkdown(edited);
      expect([slug, now.compiled_truth, now.timeline]).toEqual([slug, before.compiled_truth, before.timeline]);
    }
  }, { databaseUrl, setup: setupWith({ 'notes/indented': doc(CODE.trim(), '', 'indented'), 'notes/committed': doc(CODE.trim(), '', 'committed'),
    'notes/timeline': doc('Text.', TIMELINE.trimStart(), 'timeline') }) }), 180_000);

  test(`[${backend}] a clean filter that hides the indentation from Git does not make a write replace the edit`, () => managedBrain(async ({ engine, root, ctx }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    writeFileSync(join(root, '.git/info/attributes'), '*.md filter=flush\n');
    git(root, 'config', 'filter.flush.clean', "sed 's/^ *npm install/npm install/'");
    const edited = doc(CODE, '', 'filtered');
    write(root, 'notes/filtered', edited);
    expect(git(root, 'diff', '--stat')).toBe('');
    await expect(put(ctx, 'notes/filtered', doc(`${CODE.trim()}\n\nFrom another writer.`, '', 'filtered'))).rejects.toThrow();
    expect(parseMarkdown(file(root, 'notes/filtered')).compiled_truth).toBe(CODE);
  }, { databaseUrl, setup: setupWith({ 'notes/filtered': doc(CODE.trim(), '', 'filtered') }) }), 180_000);

  test(`[${backend}] a write leaves an edited database-only cache file whose indentation changed`, () => managedBrain(async ({ engine, root, ctx }) => {
    const slug = 'conversations/example', edited = doc(CODE.replace('    npm install', '  npm install'), '', 'Cache');
    write(root, slug, edited);
    await expect(put(ctx, slug, doc(`${CODE}\n\nFrom another writer.`, '', 'Cache'))).rejects.toMatchObject({ code: 'source_changed' });
    expect(file(root, slug)).toBe(edited);
    write(root, slug, doc(CODE, '', 'Cache'));
    await put(ctx, slug, doc(`${CODE}\n\nFrom another writer.`, '', 'Cache'));
    expect(file(root, slug)).toContain('From another writer.');
  }, { databaseUrl, setup: async ({ engine, root }) => {
    git(root, 'init', '-q');
    writeFileSync(join(root, 'gbrain.yml'), 'storage:\n  db_only:\n    - conversations/\n');
    writeFileSync(join(root, '.gitignore'), 'conversations/\n');
    commitAll(root, 'config');
    await importFromContent(engine, 'conversations/example', doc(CODE, '', 'Cache'), { sourceId: 'default', noEmbed: true });
  } }), 180_000);
}

describe('importing an unchanged file over a page stored without its indentation', () => {
  let engine: PGLiteEngine;
  let embedded: string[] = [];
  beforeAll(async () => {
    configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'sk-test' } });
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
      embedded.push(...values);
      return { embeddings: values.map(() => [1, ...new Array(1535).fill(0)]), usage: { tokens: values.length } };
    }) as never);
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);
  afterAll(async () => { __setEmbedTransportForTests(null); resetGateway(); await engine.disconnect(); }, 30_000);
  beforeEach(() => { embedded = []; });

  const words = (word: string) => Array.from({ length: 400 }, (_, i) => `${word}${i}`).join(' ');
  test('stores the indentation once and embeds nothing again', async () => {
    const content = doc(`${CODE}\n\n## One\n\n${words('one')}\n\n## Two\n\n${words('two')}`);
    await importFromContent(engine, 'notes/import', content);
    expect(embedded.length).toBeGreaterThan(1);
    await storedFlush(engine, 'notes/import');
    embedded = [];
    expect((await importFromContent(engine, 'notes/import', content)).status).toBe('imported');
    expect(embedded).toEqual([]);
    expect((await stored(engine, 'notes/import')).body.startsWith(CODE)).toBe(true);
    expect((await importFromContent(engine, 'notes/import', content)).status).toBe('skipped');
  }, 60_000);

  test('embeds nothing again for a large page stored in segments', async () => {
    await engine.setConfig('pages.segmented_storage', 'on');
    const sections = Array.from({ length: 320 }, (_, i) => `## Part ${i}\n\n${words(`p${i}w`)}`).join('\n\n');
    const save = async (body: string) => {
      expect((await importFromContent(engine, 'notes/large', doc(body, '', 'Large'), { noEmbed: true })).status).toBe('imported');
      await runEmbedCore(engine, { stale: true, quiet: true });
      return (await engine.executeRaw<{ body_storage: string; bytes: number }>("SELECT body_storage, body_bytes::int AS bytes FROM pages WHERE slug='notes/large'"))[0]!;
    };
    const old = await save(`${CODE.trim()}\n\n${sections}`);
    expect(old.body_storage).toBe('segmented');
    expect(embedded.length).toBeGreaterThan(300);
    embedded = [];
    expect(await save(`${CODE}\n\n${sections}`)).toEqual({ body_storage: 'segmented', bytes: old.bytes + 4 });
    expect(embedded).toEqual([]);
    expect((await importFromContent(engine, 'notes/large', doc(`${CODE}\n\n${sections}`, '', 'Large'), { noEmbed: true })).status).toBe('skipped');
    expect(await save(`${CODE.replace('    ', '\t')}\n\n${sections}`)).toEqual({ body_storage: 'segmented', bytes: old.bytes + 1 });
  }, 120_000);
});
