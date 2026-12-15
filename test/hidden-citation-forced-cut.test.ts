/**
 * A segment cut forced inside one long paragraph leaves the segment's citation record unjudgeable, so a mid-line code
 * span that opens before the cut and closes after it cannot hide a private citation from a remote reader.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a segmented page's partial reads and its tail digest are withheld from a caller who cannot read a page
 *    it cites (get-page-body.ts segmentedWindows). The stored per-segment record (`cite`) answers that check only when
 *    every segment could judge its own lines; a segment whose cut falls inside a paragraph cannot, so it records null
 *    and the check falls back to the page-wide stream scan.
 *  - Regression: Segmenter.close marked the record unjudgeable only when the open paragraph already named a source. A
 *    mid-line ``` before the cut and its closing ``` after it read, per segment, as an unclosed code span over the
 *    citation, so both segments recorded `[]`; get_page then showed the citation in a window and returned tail_sha256.
 *  - Why existing coverage misses it: the segmented fence fuzz (hidden-citation-segmented-fence.test.ts) generates
 *    line-start fences only and never a code span that crosses a forced cut.
 *  - Seam: none. Real segmenter, real import, real dispatch as a remote HTTP caller bound to a member who reads no
 *    private page. The segmenter is shared TypeScript and the Rust engine refuses every remote caller before any work
 *    (mcp/engine-access-refusal.ts), so no Rust path exists for this read.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { segmentString } from '../src/core/page-body/segmenter.ts';
import { initialEntryState } from '../src/core/page-body/entry-state.ts';
import { scanCitations, unitSources } from '../src/core/timeline-source-blocks.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { openSegmentedBody } from '../src/core/page-body/read-range.ts';
import { tailDigest } from '../src/core/page-window/segmented.ts';
import { importSegmented, pageContent } from './helpers/segmented-privacy-fixture.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const OWNER = 'owner-example', UNLISTED = 'unlisted-example';
const PRIVATE_PAGE = 'notes/forced-cut-private';
const HOST = 'notes/forced-cut-host';
const FENCE_HOST = 'notes/forced-cut-fence-host';
const SECRET = 'canaryforcedcutsecret';
const segmentAll = (text: string) => segmentString(text, initialEntryState({ region: 'truth' }), { byteStart: 0, lineStart: 0, fenceTrust: 'trusted', end: 'eof' });

/** One paragraph of 12,000 100-byte lines: the segmenter must force a cut inside it. */
function forcedCutBody(): { body: string; cut: number } {
  const filler = 'plain words '.repeat(8).padEnd(99, 'x');
  const lines = Array.from({ length: 12_000 }, () => filler);
  const cut = segmentAll(lines.join('\n'))[1]!.lineStart;
  lines[cut - 1] = 'note ```code across forced cut '.padEnd(99, 'y');
  lines[cut] = `end\`\`\` ${SECRET} [Source: ${PRIVATE_PAGE}, 2026-01-01]`.padEnd(99, 'z');
  return { body: lines.join('\n'), cut };
}

describe('a forced cut inside a paragraph (segmenter record)', () => {
  test('the page-wide scan names the private page, and the per-segment records never claim the page is clean', () => {
    const { body, cut } = forcedCutBody();
    const segs = segmentAll(body);
    expect(segs.length).toBeGreaterThan(1);
    expect(segs[1]!.lineStart).toBe(cut);
    expect(unitSources(scanCitations(body).units)).toContain(PRIVATE_PAGE);
    const unjudged = segs.some(s => s.cite === null);
    const named = segs.some(s => s.cite?.includes(PRIVATE_PAGE));
    expect({ unjudged, named }).not.toEqual({ unjudged: false, named: false });
    expect(segs[0]!.cite).toBeNull();
  });
});

/**
 * A code block opened in the first segment that runs past a forced cut and closes inside a tail segment longer than the
 * 4096-byte digest window, then a private citation: the tail guard must start inside the block, not outside it.
 */
