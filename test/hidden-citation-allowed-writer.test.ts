/**
 * A writer who may read every page a citation names gets that citation verbatim from get_page, so saving what it read
 * (with its own change) must work on every save path: a tail-checked append, an exact edit, an edit whose old text
 * spans the citation, a section replace, put_page and a streamed replace. The hidden-citation guards judge a queued
 * write by the access the writer's own read had. Here the brain owner, with default settings, reads a derived page
 * (an atom whose origin names the owner as reader) through its read lineage; reads pass such a page, so the guards
 * must too. A second writer holds a credential whose grant reads private pages in its source (private_pages:
 * granted_sources) and saves a page citing a private page. A writer who cannot read the cited page is still refused,
 * and its read still drops the citation.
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
import { importFromContent } from '../src/core/import-file.ts';
import { __resetPrivateVisibilityCacheForTests, type CallerAccess } from '../src/core/search/private-visibility.ts';
import { storedWriterCallerAccess } from '../src/core/persistence/page-visibility.ts';
import type { WriteAuthority } from '../src/core/persistence/model.ts';
import { openRustBrain, removeBrainDir, rustArmRequested } from './engine-parity/rust-arm.ts';

const OWNER = 'owner-example';
const GRANTED = 'granted-example';
const UNLISTED = 'unlisted-example';
const PRIVATE = 'notes/allowed-writer-private';
const ORIGIN = 'notes/allowed-writer-origin';
const DERIVED = 'atoms/allowed-writer-derived';
const SECRET = 'canary-allowed-writer-cited';
const CITE = `- **2026-01-05** | ${DERIVED} — ${SECRET}`;
const PRIVATE_SECRET = 'canary-allowed-writer-private';
const PRIVATE_CITE = `- **2026-01-06** | ${PRIVATE} — ${PRIVATE_SECRET}`;
const bodyCiting = (cite: string) => `# Allowed writer\n\npublic alpha\n\n${cite}\n\n## Details\n\nsection one\n\n${cite}\n\nsection two\n\npublic beta`;
const BODY = bodyCiting(CITE);
const PATHS = ['append', 'exact', 'spanning', 'section', 'put', 'streamed', 'prose', 'revision-append'] as const;
type SavePath = typeof PATHS[number];

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[]; privatePages?: { mode: 'granted_sources'; sources: string[] } };
type Call = { isError: boolean; text: string; body: Record<string, any> };

async function call(engine: BrainEngine, auth: Auth | null, name: string, params: Record<string, unknown>): Promise<Call> {
  const out = await dispatchToolCall(engine, name, params, (auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as never);
  const text = out.content.map(part => part.text).join('\n');
  let body: Record<string, any>;
  try {
    const lines = text.trimEnd().split('\n');
    const at = lines.findIndex(l => l.trimStart().startsWith('[gbrain'));
    body = JSON.parse((at === -1 ? lines : lines.slice(0, at)).join('\n')) as Record<string, any>;
  } catch {
    body = { text };
  }
  return { isError: out.isError === true, text, body };
}

const hex = (text: string) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
const slugOf = (who: string, path: SavePath) => `notes/allowed-writer-${who}-${path}`;

/** One read-modify-save on one path; returns the error code (null on success). */
async function save(engine: BrainEngine, auth: Auth, slug: string, path: SavePath, cite = CITE): Promise<string | null> {
  const CITE = cite;
  const read = await call(engine, auth, 'get_page', { slug, include_content: true });
  expect(read.isError).toBe(false);
  const content = String(read.body.content);
  const revision = String(read.body.revision);
  const request_id = randomUUID();
  const outcome = async (done: Call) => done.isError ? String(done.body.error ?? done.body.code ?? done.text) : null;
  if (path === 'append') {
    const tail = await call(engine, auth, 'get_page', { slug, body: 'none' });
    const tailSha = (tail.body.size as { tail_sha256?: unknown } | undefined)?.tail_sha256;
    expect(typeof tailSha).toBe('string');
    return outcome(await call(engine, auth, 'append_page', { slug, text: 'appended line', region: 'truth', expected_tail_sha256: tailSha, request_id, wait_ms: 30_000 }));
  }
  if (path === 'revision-append') {
    return outcome(await call(engine, auth, 'append_page', { slug, text: 'appended line', region: 'truth', expected_revision: revision, request_id, wait_ms: 30_000 }));
  }
  if (path === 'exact') {
    // The edit rewords the citation line itself, whichever citation the page carries: never a self-replacing no-op.
    const edit = { old_text: `section one\n\n${CITE}`, new_text: `section one\n\n${CITE} reworded` };
    expect(edit.new_text).not.toBe(edit.old_text);
    return outcome(await call(engine, auth, 'edit_page', { slug, expected_revision: revision, request_id, edits: [edit] }));
  }
  if (path === 'spanning') {
    return outcome(await call(engine, auth, 'edit_page', { slug, expected_revision: revision, request_id,
      edits: [{ old_text: `public alpha\n\n${CITE}\n\n## Details`, new_text: `public alpha rewritten\n\n${CITE}\n\n## Details` }] }));
  }
  if (path === 'section') {
    return outcome(await call(engine, auth, 'edit_page', { slug, expected_revision: revision, request_id,
      section: { heading: 'Details', mode: 'replace', content: `section one rewritten\n\n${CITE}\n\nsection two` } }));
  }
  if (path === 'prose') {
    return outcome(await call(engine, auth, 'edit_page', { slug, expected_revision: revision, request_id,
      edits: [{ old_text: 'public beta', new_text: 'public beta rewritten' }] }));
  }
  const modified = content.replace('public beta', 'public beta rewritten');
  expect(modified).not.toBe(content);
  if (path === 'put') return outcome(await call(engine, auth, 'put_page', { slug, content: modified, expected_revision: revision, request_id, wait_ms: 30_000 }));
  const session = await call(engine, auth, 'begin_page_upload', { slug, mode: 'replace', total_bytes: Buffer.byteLength(modified), sha256: hex(modified), expected_revision: revision, request_id });
  if (session.isError) return outcome(session);
  const part = await call(engine, auth, 'upload_page_part', { upload_id: session.body.upload_id, part: 0, text: modified, part_sha256: hex(modified) });
  if (part.isError) return outcome(part);
  return outcome(await call(engine, auth, 'commit_page_upload', { upload_id: session.body.upload_id, wait_ms: 30_000 }));
}

