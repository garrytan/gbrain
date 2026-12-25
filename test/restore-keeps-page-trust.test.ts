/**
 * Deleting a page only hides it, and restoring it adds no text: the page comes back as it was, so a page the owner wrote
 * is still the owner's. It keeps its trust tier and origin, its file gains no `trust_tier` marker, nothing is filed for the
 * owner to review, and a fact an agent saved on it stays apart from the owner's text. A page an agent wrote stays an agent's. PGLite and Postgres, synthetic pages.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { GBrainConfig } from '../src/core/config.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) describe(`[${backend}] a restored page keeps its trust`, () => {
  let engine: BrainEngine, close: () => Promise<void>;
  beforeAll(async () => { ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined)); }, 120_000);
  afterAll(async () => { await close(); });

  const call = (name: string, p: Record<string, unknown>, remote = false) => operationsByName[name]!.handler({ engine, config: { engine: engine.kind } as unknown as GBrainConfig, remote, dryRun: false,
    sourceId: 'default', logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext, p) as Promise<Record<string, unknown>>;
  const state = async (slug: string) => (await engine.executeRaw<{ trust_tier: string; channel: string | null; marker: string | null }>(
    "SELECT trust_tier, write_origin->>'channel' AS channel, frontmatter->>'trust_tier' AS marker FROM pages WHERE slug=$1 AND deleted_at IS NULL", [slug]))[0];
  const proposals = async () => (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM trust_proposals WHERE action='lower_page'"))[0]!.n;

  /** A page as `gbrain sync` leaves one from the owner's folder: operator_curated, no marker. */
  async function owned(slug: string, type = 'note') {
    await call('put_page', { slug, content: `---\ntype: ${type}\ntitle: Mine\n---\n# Mine\n\nI like short answers about ${slug}.\n` });
    await engine.transaction(tx => withTrustPromotion(tx, 'operator_curated', async () => {
      await tx.executeRaw(`UPDATE pages SET trust_tier='operator_curated', write_origin='{"channel":"managed_sync_import"}'::jsonb, frontmatter=frontmatter-'trust_tier' WHERE slug=$1`, [slug]);
    }));
    expect(await state(slug)).toEqual({ trust_tier: 'operator_curated', channel: 'managed_sync_import', marker: null });
  }

  test('a page of the owner deleted by mistake and restored is still the owner\'s', async () => {
    await owned('notes/mine');
    const before = await proposals();
    await call('delete_page', { slug: 'notes/mine', force: true });
    const restored = await call('restore_page', { slug: 'notes/mine', force: true });
    expect(restored.status).toBe('restored');
    expect(await state('notes/mine')).toEqual({ trust_tier: 'operator_curated', channel: 'managed_sync_import', marker: null });
    expect(restored.trust_lowered).toBeUndefined();
    expect(await proposals()).toBe(before);
  }, 60_000);

  test('its text is still served as the owner\'s when an agent had saved a fact on it', async () => {
    await owned('people/dana-example', 'person');
    await call('remember', { fact: 'Dana Example keeps the spare badge', entity: 'people/dana-example', provenance: 'chat' });
    const tiers = async () => (await call('get_chunks', { slug: 'people/dana-example' }) as unknown as Array<{ trust_tier: string }>).map(c => c.trust_tier);
    expect(await tiers()).toEqual(['operator_curated', 'agent_written']);
    await call('delete_page', { slug: 'people/dana-example', force: true });
    await call('restore_page', { slug: 'people/dana-example', force: true });
    expect(await tiers()).toEqual(['operator_curated', 'agent_written']);
  }, 60_000);

  test('an edit after the restore still lowers it, as any agent edit does', async () => {
    await owned('notes/edited');
    await call('delete_page', { slug: 'notes/edited', force: true });
    await call('restore_page', { slug: 'notes/edited', force: true });
    await call('put_page', { slug: 'notes/edited', content: '---\ntype: note\ntitle: Mine\n---\n# Mine\n\nRewritten by the agent.\n', force: true });
    expect((await state('notes/edited'))!.trust_tier).toBe('agent_written');

    // The owner can still take that edit back after another delete and restore: the waiting item names the page's revision.
    await call('delete_page', { slug: 'notes/edited', force: true });
    await call('restore_page', { slug: 'notes/edited', force: true });
    expect((await state('notes/edited'))!.trust_tier).toBe('agent_written');
    const [item] = await engine.executeRaw<{ revision: string }>("SELECT after_state->>'revision' AS revision FROM trust_proposals WHERE action='lower_page' AND status='pending' AND before_state->>'slug'='notes/edited'");
    expect(item!.revision).toBe((await engine.readPageSnapshot('notes/edited', { sourceId: 'default' }))!.revision);
  }, 60_000);

  test('a page an agent wrote stays an agent\'s', async () => {
    await call('put_page', { slug: 'notes/agent', content: '---\ntype: note\ntitle: Draft\n---\n# Draft\n\nAn agent draft.\n' });
    const before = (await state('notes/agent'))!.trust_tier;
    await call('delete_page', { slug: 'notes/agent', force: true });
    await call('restore_page', { slug: 'notes/agent', force: true });
    expect((await state('notes/agent'))!.trust_tier).toBe(before);
    expect(before).toBe('agent_written');
  }, 60_000);
});
