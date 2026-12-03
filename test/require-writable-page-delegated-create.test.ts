/**
 * A delegated (subagent) write aimed at a private page it cannot read, with and without a create.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: when the read of the target comes back empty (a Rust brain's member read hides a private page) and the
 *    page is private, a delegated write that allows a create is refused as a delegated write is refused on a page it can
 *    read: `permission_denied`, "outside your write visibility". It is not let through as a create.
 *  - Regression: the create check looked at the member-access part of the policy alone, so a page hidden only by
 *    privacy read as absent and the delegated refusal was skipped.
 *  - Why existing coverage misses it: no tool on the subagent allow-list calls this check with a create today, and
 *    PGLite's read finds the page, so every parity arm takes the other branch.
 *  - Seam: a real PGLite engine whose page read answers "no page" for the one slug, as the Rust member read does.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { AuthInfo, OperationContext } from '../src/core/operations.ts';
import { requireWritablePage } from '../src/core/ops/context.ts';

const PRIVATE = 'people/jo-example';
const OPEN = 'people/ann-example';
const AUTH: AuthInfo = { token: 't', clientId: 'cli-alpha', scopes: ['read', 'write'], principal: { kind: 'oauth_client', id: 'cli-alpha' } } as AuthInfo;

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.putPage(PRIVATE, { type: 'person' as never, title: 'Jo Example', compiled_truth: 'Private text.', timeline: '', frontmatter: { visibility: 'private' } });
  await engine.putPage(OPEN, { type: 'person' as never, title: 'Ann Example', compiled_truth: 'Open text.', timeline: '', frontmatter: {} });
});
afterAll(async () => { await engine.disconnect(); });

const ctx = (over: Partial<OperationContext> = {}): OperationContext => ({ engine, remote: true, viaSubagent: true, auth: AUTH, sourceId: 'default', ...over }) as OperationContext;

/** The read as a member sees it on a Rust brain: no page for the private slug. */
const memberRead = () => {
  const real = engine.getPage.bind(engine);
  return spyOn(engine, 'getPage').mockImplementation((async (slug: string, opts?: unknown) => (slug === PRIVATE ? null : real(slug, opts as never))) as never);
};

describe('requireWritablePage for a delegated write that may create', () => {
  test('refuses a private page its read cannot see as outside its write visibility', async () => {
    const read = memberRead();
    try {
      await expect(requireWritablePage(ctx(), PRIVATE, 'ontology_propose', 'page', true)).rejects.toMatchObject({
        code: 'permission_denied', message: expect.stringContaining('outside your write visibility'),
      });
    } finally { read.mockRestore(); }
  });

  test('lets a create through on a slug with no page', async () => {
    const read = memberRead();
    try {
      await expect(requireWritablePage(ctx(), 'people/nobody-example', 'ontology_propose', 'page', true)).resolves.toBeUndefined();
    } finally { read.mockRestore(); }
  });

  test('lets the write through on a page it can read', async () => {
    await expect(requireWritablePage(ctx(), OPEN, 'ontology_propose', 'page', true)).resolves.toBeUndefined();
  });
});

describe('requireWritablePage for a delegated write that may not create', () => {
  const refused = { code: 'permission_denied', message: expect.stringContaining('outside your write visibility') };

  test('refuses a private page the same way whether its read finds the page or not', async () => {
    await expect(requireWritablePage(ctx(), PRIVATE, 'add_timeline_entry', 'page')).rejects.toMatchObject(refused);
    const read = memberRead();
    try {
      await expect(requireWritablePage(ctx(), PRIVATE, 'add_timeline_entry', 'page')).rejects.toMatchObject(refused);
    } finally { read.mockRestore(); }
  });

  test('still answers a missing slug as missing', async () => {
    const read = memberRead();
    try {
      await expect(requireWritablePage(ctx(), 'people/nobody-example', 'add_timeline_entry', 'page')).rejects.toMatchObject({ code: 'page_not_found' });
    } finally { read.mockRestore(); }
  });
});
