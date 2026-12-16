/**
 * A page write refreshes the relationships that page is evidence for. A person
 * who attended N meetings is the `from` end of N `attended` relationships whose
 * evidence lives on the meeting pages; editing the person page changes none of
 * them, so it must not re-read or rewrite their state rows.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { resetGateway } from '../src/core/ai/gateway.ts';
import { relationshipKeysForOrigin } from '../src/core/link-temporal-apply.ts';

setDefaultTimeout(60_000);
let engine: PGLiteEngine;

beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
afterAll(async () => { await engine.disconnect(); resetGateway(); });
beforeEach(async () => { await resetPgliteState(engine); resetGateway(); });

const ctx = (): OperationContext => ({
  engine, config: { engine: 'pglite' as const }, logger: { info: () => {}, warn: () => {}, error: () => {} },
  dryRun: false, remote: false, sourceId: 'default',
});
const putPage = operations.find(o => o.name === 'put_page')!;

async function put(slug: string, frontmatter: string, body: string) {
  const snapshot = await engine.readPageSnapshot(slug, { sourceId: 'default' });
  return putPage.handler(ctx(), { slug, ...(snapshot ? { expected_revision: snapshot.revision } : {}), content: `---\n${frontmatter}\n---\n\n${body}` });
}

const MEETINGS = 6;
const alice = 'people/alice-example';
const state = () => engine.executeRaw<{ slug: string; link_type: string; scope: string; refreshed_at: string }>(
  `SELECT t.slug, lr.link_type, lr.scope, lr.refreshed_at::text AS refreshed_at
     FROM link_relationships lr JOIN pages f ON f.id = lr.from_page_id JOIN pages t ON t.id = lr.to_page_id
    WHERE f.slug = $1 ORDER BY t.slug, lr.link_type, lr.scope`, [alice]);

async function seed() {
  await put('companies/acme-example', 'type: company\ntitle: Acme', 'A company.');
  await put(alice, 'type: person\ntitle: Alice Example', 'Alice is CTO of [Acme](../companies/acme-example).');
  for (let i = 1; i <= MEETINGS; i++) {
    await put(`meetings/2026-01-0${i}-sync`, `type: meeting\ntitle: Sync ${i}\ndate: 2026-01-0${i}`,
      `Weekly sync.\n\n**Attendees:** [Alice Example](../people/alice-example)`);
  }
}

describe('a page write refreshes only the relationships it is evidence for', () => {
  test('editing a person page leaves the attended state their meetings own untouched', async () => {
    await seed();
    const before = await state();
    expect(before.filter(r => r.link_type === 'attended' && r.scope === 'all')).toHaveLength(MEETINGS);

    const [{ id }] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = $1`, [alice]);
    const keys = await engine.transaction(tx => relationshipKeysForOrigin(tx as never, Number(id)));
    expect(keys.map(k => k.link_type).filter(t => t === 'attended')).toEqual([]);

    await new Promise(resolve => setTimeout(resolve, 30));
    await put(alice, 'type: person\ntitle: Alice Example', 'Alice is CTO of [Acme](../companies/acme-example). She prefers morning calls.');
    const after = await state();
    const attended = (rows: typeof before) => rows.filter(r => r.link_type === 'attended');
    expect(attended(after)).toEqual(attended(before));
  });

  test('a relationship whose only evidence was on the edited page is still removed', async () => {
    await seed();
    expect((await state()).some(r => r.slug === 'companies/acme-example' && r.link_type === 'works_at')).toBe(true);
    await put(alice, 'type: person\ntitle: Alice Example', 'Alice is taking a break.');
    expect((await state()).some(r => r.slug === 'companies/acme-example')).toBe(false);
  });

  test('a state row whose evidence is gone entirely is still cleaned by the next write of its from page', async () => {
    await seed();
    await engine.executeRaw(`DELETE FROM links WHERE link_type = 'attended'
      AND to_page_id = (SELECT id FROM pages WHERE slug = 'meetings/2026-01-01-sync')`);
    await put(alice, 'type: person\ntitle: Alice Example', 'Alice is CTO of [Acme](../companies/acme-example). Edited.');
    expect((await state()).some(r => r.slug === 'meetings/2026-01-01-sync')).toBe(false);
  });
});
