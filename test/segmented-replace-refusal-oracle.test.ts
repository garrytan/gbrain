/**
 * A non-owner's streamed replace of a page stored in segments is refused one way, whatever the page holds.
 *
 * 1. Protects: a remote caller who reads as a non-owner gets the one content-independent refusal
 *    `segmented_page_owner_only` from commit_page_upload on every segmented page, and nothing is written. The refusal
 *    comes before any check that reads the page (its hidden takes, facts or timeline rows, or what it cites).
 * 2. Fails when: a page that holds a timeline row answers the non-owner with `upload_protected_content` while a page
 *    without one answers `segmented_page_owner_only`: the refusal then tells the caller whether the page has rows it
 *    cannot read. Fails too when a non-owner's put_page, or a put_pages entry, over a segmented page answers
 *    `page_shrink_refused` with the stored body's byte count (the size of text only the owner reads), or any refusal
 *    other than the owner-only one.
 * 3. PGLite always, PostgreSQL when DATABASE_URL is set. The Rust engine answers only the trusted local caller: with
 *    GBRAIN_TEST_RUST_ARM=1 the last case shows a remote begin_page_upload is refused there before any work, in the same
 *    words for both pages, so it has no page-dependent refusal to give.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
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
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { openRustBrain, removeBrainDir, rustArmRequested } from './engine-parity/rust-arm.ts';

const MiB = 1024 ** 2;
const PART_CHARS = 3_900_000;
const OWNER = 'owner-example';
const UNLISTED = 'unlisted-example';
const hex = (text: string) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
function conversation(bytes: number, tag: string): string {
  const turns: string[] = [`# Conversation ${tag}\n\npublic alpha\n\n`];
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
  const revisionOf = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
  const PLAIN = 'notes/segmented-refusal-plain';
  const TIMELINE = 'notes/segmented-refusal-timeline';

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
    writer = await mint('segmented-refusal-unlisted', UNLISTED, ['read', 'write']);
    owner = await mint('segmented-refusal-owner', OWNER, ['read', 'write']);
    await engine.executeRaw(`INSERT INTO config (key, value) VALUES ('write_gate.agent_mode', 'off') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    for (const slug of [PLAIN, TIMELINE]) {
      await engine.putPage(slug, { type: 'note', title: 'Segmented refusal', compiled_truth: '# Segmented refusal\n\npublic alpha', timeline: '', frontmatter: {} }, { sourceId: 'default' });
      // The owner streams a body over the ceiling, so the page is stored in segments.
      await commit(owner, { upload_id: await staged(owner, conversation(PAGE_MAX_BYTES + MiB, `seed ${slug}`), slug, { expected_revision: await revisionOf(slug) }) });
      expect((await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.body_storage).toBe('segmented');
    }
    // The second page differs only in holding one timeline row.
    const id = Number((await engine.readPageSnapshot(TIMELINE, { sourceId: 'default' }))!.page.id);
    await engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, '2026-01-03', '', 'Board meeting held', '')`, [id]);
  }, 900_000);

  afterAll(async () => { await close?.(); });

  test(`a non-owner's streamed replace of a segmented page is refused the same way whether or not the page has timeline rows (${kind})`, async () => {
    const result: Record<string, unknown> = {};
    for (const slug of [PLAIN, TIMELINE]) {
      const before = await revisionOf(slug);
      const id = await staged(writer, conversation(PAGE_MAX_BYTES + MiB, `unlisted ${slug}`), slug, { expected_revision: before });
      const refused = await refusalOf(() => commit(writer, { upload_id: id }));
      result[slug] = { code: refused?.code ?? null, reason: refused?.reason ?? null, unchanged: (await revisionOf(slug)) === before };
    }
    expect(result).toEqual({
      [PLAIN]: { code: 'segmented_page_owner_only', reason: null, unchanged: true },
      [TIMELINE]: { code: 'segmented_page_owner_only', reason: null, unchanged: true },
    });
  }, 900_000);

  test(`a non-owner's put_page over a segmented page is refused the same way for every page, with no stored size (${kind})`, async () => {
    const result: Record<string, unknown> = {};
    for (const slug of [PLAIN, TIMELINE]) {
      for (const shrink of [false, true]) {
        const before = await revisionOf(slug);
        const refused = await refusalOf(() => call(writer, 'put_page', { slug, content: '# Small\n\npublic alpha replaced', expected_revision: before, wait_ms: 30_000, ...(shrink ? { allow_shrink: true } : {}) }));
        result[`${slug} ${shrink}`] = { code: refused?.code ?? null, digits: /\d{4,}/.test(refused?.message ?? ''), unchanged: (await revisionOf(slug)) === before };
      }
    }
    const refusal = { code: 'segmented_page_owner_only', digits: false, unchanged: true };
    expect(result).toEqual({ [`${PLAIN} false`]: refusal, [`${PLAIN} true`]: refusal, [`${TIMELINE} false`]: refusal, [`${TIMELINE} true`]: refusal });
  }, 900_000);

  test(`a non-owner's put_pages entry over a segmented page answers the same way for every page, with no stored size (${kind})`, async () => {
    const result: Record<string, unknown> = {};
    for (const slug of [PLAIN, TIMELINE]) {
      for (const shrink of [false, true]) {
        const before = await revisionOf(slug);
        const answer = await call(writer, 'put_pages', { request_id: randomUUID(), wait_ms: 30_000, pages: [{ slug, content: '# Small\n\npublic alpha replaced', expected_revision: before, ...(shrink ? { allow_shrink: true } : {}) }] }) as { pages: Array<{ state: string; error?: { code?: string; message?: string } }> };
        const [entry] = answer.pages;
        result[`${slug} ${shrink}`] = { state: entry.state, code: entry.error?.code ?? null, digits: /\d{4,}/.test(entry.error?.message ?? ''), unchanged: (await revisionOf(slug)) === before };
      }
    }
    const refusal = { state: 'refused', code: 'segmented_page_owner_only', digits: false, unchanged: true };
    expect(result).toEqual({ [`${PLAIN} false`]: refusal, [`${PLAIN} true`]: refusal, [`${TIMELINE} false`]: refusal, [`${TIMELINE} true`]: refusal });
  }, 900_000);
}

describe.skipIf(!rustArmRequested())('segmented replace refusal (rust)', () => {
  test('the Rust engine refuses a remote streamed replace before any work, the same way for every page', async () => {
    const { engine, dir } = await openRustBrain();
    try {
      const outcome = async (slug: string) => {
        const out = await dispatchToolCall(engine, 'begin_page_upload', { slug, mode: 'replace', total_bytes: 8, sha256: hex('rust arm'), request_id: randomUUID(), expected_revision: randomUUID() },
          { remote: true, transport: 'http', sourceId: 'default', takesHoldersAllowList: ['world'],
            auth: { token: 'unused', principal: { kind: 'legacy_token', id: 'rust-arm' }, member: { id: UNLISTED, groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] } } as never);
        return { isError: out.isError === true, text: out.content.map(c => c.text).join('\n') };
      };
      const plain = await outcome('notes/segmented-refusal-plain');
      expect(plain.isError).toBe(true);
      expect(plain.text).toContain('engine_capability_missing');
      expect(await outcome('notes/segmented-refusal-timeline')).toEqual(plain);
    } finally { await engine.disconnect(); removeBrainDir(dir); }
  }, 120_000);
});
