import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { recordOwedPurge } from '../../src/core/persistence/derived-origin-hold.ts';

/** Records that an owner ordered this deleted page's purge (`gbrain delete --purge`) and a park held it. */
export async function orderPurge(engine: BrainEngine, slug: string, sourceId = 'default'): Promise<void> {
  const [page] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NOT NULL', [sourceId, slug]);
  await recordOwedPurge(engine, page!.id, randomUUID());
}