function fenceAcrossCutBody(): string {
  const code = 'code line '.repeat(9).padEnd(99, 'c');
  const probe = ['```', ...Array.from({ length: 12_000 }, () => code)];
  const cut = segmentAll(probe.join('\n'))[1]!.lineStart;
  const lines = ['```', ...Array.from({ length: cut + 74 }, () => code), '```', `Tail prose ${SECRET} [Source: ${PRIVATE_PAGE}, 2026-06-01]`, '', 'after'];
  return lines.join('\n');
}

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };

for (const kind of testBackends()) {
  describe(`get_page withholds a citation behind a forced cut from a remote reader (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let unlisted: Auth;
    let cut = -1;
    const call = async (name: string, params: Record<string, unknown>) => {
      const out = await dispatchToolCall(engine, name, params, { remote: true, transport: 'http', auth: unlisted, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
      return { error: out.isError === true, text: out.content.map(part => part.text).join('\n') };
    };

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
      for (const member of [OWNER, UNLISTED]) await addMember(engine, member);
      await setOwner(engine, OWNER);
      __resetPrivateVisibilityCacheForTests();
      const t = await mintLegacyToken(engine, { name: 'forced-cut-unlisted', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: t.id }, { member: UNLISTED });
      unlisted = { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: UNLISTED, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
      await engine.putPage(PRIVATE_PAGE, { type: 'note', title: 'Private', compiled_truth: 'private', timeline: '', frontmatter: { readable_by: [OWNER] } }, { sourceId: 'default' });
      const built = forcedCutBody();
      cut = built.cut;
      await importSegmented(engine, HOST, pageContent(built.body));
      await importSegmented(engine, FENCE_HOST, pageContent(fenceAcrossCutBody()));
    }, 180_000);

    afterAll(async () => { await close?.(); });

    test('precondition: the stored page has more than one segment', async () => {
      const [row] = await engine.executeRaw<{ n: number }>(
        `SELECT count(*)::int AS n FROM page_body_manifest m JOIN pages p ON p.id = m.page_id WHERE p.source_id = 'default' AND p.slug = $1 AND m.staging_id IS NULL`, [HOST]);
      expect(Number(row?.n)).toBeGreaterThan(1);
    }, 60_000);

    test('a window over the cut shows no private citation', async () => {
      // The frontmatter adds no read-view lines before the body, so body line `cut` sits near window line `cut`.
      const out = await call('get_page', { slug: HOST, body: 'window', lines: { from: Math.max(0, cut - 3), count: 8 } });
      expect(out.text).not.toContain(SECRET);
      expect(out.text).not.toContain(PRIVATE_PAGE);
      expect(out.error ? out.text : 'served').toContain('segmented_page_owner_only');
    }, 60_000);

    test("body 'none' returns no tail_sha256", async () => {
      const out = await call('get_page', { slug: HOST, body: 'none' });
      // A page stored in segments answers a non-owner no size, digest or tail at all: the read is refused.
      expect(out.error).toBe(true);
      expect(out.text).toContain('segmented_page_owner_only');
      expect(out.text).not.toContain('tail_sha256');
    }, 60_000);

    test('the tail digest is withheld when a code block from an earlier segment closes before a hidden citation', async () => {
      const [page] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE source_id = 'default' AND slug = $1`, [FENCE_HOST]);
      const rows = await engine.readManifest(Number(page!.id), { region: 'truth' });
      expect(rows.length).toBeGreaterThan(1);
      expect(rows.at(-1)!.byteLen).toBeGreaterThan(4096);
      const body = await openSegmentedBody(engine, { pageId: Number(page!.id) });
      const as = (member: string) => withCallerAccess({ identity: [`member:${member}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true }, () => tailDigest(engine, body, true));
      expect(Object.keys(await tailDigest(engine, body, false))).toContain('tail_sha256');
      expect(Object.keys(await as(OWNER))).toContain('tail_sha256');
      expect(await as(UNLISTED)).toEqual({});
    }, 60_000);
  });
}
