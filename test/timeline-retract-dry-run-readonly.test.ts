/**
 * #12945: the dry-run timeline retraction (the `gbrain repair timeline` preview) runs on a read-only engine, so its
 * held-row check must not take row locks (`FOR UPDATE`).
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { createReadOnlyEngine } from '../src/core/read-only-engine.ts';
import { retractRemovedTimelineEntries } from '../src/core/timeline-extract.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { managedBrain } from './helpers/managed-brain.ts';

const SLUG = 'people/alice-example';
const KEPT = '- **2026-01-02** | test — Met Acme';
const REMOVED = '- **2026-02-03** | test — Joined Acme';

test('a dry-run retraction previews removed rows on a read-only engine', async () => {
  await managedBrain(async ({ engine, ctx }) => {
    const put = async (body: string) => {
      const current = await engine.readPageSnapshot(SLUG, { sourceId: 'default' });
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug: SLUG, request_id: randomUUID(),
        content: `---\ntype: person\ntitle: Alice\n---\n\n${body}\n`, ...(current ? { expected_revision: current.revision } : {}) } });
    };
    await engine.setConfig('auto_link', 'false');
    await put(`A person.\n\n## Timeline\n\n${KEPT}\n${REMOVED}`);
    await put(`A person, edited.\n\n## Timeline\n\n${KEPT}`);
    await disposePersistenceConsumer(engine);
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(`INSERT INTO timeline_entries (page_id, date, source, summary, detail)
      SELECT p.id, '2026-02-03'::date, 'test', 'Joined Acme', '' FROM pages p WHERE p.slug = $1`, [SLUG]), TEST_WRITE_ATTRIBUTION));
    const outcome: { rows?: Array<{ summary: string }>; error?: string } = {};
    try {
      outcome.rows = await retractRemovedTimelineEntries(createReadOnlyEngine(engine, 'connect:read_only'), SLUG, 'default',
        `A person, edited.\n\n## Timeline\n\n${KEPT}`, { dryRun: true });
    } catch (err) { outcome.error = (err as Error).message; }
    expect(outcome.error).toBeUndefined();
    expect(outcome.rows?.map(r => r.summary)).toEqual(['Joined Acme']);
    expect((await engine.executeRaw('SELECT 1 FROM timeline_entries WHERE summary = $1', ['Joined Acme'])).length).toBe(1);
  });
}, 120_000);
