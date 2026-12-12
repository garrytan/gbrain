// Master-vs-head comparison for citations and timeline sources that are bare words (no '/').
// Each run builds a fresh brain from the same steps with the repo under test (PRIVACY_REPO), runs the same reads and
// writes as four callers (owner, allowed member, unlisted member, trusted local CLI), masks only values that differ
// between any two runs by nature (token, token id, timestamps, generated uuids, durations), and writes the outputs to
// PRIVACY_OUT. compare: bun bareword-replay.ts compare <master.json> <head.json>.
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

if (process.argv[2] === 'compare') {
  const a = JSON.parse(readFileSync(process.argv[3], 'utf8')), b = JSON.parse(readFileSync(process.argv[4], 'utf8'));
  let same = 0, diff = 0;
  const keys = Object.keys(a);
  if (JSON.stringify(keys) !== JSON.stringify(Object.keys(b))) throw Error('case lists differ');
  for (const k of keys) {
    if (a[k] === b[k]) same++;
    else { diff++; console.log(`DIFF ${k}\n  master: ${a[k].slice(0, 600)}\n  head:   ${b[k].slice(0, 600)}`); }
  }
  console.log(`${diff ? 'BARE_DIFFERS' : 'BARE_IDENTICAL'} ${same}/${keys.length} identical`);
  process.exit(diff ? 1 : 0);
}

const repo = process.env.PRIVACY_REPO!;
const load = (p: string) => import(pathToFileURL(`${repo}/${p}`).href);
const { PGLiteEngine } = await load('src/core/pglite-engine.ts');
const { PostgresEngine } = await load('src/core/postgres-engine.ts');
const { addMember, bindCredential } = await load('src/core/access/members.ts');
const { setOwner } = await load('src/core/access/owner.ts');
const { mintLegacyToken } = await load('src/core/token-mint.ts');
const { dispatchToolCall } = await load('src/mcp/dispatch.ts');
const { installFixtureChunks } = await load('test/helpers/page-projection.ts');
const { enableBeliefLedger } = await load('src/core/belief/coverage.ts');
const { disposePersistenceConsumer } = await load('src/core/persistence/service.ts');
const { __resetPrivateVisibilityCacheForTests } = await load('src/core/search/private-visibility.ts');

const backend = process.env.PRIVACY_BACKEND!;
const root = `/var/tmp/privacy-bare-${backend}`;
rmSync(root, { recursive: true, force: true });
mkdirSync(root, { recursive: true });
process.env.GBRAIN_HOME = root;
const engine = backend === 'postgres' ? new PostgresEngine() : new PGLiteEngine();
await engine.connect(backend === 'postgres'
  ? { database_url: process.env.PRIVACY_DB_URL! }
  : { engine: 'pglite', database_path: `${root}/db` });

const OWNER = 'owner-example', READER = 'reader-example', UNLISTED = 'unlisted-example';
const PARENT = 'people/bare-parent';
// The bare-word sources under test, and ordinary labels. Every one has no '/'.
const PRIV = 'bareprivroot', QUAR = 'barequarroot', DEL = 'baredelroot', QDEL = 'bareqdelroot', MISSING = 'baremissingword';
const SOURCES: Array<[string, string]> = [
  [PRIV, 'privatecanary'],
  [QUAR, 'quarantinecanary'],
  [DEL, 'deletedcanary'],
  [QDEL, 'quardeletedcanary'],
  [MISSING, 'missingcanary'],
  [`life-chronicle:event:${PRIV}`, 'eventcanary'],
  ['meeting', 'meetinglabel'],
  ['manual', 'manuallabel'],
  ['phone call with the team', 'freetextlabel'],
];
// Control run only: one path source (with '/') naming a private page, which this PR hides and master shows, so the
// comparison must report differences. It proves the comparison can see a changed answer.
if (process.env.PRIVACY_CONTROL === '1') SOURCES.push(['notes/bare-control-private', 'pathcontrolcanary']);
const bullet = (i: number, source: string, word: string) => `- **2026-11-${String(i + 1).padStart(2, '0')}** | ${source} — ${word}\n  ${word}-detail`;
const BODY = `# Bare parent\n\npublicword opening\n\n## Citations\n\n${SOURCES.map(([s, w], i) => bullet(i, s, w)).join('\n')}\n\n## Inline\n\nInline note [Source: ${PRIV}] and [Source: ${MISSING}] and [Source: meeting].\n\npublicword closing`;
const QUARANTINE = { quarantine: { reason: 'junk', detail: 'fixture', assessed_at: '2026-12-01T00:00:00.000Z' } };