for (const kind of testBackends()) {
  describe(`an allowed writer saves what it read (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let owner: Auth;
    let granted: Auth;
    let unlisted: Auth;

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
      for (const member of [OWNER, GRANTED, UNLISTED]) await addMember(engine, member);
      await setOwner(engine, OWNER);
      __resetPrivateVisibilityCacheForTests();
      const mint = async (name: string, member: string): Promise<Auth> => {
        const t = await mintLegacyToken(engine, { name, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
        await bindCredential(engine, { kind: 'token', id: t.id }, { member });
        return { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: member, groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
      };
      owner = await mint('allowed-writer-owner', OWNER);
      unlisted = await mint('allowed-writer-unlisted', UNLISTED);
      // The credential's grant reads private pages in the source it names, as `gbrain auth` sets private_pages; the
      // request carries the same grant, as the HTTP transport builds it from the token row.
      granted = await mint('allowed-writer-granted', GRANTED);
      await engine.executeRaw(`UPDATE access_tokens SET private_pages = 'granted_sources' WHERE id = $1::uuid`, [granted.principal.id]);
      granted = { ...granted, privatePages: { mode: 'granted_sources', sources: ['default'] } };
      await engine.executeRaw(`INSERT INTO config (key, value) VALUES ('write_gate.agent_mode', 'off') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
      await engine.putPage(ORIGIN, { type: 'note', title: 'Allowed writer origin', compiled_truth: 'The origin names its reader.', timeline: '', frontmatter: { readable_by: [OWNER] } }, { sourceId: 'default' });
      await importFromContent(engine, DERIVED, ['---', 'type: note', 'title: Allowed writer derived', `derived_from: [${ORIGIN}]`, '---', '', 'A summary derived from the origin.'].join('\n'), { noEmbed: true, sourceId: 'default' } as never);
      await engine.putPage(PRIVATE, { type: 'note', title: 'Allowed writer private', compiled_truth: 'A private page.', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId: 'default' });
      for (const who of ['owner', 'unlisted']) for (const path of PATHS) {
        await engine.putPage(slugOf(who, path), { type: 'note', title: 'Allowed writer', compiled_truth: BODY, timeline: '', frontmatter: {} }, { sourceId: 'default' });
      }
      for (const who of ['granted', 'ungranted']) for (const path of PATHS) {
        await engine.putPage(slugOf(who, path), { type: 'note', title: 'Allowed writer', compiled_truth: bodyCiting(PRIVATE_CITE), timeline: '', frontmatter: {} }, { sourceId: 'default' });
      }
    }, 180_000);

    afterAll(async () => { await close?.(); });

    test('precondition: the owner reads the derived page and gets the citation verbatim; an unlisted writer gets neither', async () => {
      expect((await call(engine, owner, 'get_page', { slug: DERIVED })).isError).toBe(false);
      expect((await call(engine, unlisted, 'get_page', { slug: DERIVED })).isError).toBe(true);
      const ownerRead = await call(engine, owner, 'get_page', { slug: slugOf('owner', 'exact'), include_content: true });
      expect(String(ownerRead.body.content)).toContain(CITE);
      const unlistedRead = await call(engine, unlisted, 'get_page', { slug: slugOf('unlisted', 'exact'), include_content: true });
      expect(unlistedRead.text).not.toContain(SECRET);
      expect((await call(engine, granted, 'get_page', { slug: PRIVATE })).isError).toBe(false);
      expect((await call(engine, unlisted, 'get_page', { slug: PRIVATE })).isError).toBe(true);
      const grantedRead = await call(engine, granted, 'get_page', { slug: slugOf('granted', 'exact'), include_content: true });
      expect(String(grantedRead.body.content)).toContain(PRIVATE_CITE);
      const ungrantedRead = await call(engine, unlisted, 'get_page', { slug: slugOf('ungranted', 'exact'), include_content: true });
      expect(ungrantedRead.text).not.toContain(PRIVATE_SECRET);
    }, 120_000);

    for (const path of PATHS) {
      test(`the owner's ${path} save of what it read succeeds and keeps the citation`, async () => {
        const slug = slugOf('owner', path);
        expect({ path, refused: await save(engine, owner, slug, path) }).toEqual({ path, refused: null });
        const stored = await call(engine, null, 'get_page', { slug, include_content: true });
        expect(String(stored.body.content)).toContain(DERIVED);
        if (path === 'exact') expect(String(stored.body.content)).toContain(' reworded');
      }, 180_000);
    }

    for (const path of PATHS) {
      test(`a private-pages-granted writer's ${path} save of what it read succeeds and keeps the citation`, async () => {
        const slug = slugOf('granted', path);
        expect({ path, refused: await save(engine, granted, slug, path, PRIVATE_CITE) }).toEqual({ path, refused: null });
        const stored = await call(engine, null, 'get_page', { slug, include_content: true });
        expect(String(stored.body.content)).toContain(PRIVATE);
        if (path === 'exact') expect(String(stored.body.content)).toContain(' reworded');
      }, 180_000);
    }

    test('an unlisted writer\'s whole-page replace is still refused and the stored citation stays', async () => {
      const slug = slugOf('unlisted', 'put');
      expect(await save(engine, unlisted, slug, 'put')).toBe('invalid_params');
      const stored = await call(engine, null, 'get_page', { slug, include_content: true });
      expect(String(stored.body.content)).toContain(CITE);
    }, 120_000);

    test('a writer without the private-pages grant is still refused a whole-page replace over a private citation', async () => {
      const slug = slugOf('ungranted', 'put');
      expect(await save(engine, unlisted, slug, 'put', PRIVATE_CITE)).toBe('invalid_params');
      const stored = await call(engine, null, 'get_page', { slug, include_content: true });
      expect(String(stored.body.content)).toContain(PRIVATE_CITE);
    }, 120_000);
  });
}

