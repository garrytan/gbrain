import type { BrainEngine } from '../../src/core/engine.ts';
import { forgetImageVectorPresence } from '../../src/core/search/image-vector-presence.ts';
import { installFixtureChunks } from './page-projection.ts';

/** One picture page with its image vector, so the brain counts as holding image embeddings. */
export async function seedImageChunk(engine: BrainEngine, slug = 'media/hackathon-photo', vector: number[] = Array(1024).fill(0.1)): Promise<void> {
  const name = slug.split('/').pop()!;
  await engine.putPage(slug, { type: 'image', title: name, compiled_truth: '', timeline: '' });
  await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: name, chunk_source: 'image_asset', modality: 'image', embedding_image: Float32Array.from(vector) }]);
  forgetImageVectorPresence(engine);
}
