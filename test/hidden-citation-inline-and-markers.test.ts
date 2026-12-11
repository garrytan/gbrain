/**
 * A remote reader without access must not see an inline `[Source: …]` paragraph
 * whose cited page is hidden, nor the materialized-row marker that hashes a
 * hidden bullet's date/source/summary. Callers who can read every cited page
 * get their original bytes back.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { withCallerAccess, __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { withoutHiddenSourceBullets } from '../src/core/timeline-source-blocks.ts';
import { materializedMarker } from '../src/core/timeline-marker.ts';

const OWNER = 'inline-owner', READER = 'inline-reader', UNLISTED = 'inline-unlisted';
const HIDDEN = 'notes/inline-private-source';
const PUBLIC = 'notes/inline-public-source';

const OWNER_ACCESS = { identity: [`member:${OWNER}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true };
const UNLISTED_ACCESS = { identity: [`member:${UNLISTED}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true };

for (const kind of testBackends()) {
  let engine: BrainEngine; let close: () => Promise<void>;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, READER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER); __resetPrivateVisibilityCacheForTests();
    await engine.putPage(HIDDEN, { type: 'note', title: 'Private inline source', compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: [OWNER, READER] } }, { sourceId: 'default' });
    await engine.putPage(PUBLIC, { type: 'note', title: 'Public inline source', compiled_truth: 'Public.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
  }, 180_000);
  afterAll(async () => { await close(); });

  const visibleTo = (body: string) => withCallerAccess(UNLISTED_ACCESS, () => withoutHiddenSourceBullets(engine, 'default', body));
  const visibleToOwner = (body: string) => withCallerAccess(OWNER_ACCESS, () => withoutHiddenSourceBullets(engine, 'default', body));

  test(`drops an inline-citation paragraph whose source is hidden (${kind})`, async () => {
    const body = `Public intro.\n\nSecret detail here. [Source: ${HIDDEN}, 2026-12-01]\n\n- **2026-12-02** | ${PUBLIC} — public\n`;
    const visible = await visibleTo(body);
    expect(visible).not.toContain('Secret detail');
    expect(visible).not.toContain(HIDDEN);
    expect(visible).not.toContain('2026-12-01');
    expect(visible).toContain('Public intro.');
    expect(visible).toContain(PUBLIC);
    expect(await visibleToOwner(body)).toBe(body);
  }, 180_000);

  test(`drops an inline-citation paragraph on a page with no pipe at all (${kind})`, async () => {
    const body = `Plain page.\n\nThis is secret detail. [Source: ${HIDDEN}, 2026-12-01]\n`;
    const visible = await visibleTo(body);
    expect(visible).not.toContain('secret detail');
    expect(visible).not.toContain(HIDDEN);
    expect(visible).not.toContain('2026-12-01');
    expect(visible).toContain('Plain page.');
    expect(await visibleToOwner(body)).toBe(body);
  }, 180_000);

  test(`drops a paragraph citing both a hidden and a readable source (${kind})`, async () => {
    const body = `Shared note. [Source: ${HIDDEN}, 2026-12-01; ${PUBLIC}, 2026-12-02]\n`;
    const visible = await visibleTo(body);
    expect(visible).not.toContain('Shared note');
    expect(visible).not.toContain(HIDDEN);
    expect(visible).not.toContain(PUBLIC);
    expect(await visibleToOwner(body)).toBe(body);
  }, 180_000);

  test(`keeps an inline citation whose source is readable, byte for byte (${kind})`, async () => {
    const body = `Team update. [Source: ${PUBLIC}, 2026-12-01]\n`;
    expect(await visibleTo(body)).toBe(body);
    expect(await visibleToOwner(body)).toBe(body);
  }, 180_000);

  test(`keeps a quoted example citation inside inline code and a fence (${kind})`, async () => {
    const body = `Example: \`[Source: ${HIDDEN}, 2026-12-01]\`\n\n\`\`\`md\n[Source: ${HIDDEN}, 2026-12-01]\n\`\`\`\n`;
    expect(await visibleTo(body)).toBe(body);
    expect(await visibleToOwner(body)).toBe(body);
  }, 180_000);

  test(`drops every line of a paragraph whose later line cites a hidden source (${kind})`, async () => {
    const body = `Public lead-in.\n\nsecret prose line one\nmore secret prose with [Source: ${HIDDEN}, 2026-12-01] cited\n\nPublic tail.\n`;
    const visible = await visibleTo(body);
    expect(visible).not.toContain('secret prose');
    expect(visible).not.toContain(HIDDEN);
    expect(visible).not.toContain('2026-12-01');
    expect(visible).toContain('Public lead-in.');
    expect(visible).toContain('Public tail.');
    expect(await visibleToOwner(body)).toBe(body);
  }, 180_000);

  test(`drops a list item or heading whose citation wraps onto the next line (${kind})`, async () => {
    for (const lead of ['- ', '1. ', '## ']) {
      const body = `Public intro.\n\n${lead}secret wrapped note [Source: ${HIDDEN},\n  2026-12-01] closing words\n\nPublic tail.\n`;
      const visible = await visibleTo(body);
      expect({ lead, secret: visible.includes('secret wrapped'), hidden: visible.includes(HIDDEN), date: visible.includes('2026-12-01'), closing: visible.includes('closing words') })
        .toEqual({ lead, secret: false, hidden: false, date: false, closing: false });
      expect(visible).toContain('Public intro.');
      expect(visible).toContain('Public tail.');
      expect(await visibleToOwner(body)).toBe(body);
    }
  }, 180_000);

  test(`drops a blockquote whose citation wraps across its quoted lines (${kind})`, async () => {
    const body = `Public intro.\n\n> secret quoted note [Source: ${HIDDEN},\n> 2026-12-01] closing words\n\nPublic tail.\n`;
    const visible = await visibleTo(body);
    expect(visible).not.toContain('secret quoted');
    expect(visible).not.toContain(HIDDEN);
    expect(visible).not.toContain('closing words');
    expect(visible).toContain('Public tail.');
    expect(await visibleToOwner(body)).toBe(body);
  }, 180_000);

  test(`keeps unindented prose after a blank under a hidden bullet (${kind})`, async () => {
    // A plain line after the held blank is its own paragraph, never the hidden bullet's
    // detail: dropping it would erase public text and vanish the page from exact search.
    const body = `- **2026-12-01** | ${HIDDEN} — secret summary\n\npublic overflow line\n`;
    const visible = await visibleTo(body);
    expect(visible).toContain('public overflow line');
    expect(visible).not.toContain('secret summary');
    expect(await visibleToOwner(body)).toBe(body);
  }, 180_000);

  test(`drops the materialized marker tied to its hidden bullet (${kind})`, async () => {
    const marker = materializedMarker({ date: '2026-12-01', source: HIDDEN, summary: 'secret summary' });
    const body = `${marker}\n- **2026-12-01** | ${HIDDEN} — secret summary\n  secret detail\n\n- **2026-12-02** | ${PUBLIC} — public\n`;
    const visible = await visibleTo(body);
    expect(visible).not.toContain('gbrain:materialized');
    expect(visible).not.toContain(marker);
    expect(visible).not.toContain('secret summary');
    expect(visible).not.toContain('secret detail');
    expect(visible).toContain(PUBLIC);
    expect(await visibleToOwner(body)).toBe(body);
  }, 180_000);

  test(`keeps the materialized marker tied to a visible bullet (${kind})`, async () => {
    const marker = materializedMarker({ date: '2026-12-01', source: PUBLIC, summary: 'public summary' });
    const body = `${marker}\n- **2026-12-01** | ${PUBLIC} — public summary\n`;
    expect(await visibleTo(body)).toBe(body);
    expect(await visibleToOwner(body)).toBe(body);
  }, 180_000);

  test(`keeps a materialized marker with no citation bullet under it (${kind})`, async () => {
    const marker = materializedMarker({ date: '2026-12-01', source: HIDDEN, summary: 'edited away' });
    const body = `${marker}\nplain prose under a stale marker\n`;
    expect(await visibleTo(body)).toBe(body);
    expect(await visibleToOwner(body)).toBe(body);
  }, 180_000);
}