// The Rust engine answers only the trusted local caller (mcp/engine-access-refusal.ts), so no remote save path above can
// run on it. What it does run is the stored writer's read view the guards use: its private-page sources come from the
// credential's live grant through the engine's typed token read, as on the SQL engines.
describe.skipIf(!rustArmRequested())('an allowed writer saves what it read (rust)', () => {
  test('a remote save is refused for want of access control, and the stored writer view reads the live private-pages grant', async () => {
    const rust = await openRustBrain();
    try {
      const engine = rust.engine as unknown as BrainEngine;
      const typed = engine as unknown as {
        insertAccessToken(r: Record<string, unknown>): Promise<{ id: string }>;
        writeAccessTokenPrivateGrant(id: string, axis: 'private_pages', value: string): Promise<void>;
      };
      // The Rust engine mints no token through raw SQL; its typed insert writes the rows.
      const insert = (name: string, revoked = false) => typed.insertAccessToken({ name, token_hash: `${name}-hash`, scopes: ['read', 'write'],
        permissions: { source_id: 'default' }, source_grant: 'scalar', source_id: 'default', federated_read: null, allowed_operations: null,
        takes_holders: ['world'], ...(revoked ? { revoked_at: new Date() } : {}) });
      const granted = await insert('rust-granted');
      const plain = await insert('rust-plain');
      const revoked = await insert('rust-revoked', true);
      for (const t of [granted, revoked]) await typed.writeAccessTokenPrivateGrant(t.id, 'private_pages', 'granted_sources');
      const view = async (id: string): Promise<Partial<CallerAccess>> =>
        storedWriterCallerAccess(engine, { version: 1, remote: true, principal: { kind: 'legacy_token', id }, scopes: ['read', 'write'] } as WriteAuthority);
      expect((await view(granted.id)).privateReadableSources).toEqual(['default']);
      expect((await view(plain.id)).privateReadableSources).toEqual([]);
      expect((await view(revoked.id)).privateReadableSources).toEqual([]);
      expect((await view(randomUUID())).privateReadableSources).toEqual([]);
      const auth = { token: 'rust-granted', principal: { kind: 'legacy_token', id: granted.id }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] } as unknown as Auth;
      const put = await call(engine, auth, 'put_page', { slug: 'notes/rust-allowed-writer', content: '# Rust\n\nbody', request_id: randomUUID() });
      expect(put.isError).toBe(true);
      expect(String(put.body.code ?? put.body.error)).toBe('engine_capability_missing');
    } finally {
      await rust.engine.disconnect();
      removeBrainDir(rust.dir);
    }
  }, 180_000);
});
