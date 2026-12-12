/**
 * A remote writer may add a citation that names a page it cannot read. Doing so must not tell it whether that page
 * exists: everything the writer can observe while it saves the new citation and reads its own page back has to be the
 * same when the cited slug is a live private page as when no page has that slug.
 *
 * Two brains are built the same way, step for step, except for one page: in the first, the cited slug is a private
 * page; in the second, a private page with another slug of the same length takes its place, so page counts and
 * ids line up. The same writer (no read access to private pages) then runs the same calls with the same request ids
 * in both: an edit that adds the citation, its own reads of the page (full content, default, body none with the tail
 * digest, version history, links), an edit precheck on the cited line, an append that cites the slug again, a
 * whole-page replace and a streamed replace. Each answer is compared whole: isError, code, message, body, advisories
 * and notices. Only values that differ between any two runs by nature (timestamps, generated ids, durations) are
 * masked; the mask names them.
 *
 * Both slug shapes run: a path (`notes/...`) and a bare root-level word with no '/'. A missing path hides like an
 * unreadable page, so both brains hide the path citation. A bare word is never hidden (master's behaviour), so both
 * brains show it, whether or not a private root-level page has that name. The Life Chronicle reads and the timeline
 * read cover the source-mention filter.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';

const OWNER = 'owner-example';
const WRITER = 'writer-example';
const HOST = 'notes/cite-existence-host';
/** The cited slug and its same-length stand-in, per slug shape. */
const SHAPES = [
  { label: '', cited: 'notes/cite-existence-cited-p', decoy: 'notes/cite-existence-decoy-p', shown: false },
  { label: ', bare root-level word', cited: 'cite-existence-cited-p', decoy: 'cite-existence-decoy-p', shown: true },
] as const;
const NOTE = 'written by the writer';
const BODY = '# Cite existence\n\npublic alpha\n\n## Details\n\nsection one\n\npublic beta';
const PUT_HOST = 'notes/cite-existence-put';
const STREAM_HOST = 'notes/cite-existence-streamed';
const inlineOf = (cited: string, how: string) => `# Cite existence ${how}\n\npublic gamma, saved by ${how}. [Source: ${cited}]\n\npublic delta`;
const bulletOf = (cited: string, day: string, text = NOTE) => `- **2026-02-${day}** | ${cited} — ${text}`;

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };
type Seen = { step: string; isError: boolean; text: string };

const hex = (text: string) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

/** Masks only values that differ between any two runs by nature; everything else stays as the writer sees it. */
function mask(text: string, token: string, tokenId: string): string {
  return text
    .split(token).join('<token>')
    .split(tokenId).join('<token-id>')
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)?/g, '<time>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/"([a-z_]*(?:_ms|elapsed|duration)[a-z_]*)":\s*\d+(?:\.\d+)?/gi, '"$1":<ms>');
}

/** Opens one brain; the PGLite engine comes from the caller's beforeAll, as test isolation requires. */
async function openBrain(kind: string, pglite: () => PGLiteEngine): Promise<{ engine: BrainEngine; close: () => Promise<void> }> {
  if (kind === 'postgres') return isolatedPersistencePostgres(process.env.DATABASE_URL!);
  const e = pglite();
  await e.connect({ engine: 'pglite' } as never);
  await e.initSchema();
  return { engine: e, close: () => e.disconnect() };
}

