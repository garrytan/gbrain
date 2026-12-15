/**
 * A fence line that ends in a carriage return (a CRLF page), or in U+2028 / U+2029, is still a fence line to the
 * citation scan, as it is to the code-block stripper the inline-citation reader runs on each paragraph. When the two
 * disagreed, the scan joined a fence line to a prose paragraph, the stripper then read that paragraph as code, and the
 * private citation in it reached a reader who may not read the cited page.
 *
 * The scan runs in shared TypeScript for every engine. The Rust engine answers only the trusted local caller
 * (mcp/engine-access-refusal.ts), so the remote get_page read below runs on PGLite and Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { scanCitations } from '../src/core/timeline-source-blocks.ts';
import { segmentString } from '../src/core/page-body/segmenter.ts';
import { initialEntryState } from '../src/core/page-body/entry-state.ts';

const OWNER = 'owner-example', UNLISTED = 'unlisted-example';
const PRIVATE = 'notes/crlf-fence-private';
const SECRET = 'canary-crlf-fence-cited';
const BODIES = [
  `\`\`\` \n\n-->\n\`\`\` \nprose ${SECRET} [Source: ${PRIVATE}, 2024-01-01]\n`,
  `\`\`\`js\n\n \`\`\`\nprose ${SECRET} [Source: ${PRIVATE}, 2024-01-01]\n- **2024-01-01** | ${PRIVATE} — ${SECRET}\n`,
];
/** How many of BODIES the segmenter must judge on a CRLF page (each one today; an unjudgeable body falls back to the stream scan). */
const MIN_JUDGED_CRLF_BODIES = BODIES.length;
const ENDINGS: Array<[name: string, apply: (lf: string) => string]> = [
  ['LF', lf => lf],
  ['CRLF', lf => lf.replaceAll('\n', '\r\n')],
  ['U+2028 before LF', lf => lf.replaceAll('\n', '\u2028\n')],
  ['U+2029 before LF', lf => lf.replaceAll('\n', '\u2029\n')],
];
const sources = (text: string) => scanCitations(text).units.flatMap(unit => unit.sources).sort();
const segmentCites = (text: string) => segmentString(text, initialEntryState({ region: 'truth' }),
  { byteStart: 0, lineStart: 0, fenceTrust: 'trusted', end: 'eof' }).map(segment => segment.cite);

test('the citation scan finds the same private citations whatever the line ending', () => {
  for (const lf of BODIES) {
    const want = sources(lf);
    expect(want.length).toBeGreaterThan(0);
    for (const [name, apply] of ENDINGS) expect({ name, body: lf, found: sources(apply(lf)) }).toEqual({ name, body: lf, found: want });
  }
});

test('the segment citation record names what the scan names on a CRLF page', () => {
  let judged = 0;
  for (const lf of BODIES) {
    const crlf = lf.replaceAll('\n', '\r\n');
    const cites = segmentCites(crlf);
    if (cites.some(cite => cite === null)) continue; // unjudgeable: the read falls back to the stream scan
    judged++;
    expect([...new Set(cites.flatMap(cite => cite!))].sort()).toEqual([...new Set(sources(crlf))]);
  }
  // The loop must judge bodies, not skip every one: a run where each body is unjudgeable asserts nothing.
  expect(judged).toBeGreaterThanOrEqual(MIN_JUDGED_CRLF_BODIES);
});

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };

for (const kind of testBackends()) {
  describe(`a CRLF fence line hides no private citation from get_page (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let unlisted: Auth;
    const hostOf = (body: number, ending: number) => `notes/crlf-fence-host-${body}-${ending}`;

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
      for (const member of [OWNER, UNLISTED]) await addMember(engine, member);
      await setOwner(engine, OWNER);
      __resetPrivateVisibilityCacheForTests();
      const t = await mintLegacyToken(engine, { name: 'crlf-fence-unlisted', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: t.id }, { member: UNLISTED });
      unlisted = { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: UNLISTED, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
      await engine.putPage(PRIVATE, { type: 'note', title: 'Private', compiled_truth: 'Private.', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId: 'default' });
      for (const [b, lf] of BODIES.entries()) for (const [e, [, apply]] of ENDINGS.entries()) {
        await engine.putPage(hostOf(b, e), { type: 'note', title: 'Host', compiled_truth: apply(lf), timeline: '', frontmatter: {} }, { sourceId: 'default' });
      }
    }, 180_000);

    afterAll(async () => { await close?.(); });

    test('a reader without access to the cited page gets no private citation, on any line ending', async () => {
      const leaks: string[] = [];
      for (const b of BODIES.keys()) for (const [e, [name]] of ENDINGS.entries()) {
        const out = await dispatchToolCall(engine, 'get_page', { slug: hostOf(b, e), include_content: true },
          { remote: true, transport: 'http', auth: unlisted, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
        const text = out.content.map(part => part.text).join('\n');
        expect(out.isError === true).toBe(false);
        if (text.includes(SECRET) || text.includes(PRIVATE)) leaks.push(`body ${b} ${name}`);
      }
      expect(leaks).toEqual([]);
    }, 120_000);

    test('the owner still reads every host page with its citation', async () => {
      for (const b of BODIES.keys()) for (const e of ENDINGS.keys()) {
        const out = await dispatchToolCall(engine, 'get_page', { slug: hostOf(b, e), include_content: true }, { remote: false, sourceId: 'default' } as never);
        expect(out.content.map(part => part.text).join('\n')).toContain(SECRET);
      }
    }, 120_000);
  });
}
