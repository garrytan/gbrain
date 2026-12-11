/**
 * A timeline entry whose free-text source names a page the caller cannot read
 * never reaches that caller, and never consumes a read's limit.
 */
import { beforeAll, afterAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { remoteCallerAccess } from '../src/core/access/caller.ts';
import { timelineOperations } from '../src/core/ops/timeline.ts';
import { chronicleOperations } from '../src/core/ops/chronicle.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';

const OWNER = 'owner-example', READER = 'reader-example', UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/timeline-private', ENTITY = 'people/timeline-parent';
const SECRET = 'canary-timeline-hidden-summary';
type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };

async function remote(engine: BrainEngine, auth: Auth, name: string, params: Record<string, unknown>) {
  const out = await dispatchToolCall(engine, name, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
  return { error: out.isError === true, text: out.content.map(part => part.text).join('\n') };
}

async function local(engine: BrainEngine, name: string, params: Record<string, unknown>) {
  const out = await dispatchToolCall(engine, name, params, { remote: false, sourceId: 'default' } as never);
  return { error: out.isError === true, text: out.content.map(part => part.text).join('\n') };
}

/** The CLI `--as` shape: a trusted local call that reads with another member's policy. */
async function asMember(engine: BrainEngine, auth: Auth, name: string, params: Record<string, unknown>) {
  const op = [...timelineOperations, ...chronicleOperations].find(o => o.name === name)!;
  const access = { ...await remoteCallerAccess(engine, auth as never, undefined, 'http'), applyRemoteReadPolicy: true };
  return await withCallerAccess(access, async () => op.handler({
    engine, remote: false, applyRemoteReadPolicy: true, sourceId: 'default',
    config: { engine: 'pglite' }, logger: { info() {}, warn() {}, error() {} },
  } as never, params));
}

for (const kind of testBackends()) {
  let engine: BrainEngine; let close: () => Promise<void>; let unlisted: Auth; let reader: Auth;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, READER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER); __resetPrivateVisibilityCacheForTests();
    const mint = async (name: string, member: string): Promise<Auth> => {
      const t = await mintLegacyToken(engine, { name, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: t.id }, { member });
      return { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: member, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
    };
    unlisted = await mint('timeline-unlisted', UNLISTED);
    reader = await mint('timeline-reader', READER);
    await engine.putPage(HIDDEN, { type: 'note', title: 'Timeline private source', compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: [OWNER, READER] } }, { sourceId: 'default' });
    await engine.putPage(ENTITY, { type: 'person', title: 'Timeline parent', compiled_truth: 'Entity body.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
    // Visible entries and hidden-source entries interleaved, hidden ones newest; then a flood of
    // hidden entries newer than everything, to prove a hidden mention never consumes the limit.
    for (const [date, summary, source] of [
      ['2026-12-01', 'visible-one', ''],
      ['2026-12-02', SECRET, HIDDEN],
      ['2026-12-03', 'visible-two', ''],
      ['2026-12-04', SECRET, HIDDEN],
      ['2026-12-05', 'visible-three', ''],
      ['2026-12-06', SECRET, HIDDEN],
      ['2026-12-05', SECRET, HIDDEN],
    ] as const) await engine.addTimelineEntry(ENTITY, { date, summary, ...(source ? { source } : {}) }, { sourceId: 'default' });
    for (let i = 0; i < 105; i++)
      await engine.addTimelineEntry(ENTITY, { date: `2027-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String(i % 28 + 1).padStart(2, '0')}`, summary: `${SECRET}-${i}`, source: HIDDEN }, { sourceId: 'default' });
  }, 180_000);
  afterAll(async () => { await close(); });

  const slugs = (rows: unknown) => JSON.stringify(rows).includes(HIDDEN);
  const text = (rows: unknown) => JSON.stringify(rows).includes(SECRET);

  test(`hidden source entries stay out of get_timeline for a non-reader, MCP and CLI as (${kind})`, async () => {
    const mcp = await remote(engine, unlisted, 'get_timeline', { slug: ENTITY });
    expect(mcp.error).toBe(false);
    expect({ source: slugs(mcp.text), text: text(mcp.text) }).toEqual({ source: false, text: false });
    const cli = await asMember(engine, unlisted, 'get_timeline', { slug: ENTITY });
    const rows = JSON.parse(JSON.stringify(cli));
    expect({ source: slugs(rows), text: text(rows) }).toEqual({ source: false, text: false });
    expect((Array.isArray(rows) ? rows : []).length).toBe(3);
    // A reader who can open the cited page keeps every entry.
    const allowed = await remote(engine, reader, 'get_timeline', { slug: ENTITY });
    expect(allowed.error).toBe(false);
    expect(slugs(allowed.text)).toBe(true);
  }, 180_000);

  test(`limit 1 with the newest entry hidden returns the newest visible one (${kind})`, async () => {
    const out = await remote(engine, unlisted, 'get_timeline', { slug: ENTITY, limit: 1 });
    expect(out.error).toBe(false);
    expect({ visible: out.text.includes('visible-three'), hidden: text(out.text) }).toEqual({ visible: true, hidden: false });
  }, 180_000);

  test(`a limit over the visible count with hidden entries interleaved returns all visible and none hidden (${kind})`, async () => {
    const out = await remote(engine, unlisted, 'get_timeline', { slug: ENTITY, limit: 5 });
    expect(out.error).toBe(false);
    const rows = JSON.parse(out.text.split('\n')[0] || '[]');
    expect(Array.isArray(rows) ? rows.length : 0).toBe(3);
    expect({ source: slugs(rows), text: text(rows) }).toEqual({ source: false, text: false });
  }, 180_000);

  test(`the default limit with more than 100 newer hidden entries still returns the visible ones (${kind})`, async () => {
    const out = await remote(engine, unlisted, 'get_timeline', { slug: ENTITY });
    expect(out.error).toBe(false);
    const rows = JSON.parse(out.text.split('\n')[0] || '[]');
    expect({ count: Array.isArray(rows) ? rows.length : 0, hidden: text(rows) }).toEqual({ count: 3, hidden: false });
  }, 180_000);

  test(`an after/before window with a limit hides its hidden entries too (${kind})`, async () => {
    const out = await remote(engine, unlisted, 'get_timeline', { slug: ENTITY, after: '2026-12-02', before: '2026-12-04', limit: 2 });
    expect(out.error).toBe(false);
    expect({ visible: out.text.includes('visible-two'), hidden: text(out.text) }).toEqual({ visible: true, hidden: false });
  }, 180_000);

  test(`chronicle reads hide hidden source mentions before their limit (${kind})`, async () => {
    const day = await remote(engine, unlisted, 'chronicle_day', { date: '2026-12-05', limit: 1 });
    expect(day.error).toBe(false);
    expect({ visible: day.text.includes('visible-three'), hidden: text(day.text), source: slugs(day.text) })
      .toEqual({ visible: true, hidden: false, source: false });
    const since = await remote(engine, unlisted, 'chronicle_since', { date: '2026-12-01', limit: 1 });
    expect(since.error).toBe(false);
    expect({ visible: since.text.includes('visible-one'), hidden: text(since.text), source: slugs(since.text) })
      .toEqual({ visible: true, hidden: false, source: false });
  }, 180_000);

  // Owner rulings red-team#1/2#2 and #3: a citation hides under the SAME read check get_page applies to its cited page
  // (trust floor, quarantine, re-derive hold), and a citation to a page that does not exist hides like one to a private page.
  const GATE = { text: 'canary-gate-citation-text', floor: 'operator_curated' as const };
  const cite = (target: string) => `# Gate parent\n\n- **2025-06-18** | ${target} — ${GATE.text}`;
  const gateTargets = { trust: 'notes/gate-trust-target', quarantine: 'notes/gate-quarantine-target', rederive: 'notes/gate-rederive-target', control: 'notes/gate-control-target' };
  const gateParent = (name: string) => `people/gate-${name}-parent`;

  describe(`citation gates match get_page (${kind})`, () => {
    beforeAll(async () => {
      const promote = (slug: string) => engine.transaction(tx => withTrustPromotion(tx, 'operator_curated', () =>
        tx.executeRaw("UPDATE pages SET trust_tier = 'operator_curated' WHERE slug = $1 AND source_id = 'default'", [slug])));
      for (const target of Object.values(gateTargets)) await engine.putPage(target, { type: 'note', title: `Target ${target}`, compiled_truth: 'Target body.', timeline: '', frontmatter: target === gateTargets.quarantine ? { quarantine: { reason: 'junk', detail: 'fixture', assessed_at: '2026-12-01T00:00:00.000Z' } } : {} }, { sourceId: 'default' });
      await promote(gateTargets.control);
      const [held] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug = $1 AND source_id = 'default'", [gateTargets.rederive]);
      await engine.executeRaw("INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'input_purged')", [String(held!.id)]);
      for (const [name, target] of [['trust', gateTargets.trust], ['quarantine', gateTargets.quarantine], ['rederive', gateTargets.rederive], ['control', gateTargets.control],
        ['dangling', 'notes/gate-never-written'], ['private', HIDDEN]] as const) {
        await engine.putPage(gateParent(name), { type: 'person', title: 'Gate parent', compiled_truth: cite(target), timeline: '', frontmatter: {} }, { sourceId: 'default' });
        await promote(gateParent(name));
      }
      await engine.addTimelineEntry(ENTITY, { date: '2026-12-07', summary: 'gate-dangling-entry', source: 'notes/gate-never-written' }, { sourceId: 'default' });
    }, 180_000);

    const floored = (): Auth => ({ ...reader, minTrust: GATE.floor } as Auth);
    const read = async (auth: Auth, name: string, params: Record<string, unknown> = {}) => (await remote(engine, auth, 'get_page', { slug: gateParent(name), ...params })).text;

    test(`a readable parent still shows a citation whose page get_page also opens (${kind})`, async () => {
      expect(await read(floored(), 'control')).toContain(GATE.text);
      expect(await read(unlisted, 'trust')).toContain(GATE.text);
    }, 180_000);

    test(`a citation to a page below the caller's trust floor is hidden like get_page refuses it (${kind})`, async () => {
      expect((await remote(engine, floored(), 'get_page', { slug: gateTargets.trust })).error).toBe(true);
      expect(await read(floored(), 'trust')).not.toContain(GATE.text);
    }, 180_000);

    test(`a citation to a quarantined page is hidden like get_page withholds its body (${kind})`, async () => {
      expect((await remote(engine, unlisted, 'get_page', { slug: gateTargets.quarantine })).text).not.toContain('Target body.');
      expect(await read(unlisted, 'quarantine')).not.toContain(GATE.text);
    }, 180_000);

    test(`a citation to a page held for re-derivation is hidden like get_page refuses it (${kind})`, async () => {
      expect((await remote(engine, unlisted, 'get_page', { slug: gateTargets.rederive })).error).toBe(true);
      expect(await read(unlisted, 'rederive')).not.toContain(GATE.text);
    }, 180_000);

    test(`a citation to a missing page hides exactly like one to an existing private page (${kind})`, async () => {
      const dangling = await read(unlisted, 'dangling');
      const priv = await read(unlisted, 'private');
      expect({ dangling: dangling.includes(GATE.text), private: priv.includes(GATE.text) }).toEqual({ dangling: false, private: false });
      // Two pages differ in their own identity (slug, id, hashes, revision); everything else a reader sees must match.
      const shape = (out: string, name: string) => JSON.parse(out.replaceAll(gateParent(name), 'P'), (key, value) =>
        ['id', 'content_hash', 'knowledge_revision', 'revision', 'created_at', 'updated_at'].includes(key) ? undefined : value);
      expect(shape(dangling, 'dangling')).toEqual(shape(priv, 'private'));
      const [digestDangling, digestPrivate] = [await read(unlisted, 'dangling', { body: 'none' }), await read(unlisted, 'private', { body: 'none' })];
      expect({ dangling: digestDangling.includes('tail_sha256'), private: digestPrivate.includes('tail_sha256') }).toEqual({ dangling: false, private: false });
      expect((await local(engine, 'get_page', { slug: gateParent('dangling') })).text).toContain(GATE.text);
    }, 180_000);

    test(`a timeline entry sourced from a missing page is hidden like one from a private page (${kind})`, async () => {
      const entries = (await remote(engine, unlisted, 'get_timeline', { slug: ENTITY })).text;
      expect(entries).not.toContain('gate-dangling-entry');
      expect(JSON.stringify(await asMember(engine, unlisted, 'get_timeline', { slug: ENTITY }))).not.toContain('gate-dangling-entry');
    }, 180_000);
  });
}