/** Builds one brain; `privateSlug` is the one page that differs between the two brains. */
async function seed(engine: BrainEngine, privateSlug: string): Promise<Auth> {
  for (const member of [OWNER, WRITER]) await addMember(engine, member);
  await setOwner(engine, OWNER);
  __resetPrivateVisibilityCacheForTests();
  const t = await mintLegacyToken(engine, { name: 'cite-existence-writer', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: t.id }, { member: WRITER });
  await engine.executeRaw(`INSERT INTO config (key, value) VALUES ('write_gate.agent_mode', 'off') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  await engine.putPage(privateSlug, { type: 'note', title: 'Cite existence private', compiled_truth: 'A private page.', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId: 'default' });
  await engine.putPage(HOST, { type: 'note', title: 'Cite existence', compiled_truth: BODY, timeline: '', frontmatter: {} }, { sourceId: 'default' });
  return { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: WRITER, groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
}

/** The writer's whole session: every save that names CITED and every read-back, with fixed request ids. */
async function observe(engine: BrainEngine, auth: Auth, ids: string[], CITED: string): Promise<Seen[]> {
  const bullet = (day: string, text = NOTE) => bulletOf(CITED, day, text);
  const inlineCited = (how: string) => inlineOf(CITED, how);
  const seen: Seen[] = [];
  const run = async (step: string, name: string, params: Record<string, unknown>) => {
    const out = await dispatchToolCall(engine, name, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
    const text = out.content.map(part => part.text).join('\n');
    seen.push({ step, isError: out.isError === true, text: mask(text, auth.token, auth.principal.id) });
    const lines = text.trimEnd().split('\n');
    const at = lines.findIndex(l => l.trimStart().startsWith('[gbrain'));
    try { return JSON.parse((at === -1 ? lines : lines.slice(0, at)).join('\n')) as Record<string, any>; } catch { return {} as Record<string, any>; }
  };
  const revision = async (step: string) => String((await run(step, 'get_page', { slug: HOST, include_content: true })).revision);

  await run('edit adds the citation', 'edit_page', { slug: HOST, expected_revision: await revision('read before the edit'), request_id: ids[0],
    edits: [{ old_text: 'public alpha', new_text: `public alpha\n\n${bullet('01')}` }] });
  await run('read back, default', 'get_page', { slug: HOST });
  await run('read back, body none', 'get_page', { slug: HOST, body: 'none' });
  await run('read back, versions', 'get_versions', { slug: HOST, include_body: true });
  await run('read back, timeline', 'get_timeline', { slug: HOST });
  await run('read back, links', 'get_links', { slug: HOST });
  await run('read back, backlinks of the cited slug', 'get_backlinks', { slug: CITED });
  await run('read back, chronicle day', 'chronicle_day', { date: '2026-02-01' });
  await run('read back, chronicle week', 'chronicle_day', { date: '2026-02-01', week: true });
  await run('read back, chronicle since', 'chronicle_since', { date: '2026-01-01' });
  await run('read back, chronicle on this day', 'chronicle_on_this_day', { date: '2027-02-01' });
  await run('read back, chronicle last seen', 'chronicle_last_seen', { entity: HOST, asof: '2026-03-01' });
  await run('edit precheck on the cited line', 'edit_page', { slug: HOST, expected_revision: await revision('read before the precheck'), request_id: ids[1],
    edits: [{ old_text: bullet('01'), new_text: bullet('01', `${NOTE} again`) }] });
  await run('append cites the slug again', 'append_page', { slug: HOST, text: bullet('02'), region: 'truth', expected_revision: await revision('read before the append'), request_id: ids[2], wait_ms: 30_000 });
  const read = await run('read before the replace', 'get_page', { slug: HOST, include_content: true });
  const replaced = `${String(read.content)}\n\n${bullet('03')}`;
  await run('whole-page replace', 'put_page', { slug: HOST, content: replaced, expected_revision: String(read.revision), request_id: ids[3], wait_ms: 30_000 });
  // A new page saved whole with an inline citation, then read back.
  await run('put creates a page citing the slug', 'put_page', { slug: PUT_HOST, content: inlineCited('put'), request_id: ids[5], wait_ms: 30_000 });
  await run('read back the put page', 'get_page', { slug: PUT_HOST, include_content: true });
  await run('read back the put page, body none', 'get_page', { slug: PUT_HOST, body: 'none' });
  await run('read back the put page, links', 'get_links', { slug: PUT_HOST });
  const again = await run('read before the streamed replace', 'get_page', { slug: HOST, include_content: true });
  const streamed = `${String(again.content)}\n\n${bullet('04')}`;
  const session = await run('streamed replace begins', 'begin_page_upload', { slug: HOST, mode: 'replace', total_bytes: Buffer.byteLength(streamed), sha256: hex(streamed), expected_revision: String(again.revision), request_id: ids[4] });
  if (typeof session.upload_id === 'string') {
    await run('streamed replace part', 'upload_page_part', { upload_id: session.upload_id, part: 0, text: streamed, part_sha256: hex(streamed) });
    await run('streamed replace commits', 'commit_page_upload', { upload_id: session.upload_id, wait_ms: 30_000 });
  }
  const fresh = inlineCited('streamed');
  const created = await run('streamed create begins', 'begin_page_upload', { slug: STREAM_HOST, mode: 'create', total_bytes: Buffer.byteLength(fresh), sha256: hex(fresh), request_id: ids[6] });
  if (typeof created.upload_id === 'string') {
    await run('streamed create part', 'upload_page_part', { upload_id: created.upload_id, part: 0, text: fresh, part_sha256: hex(fresh) });
    await run('streamed create commits', 'commit_page_upload', { upload_id: created.upload_id, wait_ms: 30_000 });
  }
  await run('read back the streamed page', 'get_page', { slug: STREAM_HOST, include_content: true });
  await run('final backlinks of the cited slug', 'get_backlinks', { slug: CITED });
  await run('final read back, full', 'get_page', { slug: HOST, include_content: true });
  await run('final read back, body none', 'get_page', { slug: HOST, body: 'none' });
  await run('final read back, timeline', 'get_timeline', { slug: HOST });
  await run('final chronicle since', 'chronicle_since', { date: '2026-01-01' });
  return seen;
}

for (const kind of testBackends()) for (const { label, cited: CITED, decoy: DECOY, shown } of SHAPES) {
  describe(`citing a page the writer cannot read shows nothing about whether it exists (${kind}${label})`, () => {
    let exists: { engine: BrainEngine; close: () => Promise<void> };
    let missing: { engine: BrainEngine; close: () => Promise<void> };
    let existsAuth: Auth;
    let missingAuth: Auth;

    beforeAll(async () => {
      const pglite = () => new PGLiteEngine();
      exists = await openBrain(kind, pglite);
      existsAuth = await seed(exists.engine, CITED);
      missing = await openBrain(kind, pglite);
      missingAuth = await seed(missing.engine, DECOY);
    }, 180_000);

    afterAll(async () => { await exists?.close(); await missing?.close(); });

    test('precondition: the cited slug is a private page in one brain and absent in the other', async () => {
      expect((await exists.engine.getPage(CITED, { sourceId: 'default' }))?.slug).toBe(CITED);
      expect(await missing.engine.getPage(CITED, { sourceId: 'default' })).toBeNull();
      expect((await missing.engine.getPage(DECOY, { sourceId: 'default' }))?.slug).toBe(DECOY);
    }, 60_000);

    test('every save and read-back answers the same for a live private page and a missing slug', async () => {
      const ids = Array.from({ length: 7 }, () => randomUUID());
      // The first remote read in a process carries a once-per-session origin notice; a warm-up read in each brain takes
      // it, so neither brain's compared session starts with it.
      for (const [b, a] of [[exists, existsAuth], [missing, missingAuth]] as const) {
        await dispatchToolCall(b.engine, 'get_page', { slug: HOST }, { remote: true, transport: 'http', auth: a, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
      }
      const seenExists = await observe(exists.engine, existsAuth, ids, CITED);
      __resetPrivateVisibilityCacheForTests();
      const seenMissing = await observe(missing.engine, missingAuth, ids, CITED);
      expect(seenExists.map(s => s.step)).toContain('edit adds the citation');
      // The writer's own first save of the citation succeeds in both brains.
      expect(seenExists.find(s => s.step === 'edit adds the citation')?.isError).toBe(false);
      expect(seenMissing).toEqual(seenExists);
      // A path citation hides in both brains; a bare word shows in both, as on master.
      expect(seenExists.find(s => s.step === 'final read back, full')?.text.includes(`${CITED} — ${NOTE}`)).toBe(shown);
    }, 300_000);
  });
}
