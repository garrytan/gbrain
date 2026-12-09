import { describe, test, expect } from 'bun:test';
import { copyPageToTarget } from '../src/commands/migrate-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { Page } from '../src/core/types.ts';

describe('copyPageToTarget with an uppercase source slug (#11326)', () => {
  test('every target write uses the slug putPage stores', async () => {
    const stored = new Set<string>();
    const writes: string[] = [];
    const target = {
      putPage: async (slug: string) => { stored.add(slug.toLowerCase()); return {} as Page; },
      executeRaw: async () => [],
      setPageAliases: async () => {},
      queuePageProjectionJob: async () => {},
      upsertChunks: async (slug: string) => { writes.push(slug); if (!stored.has(slug)) throw new Error(`Page not found: ${slug}`); },
      addTag: async (slug: string) => { writes.push(slug); if (!stored.has(slug)) throw new Error(`Page not found: ${slug}`); },
    } as unknown as BrainEngine;
    const source = {
      executeRaw: async () => [],
      getChunksWithEmbeddings: async () => [{ chunk_index: 0, chunk_text: 'x', chunk_source: 'compiled_truth', embedding: null, model: 'm', token_count: 1 }],
      getTags: async () => ['t'],
      getTimeline: async () => [],
      getRawData: async () => [],
    } as unknown as BrainEngine;
    const page = { id: 1, slug: 'notes/B2-Biz', type: 'note', title: 't', compiled_truth: 'b', timeline: '',
      frontmatter: {}, source_id: 'default', created_at: new Date(), updated_at: new Date() } as Page;

    let error: unknown = null;
    try { await copyPageToTarget(source, target, page); } catch (e) { error = e; }
    expect(error).toBeNull();
    expect(writes).toEqual(['notes/b2-biz', 'notes/b2-biz']);
  });
});
