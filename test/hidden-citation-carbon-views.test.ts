/**
 * Carbon 5(a) and 5(b): entity_timeline and find_conflicts read pages and timeline rows with raw SQL (no Rust-engine
 * arm), and still gave a remote member a hidden citation. A timeline row whose `source` names a page the reader cannot
 * read, and a dated bullet `- **DATE** | <slug> — text` of a page body citing such a page, must not reach that reader:
 * not their words, not a conflict they alone create. Each case checks the hidden text has no effect on the remote
 * member and a control: the public text still reaches the member and the trusted local caller still reads the hidden one.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { FIXTURE_OWNER } from './engine-parity/bound-key.ts';

const ALICE = 'alice-example';
const ENTITY = 'companies/rowan-example';
const HIDDEN = 'meetings/rowan-views-private';
const SECRET = 'zqrowanviewsecret';
const PUBLIC = 'zqrowanviewpublic';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

let engine: PGLiteEngine;
let alice: Caller;

async function member(e: PGLiteEngine): Promise<Caller> {
  await addMember(e, ALICE);
  const minted = await mintLegacyToken(e, { name: 'rowan-views-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(e, { kind: 'token', id: minted.id }, { member: ALICE });
  return { token: '', clientId: 'rowan-views-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

async function call(tool: string, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  const out = await dispatchToolCall(engine, tool, params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' });
  return out.content.map(c => c.text).join('\n');
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Rowan private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  alice = await member(engine);
}, 120_000);

afterAll(async () => { await engine?.disconnect(); }, 60_000);

describe('entity_timeline', () => {
  test('gives a remote member no timeline row that cites a page it cannot read', async () => {
    await engine.putPage(ENTITY, { type: 'company', title: 'Rowan Example', compiled_truth: 'Rowan Example builds widgets.', timeline: '', frontmatter: {} } as never);
    await engine.addTimelineEntry(ENTITY, { date: '2025-06-10', source: 'manual', summary: `${PUBLIC} opened a studio` });
    await engine.addTimelineEntry(ENTITY, { date: '2025-06-18', source: HIDDEN, summary: `${SECRET} signed the lease` });
    const remote = await call('entity_timeline', { slug: ENTITY }, alice);
    const local = await call('entity_timeline', { slug: ENTITY });
    expect({ remoteSecret: remote.includes(SECRET), remoteDate: remote.includes('2025-06-18'), remotePublic: remote.includes(PUBLIC),
      localSecret: local.includes(SECRET), localPublic: local.includes(PUBLIC) })
      .toEqual({ remoteSecret: false, remoteDate: false, remotePublic: true, localSecret: true, localPublic: true });
  });

  test('keeps a visible row for a remote member whose limit a hidden row would have used up', async () => {
    const remote = JSON.parse(await call('entity_timeline', { slug: ENTITY, limit: 1 }, alice)) as { events: Array<{ text: string }>; truncated: boolean };
    expect(remote.events.map(e => e.text)).toEqual([`${PUBLIC} opened a studio`]);
    expect(remote.truncated).toBe(false);
  });

  test('does not match a timeline row to a paragraph through a hidden bullet', async () => {
    await engine.putPage('notes/rowan-views-recap', { type: 'note', title: 'Rowan recap', timeline: '', frontmatter: {},
      compiled_truth: `Rowan Example recap.\n${'- **2025-06-18** | ' + HIDDEN + ' — ' + SECRET + ' board note'}\n  Rowan Example hired a chief of staff.` } as never);
    await engine.addTimelineEntry('notes/rowan-views-recap', { date: '2025-06-18', source: 'manual', summary: 'Rowan Example hired a chief of staff.' });
    const remote = JSON.parse(await call('entity_timeline', { slug: ENTITY }, alice)) as { events: Array<{ text: string; citation: { quote: string; anchor: string | null } }> };
    const local = JSON.parse(await call('entity_timeline', { slug: ENTITY })) as typeof remote;
    const anchorOf = (view: typeof remote) => view.events.find(e => e.text.includes('chief of staff'))?.citation.anchor ?? null;
    // The paragraph the row sits in is the recap with its hidden bullet taken out for the remote reader: no paragraph holds the row.
    expect(anchorOf(local)).toStartWith('notes/rowan-views-recap#p-');
    expect(anchorOf(remote)).toBeNull();
    expect(JSON.stringify(remote).includes(SECRET)).toBe(false);
  });
});

describe('find_conflicts', () => {
  test('gives a remote member no claim quoted from a hidden bullet, and no conflict only hidden bullets make', async () => {
    await engine.putPage(ENTITY, { type: 'company', title: 'Rowan Example', timeline: '', frontmatter: {},
      compiled_truth: `Rowan Example employs 120 people.\n\n- **2025-06-18** | ${HIDDEN} — Rowan Example employs 450 people (${SECRET}).\n\n- **2025-06-19** | ${HIDDEN} — Rowan Example employs 500 people (${SECRET}).` } as never);
    const remote = await call('find_conflicts', { slug: ENTITY }, alice);
    const local = await call('find_conflicts', { slug: ENTITY });
    const conflicts = (out: string) => (JSON.parse(out) as { conflicts: unknown[] }).conflicts.length;
    expect({ remoteSecret: remote.includes(SECRET), remote450: remote.includes('450'), remoteConflicts: conflicts(remote),
      localSecret: local.includes(SECRET), localConflicts: conflicts(local) })
      .toEqual({ remoteSecret: false, remote450: false, remoteConflicts: 0, localSecret: true, localConflicts: 1 });
  });

  test('still reports a conflict between two visible paragraphs to a remote member', async () => {
    await engine.putPage(ENTITY, { type: 'company', title: 'Rowan Example', timeline: '', frontmatter: {},
      compiled_truth: `Rowan Example employs 120 people.\n\n- **2025-06-18** | ${HIDDEN} — Rowan Example employs 450 people (${SECRET}).\n\nRowan Example employs 200 people.` } as never);
    const remote = await call('find_conflicts', { slug: ENTITY }, alice);
    const values = (JSON.parse(remote) as { conflicts: Array<{ values: Array<{ value: string }> }> }).conflicts.flatMap(c => c.values.map(v => v.value));
    expect(remote.includes(SECRET)).toBe(false);
    expect(values.sort()).toEqual(['120', '200']);
  });
});
