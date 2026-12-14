/**
 * edit_page `section` on an inline page must answer a caller exactly as if a heading that sits inside a citation
 * block they cannot read did not exist: the edit_no_match Headings list names no such heading, naming one is
 * edit_no_match (never protected_fence_in_section or edit_ambiguous_match), and a visible heading that a hidden one
 * repeats is still unambiguous. A caller who can read the cited page keeps the section, and the heading list.
 *
 * 2. Fails when: the hidden heading is listed, edit_no_match differs from the page with no such block, a
 *    replace of the hidden heading says protected_fence_in_section, or a visible heading it repeats turns ambiguous.
 */
import { beforeAll, afterAll, expect, test } from 'bun:test';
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
const READER = 'reader-example';
const UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/hh-private-source';
const SECRET_HEADING = 'canary-hh-secret-heading';

// The hidden bullet's indented detail holds a heading line (up to three spaces of indent is still a heading).
const block = (heading: string) => `- **2026-02-06** | ${HIDDEN} — private summary\n   ## ${heading}\n  private detail`;
const body = (inner: string) => `# Heading parent\n\nintro\n\n## Public Part\n\npublic text\n\n${inner}\n\n## Closing Part\n\nclosing text\n`;
const WITH_HIDDEN = body(block(SECRET_HEADING));
const WITHOUT_HIDDEN = body('');
const REPEATS_VISIBLE = body(block('Closing Part'));
const SLUGS = { hidden: 'people/hh-hidden', plain: 'people/hh-plain', repeat: 'people/hh-repeat', reader: 'people/hh-reader', owner: 'people/hh-owner', create: 'people/hh-create', createPlain: 'people/hh-create-plain' };

type Auth = {
  token: string;
  principal: { kind: 'legacy_token'; id: string };
  member: { id: string; groups: string[] };
  scopes: string[];
  sourceId: string;
  allowedSources: string[];
};

type Call = { isError: boolean; text: string; body: Record<string, unknown> };

