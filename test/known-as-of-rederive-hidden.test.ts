/**
 * A recorded-time read by a local caller (remote: false) hides a page a purge marked for re-derivation, as the
 * current-time get_page and get_versions do, so purged-derived text cannot resurface through known_as_of.
 */
import { describe, expect, test } from 'bun:test';
import { operationsByName } from '../src/core/operations.ts';
import { beliefBrain, beliefPage, type BeliefBrain } from './helpers/belief-ledger.ts';

const pause = () => new Promise(resolve => setTimeout(resolve, 20));
const at = async (b: BeliefBrain) => {
  await pause();
  const [row] = await b.engine.executeRaw<{ t: string }>(`SELECT date_trunc('milliseconds', clock_timestamp()) + interval '1 millisecond' AS t`);
  await pause();
  return new Date(row!.t).toISOString();
};
const call = (b: BeliefBrain, op: string, params: Record<string, unknown>) =>
  (operationsByName[op]!.handler(b.ctx, params) as Promise<unknown>).then(r => ({ ok: true as const, text: JSON.stringify(r) }), (e: { code?: string }) => ({ ok: false as const, code: e.code, text: '' }));

describe('known_as_of respects needs_rederive for local callers', () => {
  test('get_page and get_versions hide a purge-marked page', () => beliefBrain(async b => {
    const slug = 'atoms/2026-01-01/derived-example';
    await b.put(slug, beliefPage({ type: 'note', title: 'Derived', prose: 'Canary body canaryderived.' }));
    const t = await at(b);
    expect((await call(b, 'get_page', { slug, known_as_of: t })).text).toContain('canaryderived');
    const [page] = await b.engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [b.sourceId, slug]);
    await b.engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [page!.id]);
    await b.engine.executeRaw(`INSERT INTO needs_rederive(derived_table, derived_id, source_id, request_id, reason, marked_at)
      VALUES ('pages', $1, $2, gen_random_uuid(), 'purge', now())`, [String(page!.id), b.sourceId]);
    const plain = await call(b, 'get_page', { slug, include_deleted: true });
    expect(plain).toMatchObject({ ok: false, code: 'page_not_found' });
    const got = await call(b, 'get_page', { slug, include_deleted: true, known_as_of: t });
    expect({ ok: got.ok, leaked: got.text.includes('canaryderived') }).toEqual({ ok: false, leaked: false });
    const versions = await call(b, 'get_versions', { slug, include_body: true, diff: true, known_as_of: t });
    expect({ ok: versions.ok, leaked: versions.text.includes('canaryderived') }).toEqual({ ok: false, leaked: false });
  }), 120_000);
});
