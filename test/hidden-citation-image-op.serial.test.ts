/**
 * The standalone `search_by_image` op must run the same hidden-citation filter
 * the `query` op's image branch runs (search.ts C3-6): an image page's OCR
 * chunk_text can quote a cited page the caller cannot read, and the op reaches
 * searchByImage directly without the evidence stage's filter. Every caller who
 * can read both pages keeps the exact current bytes.
 *
 * Seams: none beyond the serial citation suite's own fixtures — real op
 * handlers over PGLite always, Postgres when DATABASE_URL is set.
 */
import { beforeAll, afterAll, expect, mock, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';

const OWNER = 'owner-example';
const UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/image-op-private';
const IMAGE_PARENT = 'photos/image-op-citation';
const SECRET = 'canary-image-op-secret';
const DETAIL = 'canary-image-op-detail';
const CONTROL = 'canary-image-op-control';
const CITATION = `- **2025-06-18** | ${HIDDEN} — ${SECRET}\n  ${DETAIL}`;
const PARENT_BODY = `# Public heading\n\n${CITATION}\n\npublic lead line. ${CONTROL}`;
// A real one-pixel PNG: the op's loader magic-byte-sniffs image_data.
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

type Auth = {
  token: string;
  principal: { kind: 'legacy_token'; id: string };
  member: { id: string; groups: string[] };
  scopes: string[];
  sourceId: string;
  allowedSources: string[];
};

async function remote(engine: BrainEngine, auth: Auth, name: string, params: Record<string, unknown>) {
  const out = await dispatchToolCall(engine, name, params, {
    remote: true,
    transport: 'http',
    auth,
    sourceId: 'default',
    takesHoldersAllowList: ['world'],
  } as never);
  return { isError: out.isError === true, text: out.content.map(part => part.text).join('\n') };
}

async function local(engine: BrainEngine, name: string, params: Record<string, unknown>) {
  const out = await dispatchToolCall(engine, name, params, { remote: false, sourceId: 'default' } as never);
  return { isError: out.isError === true, text: out.content.map(part => part.text).join('\n') };
}

const json = (text: string): unknown => {
  const lines = text.trimEnd().split('\n');
  const at = lines.findIndex(line => line.trimStart().startsWith('[gbrain'));
  return JSON.parse((at === -1 ? lines : lines.slice(0, at)).join('\n'));
};

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let owner: Auth;
  let unlisted: Auth;

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    await addMember(engine, OWNER);
    await addMember(engine, UNLISTED);
    await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();

    const tokenFor = async (name: string, member: string): Promise<Auth> => {
      const minted = await mintLegacyToken(engine, { name, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
      return {
        token: minted.token,
        principal: { kind: 'legacy_token', id: minted.id },
        member: { id: member, groups: [] },
        scopes: ['read'], sourceId: 'default', allowedSources: ['default'],
      };
    };
    owner = await tokenFor('image-op-owner', OWNER);
    unlisted = await tokenFor('image-op-unlisted', UNLISTED);

    await engine.putPage(HIDDEN, {
      type: 'note', title: 'Private citation source', compiled_truth: 'The source is private.', timeline: '',
      frontmatter: { readable_by: [OWNER, 'reader-example'] },
    }, { sourceId: 'default' });
    // The image-similarity branch reads the page's chunks directly, citation text included.
    const vec = new Float32Array(1024).map((_, i) => (i + 500) / 1024);
    await engine.putPage(IMAGE_PARENT, {
      type: 'image', page_kind: 'image', title: 'Citation image', compiled_truth: PARENT_BODY, timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await installFixtureChunks(engine, IMAGE_PARENT, [
      { chunk_index: 0, chunk_text: PARENT_BODY, chunk_source: 'image_asset', embedding_image: vec, modality: 'image', token_count: 40 },
    ]);

    const actualGateway = await import('../src/core/ai/gateway.ts');
    mock.module('../src/core/ai/gateway.ts', () => ({
      ...actualGateway,
      embedMultimodal: async () => [new Float32Array(1024).map((_, i) => (i + 499) / 1024)],
      embedQueryMultimodalImage: async () => [new Float32Array(1024).map((_, i) => (i + 499) / 1024)],
    }));
  }, 180_000);
  afterAll(async () => { await close(); });

  test(`search_by_image keeps hidden citation text from a remote caller (${kind})`, async () => {
    const params = { image_data: PNG_1PX, image_mime: 'image/png' };
    const allowed = await local(engine, 'search_by_image', params);
    expect(allowed.isError).toBe(false);
    const allowedRow = (json(allowed.text) as Array<{ slug: string; chunk_text?: string }>).find(r => r.slug === IMAGE_PARENT);
    expect(allowedRow?.chunk_text).toContain(SECRET);

    // A caller who can read both pages keeps the exact current bytes.
    const ownerRemote = await remote(engine, owner, 'search_by_image', params);
    expect(ownerRemote.isError).toBe(false);
    const ownerRow = (json(ownerRemote.text) as Array<{ slug: string; chunk_text?: string }>).find(r => r.slug === IMAGE_PARENT)!;
    expect(ownerRow.chunk_text).toEqual(allowedRow!.chunk_text);

    const denied = await remote(engine, unlisted, 'search_by_image', params);
    expect(denied.isError).toBe(false);
    expect(denied.text).not.toContain(SECRET);
    expect(denied.text).not.toContain(DETAIL);
  }, 180_000);
}