async function call(engine: BrainEngine, auth: Auth | null, name: string, params: Record<string, unknown>): Promise<Call> {
  const out = await dispatchToolCall(engine, name, params, (auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as never);
  const text = out.content.map(part => part.text).join('\n');
  let body: Record<string, unknown>;
  try {
    const lines = text.trimEnd().split('\n');
    const at = lines.findIndex(l => l.trimStart().startsWith('[gbrain'));
    body = JSON.parse((at === -1 ? lines : lines.slice(0, at)).join('\n')) as Record<string, unknown>;
  } catch {
    body = { text };
  }
  return { isError: out.isError === true, text, body };
}

const remote = (engine: BrainEngine, auth: Auth, name: string, params: Record<string, unknown>) => call(engine, auth, name, params);


const normalised = (text: string, slug: string) => text.split(slug).join('<slug>').replace(/"revision":"[^"]*"/g, '"revision":"<r>"');

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let unlisted: Auth;
  let reader: Auth;
  let owner: Auth;

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, READER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    const mint = async (name: string, member: string): Promise<Auth> => {
      const t = await mintLegacyToken(engine, { name, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: t.id }, { member });
      return { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: member, groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
    };
    unlisted = await mint('hh-unlisted', UNLISTED);
    reader = await mint('hh-reader', READER);
    owner = await mint('hh-owner', OWNER);
    await engine.putPage(HIDDEN, { type: 'note', title: 'Private source', compiled_truth: 'The source is private.', timeline: '', frontmatter: { readable_by: [OWNER, READER] } }, { sourceId: 'default' });
    const put = (slug: string, text: string) => engine.putPage(slug, { type: 'person', title: slug, compiled_truth: text, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await put(SLUGS.hidden, WITH_HIDDEN); await put(SLUGS.plain, WITHOUT_HIDDEN); await put(SLUGS.repeat, REPEATS_VISIBLE);
    await put(SLUGS.reader, WITH_HIDDEN); await put(SLUGS.owner, WITH_HIDDEN); await put(SLUGS.create, WITH_HIDDEN); await put(SLUGS.createPlain, WITHOUT_HIDDEN);
  }, 240_000);
  afterAll(async () => { await close(); });

  const revisionOf = async (auth: Auth, slug: string) => ((await remote(engine, auth, 'get_page', { slug, body: 'none' })).body as { revision: string }).revision;
  const section = async (auth: Auth, slug: string, section: Record<string, unknown>) =>
    remote(engine, auth, 'edit_page', { slug, expected_revision: await revisionOf(auth, slug), request_id: `hh-${Math.random().toString(36).slice(2)}`, section });
  const stored = async (slug: string) => ((await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.compiled_truth ?? '');

  test(`naming a heading hidden inside a citation block answers like a heading the page does not have (${kind})`, async () => {
    for (const request of [
      { heading: SECRET_HEADING, mode: 'replace', content: 'x' },
      { heading: SECRET_HEADING, mode: 'append', content: 'x' },
      { heading: SECRET_HEADING, mode: 'replace', content: 'x', occurrence: 2 },
    ]) {
      const hidden = await section(unlisted, SLUGS.hidden, request);
      const plain = await section(unlisted, SLUGS.plain, request);
      expect(hidden.isError).toBe(true);
      expect(hidden.body.error).toBe('edit_no_match');
      expect(normalised(hidden.text, SLUGS.hidden)).toBe(normalised(plain.text, SLUGS.plain));
      expect(hidden.text).not.toContain('protected_fence_in_section');
    }
    expect(await stored(SLUGS.hidden)).toBe(WITH_HIDDEN);
  }, 180_000);

  test(`the edit_no_match heading list holds no heading from a hidden citation block (${kind})`, async () => {
    const hidden = await section(unlisted, SLUGS.hidden, { heading: 'Nonexistent Part', mode: 'replace', content: 'x' });
    const plain = await section(unlisted, SLUGS.plain, { heading: 'Nonexistent Part', mode: 'replace', content: 'x' });
    expect(hidden.body.error).toBe('edit_no_match');
    expect(hidden.text).not.toContain(SECRET_HEADING);
    expect(normalised(hidden.text, SLUGS.hidden)).toBe(normalised(plain.text, SLUGS.plain));
  }, 180_000);

  test(`a visible heading that a hidden block repeats is not ambiguous (${kind})`, async () => {
    const repeat = await section(unlisted, SLUGS.repeat, { heading: 'Closing Part', mode: 'replace', content: 'rewritten closing' });
    expect({ isError: repeat.isError, error: repeat.body.error }).toEqual({ isError: false, error: undefined });
    const text = await stored(SLUGS.repeat);
    expect(text).toContain('rewritten closing');
    expect(text).toContain(block('Closing Part'));
  }, 180_000);

  test(`create_if_missing for a hidden heading adds a section and leaves the hidden block as stored (${kind})`, async () => {
    const made = await section(unlisted, SLUGS.create, { heading: SECRET_HEADING, mode: 'replace', content: 'new body', create_if_missing: true });
    const plain = await section(unlisted, SLUGS.createPlain, { heading: SECRET_HEADING, mode: 'replace', content: 'new body', create_if_missing: true });
    expect({ isError: made.isError, error: made.body.error }).toEqual({ isError: plain.isError, error: plain.body.error });
    expect(made.isError).toBe(false);
    expect(await stored(SLUGS.create)).toContain(block(SECRET_HEADING));
  }, 180_000);

  test(`a caller who can read the cited page still finds the heading inside it, and so does the owner (${kind})`, async () => {
    for (const [auth, slug] of [[reader, SLUGS.reader], [owner, SLUGS.owner]] as const) {
      const found = await section(auth, slug, { heading: SECRET_HEADING, mode: 'append', content: 'reader note' });
      expect({ isError: found.isError, error: found.body.error }).toEqual({ isError: false, error: undefined });
      expect(await stored(slug)).toContain('reader note');
    }
  }, 180_000);
}