await engine.initSchema();
await engine.setConfig('embedding.disabled', 'true');
await engine.setConfig('sync.write_through', 'false');
await engine.executeRaw(`INSERT INTO config (key, value) VALUES ('write_gate.agent_mode', 'off') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
for (const m of [OWNER, READER, UNLISTED]) await addMember(engine, m);
await setOwner(engine, OWNER);
__resetPrivateVisibilityCacheForTests();
const auth: Record<string, any> = {};
const secrets: string[] = [];
for (const [caller, member] of [['owner', OWNER], ['allowed', READER], ['unlisted', UNLISTED]]) {
  const m = await mintLegacyToken(engine, { name: `bare-${caller}`, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: m.id }, { member });
  auth[caller] = { token: m.token, principal: { kind: 'legacy_token', id: m.id }, member: { id: member, groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
  secrets.push(m.token, m.id);
}
const priv = { readable_by: [OWNER, READER] };
await engine.putPage(PRIV, { type: 'note', title: 'Private root', compiled_truth: 'Private root body.', timeline: '', frontmatter: priv }, { sourceId: 'default' });
await engine.putPage(QUAR, { type: 'note', title: 'Quarantined root', compiled_truth: 'Quarantined root body.', timeline: '', frontmatter: QUARANTINE }, { sourceId: 'default' });
await engine.putPage(DEL, { type: 'note', title: 'Deleted root', compiled_truth: 'Deleted root body.', timeline: '', frontmatter: priv }, { sourceId: 'default' });
await engine.putPage(QDEL, { type: 'note', title: 'Quarantined deleted root', compiled_truth: 'Body.', timeline: '', frontmatter: QUARANTINE }, { sourceId: 'default' });
if (process.env.PRIVACY_CONTROL === '1') await engine.putPage('notes/bare-control-private', { type: 'note', title: 'Control', compiled_truth: 'Control body.', timeline: '', frontmatter: priv }, { sourceId: 'default' });
await engine.putPage(PARENT, { type: 'person', title: 'Bare parent', compiled_truth: BODY, timeline: '', frontmatter: { valid_from: '2025-01-01' } }, { sourceId: 'default' });
await engine.createVersion(PARENT, { sourceId: 'default' });
await engine.putPage(PARENT, { type: 'person', title: 'Bare parent', compiled_truth: `${BODY}\n\nPublic revision.`, timeline: '', frontmatter: { valid_from: '2025-01-01' } }, { sourceId: 'default' });
await installFixtureChunks(engine, PARENT, [{ chunk_index: 0, chunk_text: BODY, chunk_source: 'compiled_truth', token_count: 120 }]);
for (const [i, [source, word]] of SOURCES.entries())
  await engine.addTimelineEntry(PARENT, { date: `2026-11-${String(i + 1).padStart(2, '0')}`, summary: `${word} entry`, source }, { sourceId: 'default' });
for (const slug of [DEL, QDEL]) await engine.softDeletePage(slug, { sourceId: 'default' });
await enableBeliefLedger(engine, 'default');
const [clock] = await engine.executeRaw('SELECT clock_timestamp() AS t');
const knownAt = new Date(clock.t).toISOString();
__resetPrivateVisibilityCacheForTests();

const mask = (text: string) => {
  // A window cursor is base64url JSON that carries the page revision (a generated uuid); decode it so the mask sees it.
  let t = text.replace(/gpw1\.([A-Za-z0-9_-]+)/g, (_m, b64) => `gpw1<${Buffer.from(b64, 'base64url').toString('utf8')}>`);
  for (const s of secrets) t = t.split(s).join('<secret>');
  return t
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)?/g, '<time>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\\?"([a-z_]*(?:_ms|elapsed|duration)[a-z_]*)\\?":\s*\d+(?:\.\d+)?/gi, '"$1":<ms>');
};
const ctxFor = (caller: string) => caller === 'local'
  ? { remote: false, sourceId: 'default', config: { embedding_disabled: true } }
  : { remote: true, transport: 'http', auth: auth[caller], sourceId: 'default', takesHoldersAllowList: ['world'], config: { embedding_disabled: true } };
const call = async (caller: string, op: string, params: any) => {
  const out = await dispatchToolCall(engine, op, params, ctxFor(caller) as never);
  return out as { isError?: boolean; content: Array<{ text: string }> };
};
const parse = (out: { content: Array<{ text: string }> }) => {
  const lines = out.content.map(p => p.text).join('\n').trimEnd().split('\n');
  const at = lines.findIndex(l => l.trimStart().startsWith('[gbrain'));
  try { return JSON.parse((at === -1 ? lines : lines.slice(0, at)).join('\n')); } catch { return {}; }
};

const CALLERS = ['owner', 'local', 'allowed', 'unlisted'];
const reads: Array<[string, string, any]> = [
  ['get_page_full', 'get_page', { slug: PARENT, include_content: true }],
  ['get_page_default', 'get_page', { slug: PARENT }],
  ['get_page_window', 'get_page', { slug: PARENT, lines: { from: 1, count: 80 } }],
  ['get_page_section', 'get_page', { slug: PARENT, section: 'Citations' }],
  ['get_page_grep', 'get_page', { slug: PARENT, grep: 'privatecanary' }],
  ['get_page_anchor', 'get_page', { slug: `${PARENT}#line=8` }],
  ['get_page_as_of', 'get_page', { slug: PARENT, as_of: '2026-12-09' }],
  ['get_page_edit_view', 'get_page', { slug: PARENT, body: 'window', lines: { from: 1, count: 80 }, view: 'markdown' }],
  ['get_page_timeline_entries', 'get_page', { slug: PARENT, include_timeline_entries: true }],
  ['get_versions_body', 'get_versions', { slug: PARENT, include_body: true }],
  ['get_versions_diff', 'get_versions', { slug: PARENT, include_body: true, diff: true, known_as_of: knownAt }],
  ['get_chunks', 'get_chunks', { slug: PARENT }],
  ['get_timeline', 'get_timeline', { slug: PARENT }],
  ['chronicle_day', 'chronicle_day', { date: '2026-11-01' }],
  ['chronicle_week', 'chronicle_day', { date: '2026-11-03', week: true }],
  ['chronicle_since', 'chronicle_since', { date: '2026-10-01' }],
  ['chronicle_on_this_day', 'chronicle_on_this_day', { date: '2027-11-01' }],
  ['chronicle_last_seen', 'chronicle_last_seen', { entity: PARENT, asof: '2026-12-01' }],
  ...SOURCES.map(([, w]) => [`search_${w}`, 'search', { query: w, match: 'keyword' }] as [string, string, any]),
  ['search_public', 'search', { query: 'publicword', match: 'keyword' }],
  ['search_detail', 'search', { query: 'privatecanary-detail', match: 'keyword' }],
  ['recall_private', 'recall', { query: 'privatecanary' }],
  ['recall_missing', 'recall', { query: 'missingcanary' }],
  ['recall_public', 'recall', { query: 'publicword' }],
];
const outputs: Record<string, string> = {};
const record = (key: string, out: { isError?: boolean; content: Array<{ text: string }> }) => {
  outputs[key] = mask(JSON.stringify({ isError: out.isError === true, text: out.content.map(p => p.text).join('\n') }));
};
try {
  // The first remote read in a process carries a once-per-session origin notice; a warm-up read per caller takes it.
  for (const c of CALLERS) await call(c, 'get_page', { slug: PARENT });
  for (const [name, op, params] of reads) for (const c of CALLERS) record(`${name}/${c}`, await call(c, op, params));
  // Writes by the unlisted remote writer: edit_page old_text on each bare-word line (precheck and save), an edit whose
  // old text spans two citations, and an append that cites the private root page; then every caller reads back.
  const rid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const rev = async (c: string) => String(parse(await call(c, 'get_page', { slug: PARENT, include_content: true })).revision);
  for (const [i, [source, word]] of SOURCES.entries()) {
    const line = `- **2026-11-${String(i + 1).padStart(2, '0')}** | ${source} — ${word}`;
    record(`edit_old_text_${word}/unlisted`, await call('unlisted', 'edit_page', { slug: PARENT, expected_revision: await rev('unlisted'), request_id: rid(i + 1),
      edits: [{ old_text: `${line}\n  ${word}-detail`, new_text: `${line} edited\n  ${word}-detail` }] }));
  }
  const span = `${SOURCES[0][1]} edited\n  ${SOURCES[0][1]}-detail\n- **2026-11-02** | ${QUAR}`;
  record('edit_old_text_spanning/unlisted', await call('unlisted', 'edit_page', { slug: PARENT, expected_revision: await rev('unlisted'), request_id: rid(50),
    edits: [{ old_text: span, new_text: span.replace('detail', 'detail spanned') }] }));
  record('append_cites_private_root/unlisted', await call('unlisted', 'append_page', { slug: PARENT, text: `- **2026-11-20** | ${PRIV} — appendedcanary`, region: 'truth',
    expected_revision: await rev('unlisted'), request_id: rid(60), wait_ms: 30_000 }));
  // Saves that carry only ordinary labels and bare words, by every remote caller (owner, allowed member, unlisted
  // writer): an exact edit, an append, and a whole-page replace of what the caller read.
  let n = 100;
  for (const c of ['owner', 'allowed', 'unlisted']) {
    const cur = parse(await call(c, 'get_page', { slug: PARENT, include_content: true }));
    record(`save_edit_label/${c}`, await call(c, 'edit_page', { slug: PARENT, expected_revision: String(cur.revision), request_id: rid(n++),
      edits: [{ old_text: '  freetextlabel-detail', new_text: `  freetextlabel-detail ${c}` }] }));
    record(`save_append_label/${c}`, await call(c, 'append_page', { slug: PARENT, text: `- **2026-11-2${n % 10}** | meeting — ${c}appendlabel`, region: 'truth',
      expected_revision: await rev(c), request_id: rid(n++), wait_ms: 30_000 }));
    const read = parse(await call(c, 'get_page', { slug: PARENT, include_content: true }));
    record(`save_put_label/${c}`, await call(c, 'put_page', { slug: PARENT, content: `${String(read.content)}\n\n- **2026-11-30** | manual — ${c}putlabel`,
      expected_revision: String(read.revision), request_id: rid(n++), wait_ms: 30_000 }));
  }
  for (const [name, op, params] of [
    ['after_get_page_full', 'get_page', { slug: PARENT, include_content: true }],
    ['after_get_page_edit_view', 'get_page', { slug: PARENT, body: 'window', lines: { from: 1, count: 80 }, view: 'markdown' }],
    ['after_get_versions_diff', 'get_versions', { slug: PARENT, include_body: true, diff: true, known_as_of: knownAt }],
    ['after_get_timeline', 'get_timeline', { slug: PARENT }],
  ] as Array<[string, string, any]>) for (const c of CALLERS) record(`${name}/${c}`, await call(c, op, params));
  writeFileSync(process.env.PRIVACY_OUT!, JSON.stringify(outputs, null, 1));
  const shown = (k: string, s: string) => outputs[k]?.includes(s);
  console.log(`BARE_CAPTURED backend=${backend} cases=${Object.keys(outputs).length} unlisted_sees_private_root_citation=${shown('get_page_full/unlisted', 'privatecanary')} errors=${Object.values(outputs).filter(v => v.startsWith('{"isError":true')).length}`);
} finally { await disposePersistenceConsumer(engine); await engine.disconnect(); }
