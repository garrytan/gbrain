import type { BrainEngine } from '../../src/core/engine.ts';
import { forgetImageVectorPresence } from '../../src/core/search/image-vector-presence.ts';

/** One image chunk, so the brain counts as holding image embeddings. */
export async function seedImageChunk(engine: BrainEngine): Promise<void> {
  await engine.putPage('media/hackathon-photo', { type: 'note', title: 'Hackathon photo', compiled_truth: 'A hackathon photo.', timeline: '' });
  const [page] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug = 'media/hackathon-photo'");
  await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, modality, embedding_image)
    VALUES ($1, 1, 'hackathon photo', 'image_asset', 'image', $2::vector)`, [page!.id, `[${Array(1024).fill(0.1).join(',')}]`]);
  forgetImageVectorPresence(engine);
}
