/** C3-5: the resolver for chunks cut inside a hidden citation block (test seam first; the resolver follows). */
import type { BrainEngine } from '../engine.ts';
import type { ChunkWindowOpts, ChunkWindowPage, ChunkWindowRequest } from './chunk-windows.ts';

/** The one read the resolver makes per call (a seam tests count). */
export const citationReads = {
  pages: (engine: BrainEngine, requests: ChunkWindowRequest[], opts: ChunkWindowOpts): Promise<ChunkWindowPage[]> => engine.getChunkWindows(requests, opts),
};
