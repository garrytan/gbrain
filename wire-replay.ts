import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const repo = process.env.PRIVACY_REPO!;
const load = (p: string) => import(pathToFileURL(`${repo}/${p}`).href);
const { PGLiteEngine } = await load('src/core/pglite-engine.ts');
const { PostgresEngine } = await load('src/core/postgres-engine.ts');
const { addMember, bindCredential } = await load('src/core/access/members.ts');
const { setOwner } = await load('src/core/access/owner.ts');
const { mintLegacyToken } = await load('src/core/token-mint.ts');
const { dispatchToolCall } = await load('src/mcp/dispatch.ts');
const { installFixtureChunks } = await load('test/helpers/page-projection.ts');
const { createSegmentedPage } = await load('test/helpers/segmented-page.ts');
const { beliefPage } = await load('test/helpers/belief-ledger.ts');
const { submitPageMutation } = await load('src/core/persistence/page-mutations.ts');
const { disposePersistenceConsumer } = await load('src/core/persistence/service.ts');
const { enableBeliefLedger } = await load('src/core/belief/coverage.ts');
const { claimWorktree } = await load('src/core/persistence/ownership.ts');
const { chunkTimelineBullets } = await load('src/core/chunkers/bullet-chunks.ts');
const { __resetPrivateVisibilityCacheForTests } = await load('src/core/search/private-visibility.ts');
const backend = process.env.PRIVACY_BACKEND!;
const root = `/var/tmp/privacy-wire-${backend}`;
mkdirSync(root, { recursive: true });
process.env.GBRAIN_HOME = root;
const engine = backend === 'postgres' ? new PostgresEngine() : new PGLiteEngine();
await engine.connect(backend === 'postgres' ? { database_url: 'postgresql://postgres:privacy-local-only@127.0.0.1:5549/privacy_wire' } : { engine: 'pglite', database_path: `${root}/db` });
const slug = 'people/replay-parent', hidden = 'notes/replay-private';
const citation = `- **2025-06-18** | ${hidden} — hiddenword\n  private-detail`;
const truth = `# Parent\n\npublicword xy\n\n## Citation\n\n${citation}`;
let fixture: any;
if (process.env.PRIVACY_CAPTURE === '1') {
  if (existsSync(`${root}/fixture.json`)) throw Error('Refuse overwrite of baseline');
  await engine.initSchema();
  await engine.setConfig('embedding.disabled', 'true');
  await engine.setConfig('sync.write_through', 'false');
  for (const m of ['owner-example', 'reader-example', 'unlisted-example']) await addMember(engine, m);
  await setOwner(engine, 'owner-example');
  __resetPrivateVisibilityCacheForTests();
  const auth: Record<string, unknown> = {};
  for (const [caller, member] of [['owner', 'owner-example'], ['allowed', 'reader-example'], ['unlisted', 'unlisted-example']]) {
    const m = await mintLegacyToken(engine, { name: `replay-${caller}`, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: m.id }, { member });
    auth[caller] = { token: m.token, principal: { kind: 'legacy_token', id: m.id }, member: { id: member, groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
  }
  await engine.putPage(hidden, { type: 'note', title: 'Private source', compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: ['owner-example', 'reader-example'] } }, { sourceId: 'default' });
  await engine.putPage(slug, { type: 'person', title: 'Parent', compiled_truth: truth, timeline: '', frontmatter: { valid_from: '2025-01-01' } }, { sourceId: 'default' });
  await engine.createVersion(slug, { sourceId: 'default' });
  await engine.putPage(slug, { type: 'person', title: 'Parent', compiled_truth: `${truth}\n\nPublic revision.`, timeline: '', frontmatter: { valid_from: '2025-01-01' } }, { sourceId: 'default' });
  await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: truth, chunk_source: 'compiled_truth', token_count: 50 }]);
  const long = `${citation}\n  ${'continuationword '.repeat(1200)}`;
  await engine.putPage('people/replay-split', { type: 'person', title: 'Split parent', compiled_truth: long, timeline: '', frontmatter: {} }, { sourceId: 'default' });
  await installFixtureChunks(engine, 'people/replay-split', chunkTimelineBullets(long).map((c: any, i: number) => ({ chunk_index: i, chunk_text: c.text, chunk_source: 'compiled_truth', token_count: c.tokens })));
  const chunks = await engine.getChunkPage('people/replay-split', { sourceId: 'default', fromIndex: 0, limit: 50 });
  await engine.setConfig('pages.segmented_storage', 'on');
  await createSegmentedPage(engine, { slug: 'people/replay-segmented', truth: `${truth}\n  ${'continuationword '.repeat(80000)}`, meta: { type: 'person', title: 'Segmented parent', frontmatter: { valid_from: '2025-01-01' } } });
  mkdirSync(`${root}/content`, { recursive: true });
  await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [`${root}/content`, 'default']);
  await claimWorktree(engine, 'default', `${root}/content`);
  const ctx = { engine, sourceId: 'default', remote: false, dryRun: false, config: { engine: backend, embedding_disabled: true }, logger: { info() {}, warn() {}, error() {} } };
  await submitPageMutation(ctx, { operation: 'put_page', params: { slug: 'people/replay-facts', content: beliefPage({ type: 'person', title: 'Facts parent', prose: truth, facts: [{ claim: 'private-first', visibility: 'private' }, { claim: 'world-second' }, { claim: 'world-third' }] }), force: true, request_id: crypto.randomUUID() } });
  for (const [date, summary, source] of [['2026-11-01', 'replay visible entry', ''], ['2026-11-02', 'replay hidden entry', hidden]] as const)
    await engine.addTimelineEntry(slug, { date, summary, ...(source ? { source } : {}) }, { sourceId: 'default' });
  await enableBeliefLedger(engine, 'default');
  const [clock] = await engine.executeRaw('SELECT clock_timestamp() AS t');
  fixture = { auth, chunkId: chunks.chunks.at(-1).id, at: new Date(clock.t).toISOString() };
  writeFileSync(`${root}/fixture.json`, JSON.stringify(fixture), { mode: 0o600 });
} else fixture = JSON.parse(readFileSync(`${root}/fixture.json`, 'utf8'));
__resetPrivateVisibilityCacheForTests();
const surfaces: Array<[string, string, any]> = [
  ['full', 'get_page', { slug, include_content: true }],
  ['window', 'get_page', { slug, lines: { from: 1, count: 80 } }],
  ['section', 'get_page', { slug, section: 'Citation' }],
  ['grep', 'get_page', { slug, grep: 'hiddenword' }],
  ['anchor', 'get_page', { slug: `${slug}#line=7` }],
  ['as_of', 'get_page', { slug, as_of: '2026-12-09' }],
  ['versions', 'get_versions', { slug, include_body: true }],
  ['chunks', 'get_chunks', { slug }],
  ['split_chunks', 'get_chunks', { slug: 'people/replay-split' }],
  ['around', 'get_page', { slug: 'people/replay-split', around_chunk_id: fixture.chunkId }],
  ['keyword', 'search', { query: 'hiddenword', match: 'keyword' }],
  ['keyword_multi', 'search', { query: 'publicword hiddenword', match: 'keyword' }],
  ['keyword_short', 'search', { query: 'xy hiddenword', match: 'keyword' }],
  ['recall_hidden', 'recall', { query: 'hiddenword' }],
  ['recall_public', 'recall', { query: 'publicword' }],
  ['known_as_of', 'get_page', { slug, known_as_of: fixture.at }],
  ['known_versions', 'get_versions', { slug, known_as_of: fixture.at, include_body: true, diff: true }],
  ['segmented', 'get_page', { slug: 'people/replay-segmented', lines: { from: 1, count: 20 } }],
  ['segmented_markdown', 'get_page', { slug: 'people/replay-segmented', lines: { from: 1, count: 20 }, view: 'markdown' }],
  ['segmented_as_of', 'get_page', { slug: 'people/replay-segmented', as_of: '2026-12-09' }],
  ['facts_window', 'get_page', { slug: 'people/replay-facts', lines: { from: 1, count: 80 } }],
  ['timeline', 'get_timeline', { slug }],
  ['chronicle_day', 'chronicle_day', { date: '2026-11-01' }],
];
const outputs: Record<string, string> = {};
try {
  for (const [surface, op, params] of surfaces) for (const caller of ['owner', 'local', 'allowed']) {
    const out = await dispatchToolCall(engine, op, params, caller === 'local' ? { remote: false, sourceId: 'default', config: { embedding_disabled: true } } : { remote: true, transport: 'http', auth: fixture.auth[caller], sourceId: 'default', takesHoldersAllowList: ['world'], config: { embedding_disabled: true } });
    outputs[`${surface}/${caller}`] = JSON.stringify(out);
  }
  const stripTimings = (raw: string) => {
    const walk = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(walk);
      if (typeof v === 'object' && v !== null) {
        const out: Record<string, unknown> = {};
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
          if (/_ms$|^timings$/.test(k)) continue; // elapsed timings are the only nondeterminism
          out[k] = walk(val);
        }
        return out;
      }
      return v;
    };
    return JSON.stringify(walk(JSON.parse(raw)));
  };
  if (process.env.PRIVACY_CAPTURE === '1') writeFileSync(`${root}/baseline.json`, JSON.stringify(outputs));
  else {
    const before = JSON.parse(readFileSync(`${root}/baseline.json`, 'utf8'));
    let changed = 0;
    for (const key of Object.keys(before)) {
      const same = stripTimings(before[key]) === stripTimings(outputs[key]);
      if (!same) { changed++; writeFileSync(`${root}/${key.replace('/', '-')}-after.txt`, outputs[key]); }
      console.log(`${same ? 'PASS' : 'FAIL'} ${backend} ${key}`);
    }
    if (changed) throw Error(`${changed} authorized wire outputs changed`);
  }
  console.log(`WIRE_${process.env.PRIVACY_CAPTURE === '1' ? 'CAPTURED' : 'IDENTICAL'} backend=${backend} cases=${Object.keys(outputs).length}`);
} finally { await disposePersistenceConsumer(engine); await engine.disconnect(); }
