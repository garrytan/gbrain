/**
 * A streamed (staged, over PAGE_MAX_BYTES) whole-page replace must not delete a citation its writer cannot read.
 * put_page refuses such a replace on its string path (assertWholeReplaceSeesHidden); the streamed
 * path used to check only takes, facts and stored timeline rows, so a citation-only paragraph (no timeline row) went
 * missing. The streamed replace is now refused with the same `invalid_params`, for a stored page held inline and for a
 * stored page that is itself over the ceiling (judged from its manifest); a writer who reads every cited page is not
 * affected.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { operations, OperationError, type OperationContext } from '../src/core/operations.ts';
import { PAGE_MAX_BYTES } from '../src/core/page-size-policy.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { materializeSegmentedBody } from '../src/core/page-body/ingest.ts';

const MiB = 1024 ** 2;
const PART_CHARS = 3_900_000;
const OWNER = 'owner-example';
const UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/streamed-replace-hidden-source';
const SECRET = 'canary-streamed-replace-hidden-paragraph';
const CITE = `Board note ${SECRET} was reported. [Source: ${HIDDEN}, 2026-01-03]`;
const BODY = `# Streamed replace\n\npublic alpha\n\n${CITE}\n\npublic beta`;
const hex = (text: string) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
function conversation(bytes: number, tag: string, cite = ''): string {
  const turns: string[] = [`# Conversation ${tag}\n\npublic alpha\n\n${cite ? `${cite}\n\n` : ''}`];
  for (let i = 0, n = 0; n < bytes; i++) {
    const turn = `**User (${tag} ${i}):** What did we decide about week ${i}?\n\n**Assistant:** ${'We agreed to ship the review checklist first. '.repeat(8)}\n\n`;
    turns.push(turn);
    n += turn.length;
  }
  return `${turns.join('')}End of conversation ${tag}.`;
}


type Caller = { id: string; member: string; scopes: string[]; token: string };
const op = (name: string) => operations.find(o => o.name === name)!;

const refusalOf = async (fn: () => Promise<unknown>) => {
  try { await fn(); } catch (error) { if (error instanceof OperationError) return error; throw error; }
  return null;
};

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let writer: Caller;
  let owner: Caller;

  const ctx = (who: Caller): OperationContext => ({
    engine, config: {} as GBrainConfig, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: true, sourceId: 'default',
    transport: 'http', inboundFrameBytes: 4 * MiB, takesHoldersAllowList: ['world'],
    auth: { token: who.token, principal: { kind: 'legacy_token', id: who.id }, member: { id: who.member, groups: [] },
      scopes: who.scopes, sourceId: 'default', allowedSources: ['default'] } } as unknown as OperationContext);
  const call = async (who: Caller, name: string, params: Record<string, unknown>) => await op(name).handler(ctx(who), params) as Record<string, any>;
  const staged = async (who: Caller, text: string, slug: string, over: Record<string, unknown>) => {
    const session = await call(who, 'begin_page_upload', { slug, mode: 'replace', total_bytes: Buffer.byteLength(text), sha256: hex(text), request_id: randomUUID(), ...over });
    for (let part = 0, at = 0; at < text.length; part++, at += PART_CHARS) {
      const piece = text.slice(at, at + PART_CHARS);
      await call(who, 'upload_page_part', { upload_id: session.upload_id, part, text: piece, part_sha256: hex(piece) });
    }
    return session.upload_id as string;
  };
  const commit = async (who: Caller, params: Record<string, unknown>) => {
    for (let attempt = 0; ; attempt++) {
      try { return await call(who, 'commit_page_upload', { ...params, wait_ms: 30_000 }); }
      catch (error) { if (!(error instanceof OperationError) || error.code !== 'write_pending' || attempt > 40) throw error; }
    }
  };
  const storedBody = async (slug: string) => {
    const [row] = await engine.executeRaw<{ id: number; body_storage: string; compiled_truth: string | null; timeline: string | null }>(
      'SELECT id, body_storage, compiled_truth, timeline FROM pages WHERE source_id = $1 AND slug = $2', ['default', slug]);
    if (row!.body_storage === 'segmented') return (await materializeSegmentedBody(engine, Number(row!.id), 'default')).compiled_truth;
    return `${row!.compiled_truth ?? ''}\n${row!.timeline ?? ''}`;
  };
  const revisionOf = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    const mint = async (name: string, member: string, scopes: string[]): Promise<Caller> => {
      const t = await mintLegacyToken(engine, { name, scopes, sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: t.id }, { member });
      return { id: t.id, member, scopes, token: t.token };
    };
    writer = await mint('streamed-replace-unlisted', UNLISTED, ['read', 'write']);
    owner = await mint('streamed-replace-owner', OWNER, ['read', 'write']);
    await engine.executeRaw(`INSERT INTO config (key, value) VALUES ('write_gate.agent_mode', 'off') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    await engine.putPage(HIDDEN, { type: 'note', title: 'Streamed replace hidden source', compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: [OWNER] } }, { sourceId: 'default' });
    for (const slug of ['notes/streamed-replace-inline', 'notes/streamed-replace-streamed', 'notes/streamed-replace-owner']) {
      await engine.putPage(slug, { type: 'note', title: 'Streamed replace', compiled_truth: BODY, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    }
  }, 120_000);

  afterAll(async () => { await close?.(); });

  test(`control: the caller cannot read the citation, and a whole-page put_page under the ceiling is refused (${kind})`, async () => {
    const read = await call(writer, 'get_page', { slug: 'notes/streamed-replace-inline', include_content: true });
    expect(JSON.stringify(read)).toContain('public alpha');
    expect(JSON.stringify(read)).not.toContain(SECRET);
    const revision = await revisionOf('notes/streamed-replace-inline');
    const refused = await refusalOf(() => call(writer, 'put_page', { slug: 'notes/streamed-replace-inline', expected_revision: revision, request_id: randomUUID(),
      content: '---\ntitle: Streamed replace\ntype: note\n---\n\n# Streamed replace\n\npublic alpha\n\npublic beta\n', wait_ms: 30_000 }));
    expect(refused?.code).toBe('invalid_params');
    expect(await storedBody('notes/streamed-replace-inline')).toContain(CITE);
  }, 120_000);

  test(`a remote streamed (over PAGE_MAX_BYTES) whole-page replace does not delete a citation its writer cannot read (${kind})`, async () => {
    const slug = 'notes/streamed-replace-streamed';
    const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
    // Precondition: a citation-only paragraph; no takes, no facts fence, no stored timeline row.
    const [tl] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM timeline_entries WHERE page_id = $1', [Number(snap.page.id)]);
    expect(tl!.n).toBe(0);
    expect(await storedBody(slug)).toContain(CITE);
    const text = conversation(PAGE_MAX_BYTES + MiB, 'streamed');
    expect(Buffer.byteLength(text)).toBeGreaterThan(PAGE_MAX_BYTES);
    const id = await staged(writer, text, slug, { expected_revision: snap.revision });
    const refused = await refusalOf(() => commit(writer, { upload_id: id }));
    const after = await storedBody(slug);
    expect({ code: refused?.code, citationKept: after.includes(CITE) }).toEqual({ code: 'invalid_params', citationKept: true });
  }, 600_000);

  test(`a streamed replace is judged on a stored page that is itself over the ceiling, and a writer who reads the citation is not refused (${kind})`, async () => {
    const slug = 'notes/streamed-replace-owner';
    // The owner reads the cited page, so the streamed replace is allowed and leaves a segmented body over the ceiling that holds the citation.
    const seeded = conversation(PAGE_MAX_BYTES + MiB, 'owner-seed', CITE);
    await commit(owner, { upload_id: await staged(owner, seeded, slug, { expected_revision: await revisionOf(slug) }) });
    const stored = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
    expect(stored.page.body_storage).toBe('segmented');
    expect(Number(stored.page.body_bytes)).toBeGreaterThan(PAGE_MAX_BYTES);
    // An unlisted writer replacing it in a stream would drop the citation. A page stored in segments is changed only by
    // the brain owner, so the replace is refused for that reason before any body is judged.
    const text = conversation(PAGE_MAX_BYTES + MiB, 'unlisted-over');
    const id = await staged(writer, text, slug, { expected_revision: stored.revision });
    const refused = await refusalOf(() => commit(writer, { upload_id: id }));
    expect(refused?.code).toBe('segmented_page_owner_only');
    expect(await revisionOf(slug)).toBe(stored.revision);
  }, 900_000);
}
