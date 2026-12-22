import type { BrainEngine } from './engine.ts';
import type { ChunkInput, CodeEdgeInput } from './types.ts';
import { chunkCodeTextFull } from './chunkers/code.ts';
import { chunkLocator, type ExtractedEdge } from './chunkers/edge-extractor.ts';
import { sanitizeRemoteBody } from './remote-body.ts';
import { credentialSafeProjection } from './credential-projection.ts';
import { isEmbedSkipped } from './embed-skip.ts';
import { isQuarantined } from './quarantine.ts';

export async function prepareCodeChunks(page: { compiled_truth: string; frontmatter?: Record<string, unknown> | null }, path: string) {
  const content = credentialSafeProjection(sanitizeRemoteBody(page.compiled_truth));
  const prepared = isEmbedSkipped(page.frontmatter) || isQuarantined(page.frontmatter)
    ? { chunks: [], edges: [] } : await chunkCodeTextFull(content, path);
  const chunks: ChunkInput[] = prepared.chunks.map((c, i) => ({
    chunk_index: i, chunk_text: c.text, chunk_source: 'compiled_truth',
    language: c.metadata.language, symbol_name: c.metadata.symbolName || undefined,
    symbol_type: c.metadata.symbolType, start_line: c.metadata.startLine, end_line: c.metadata.endLine,
    parent_symbol_path: c.metadata.parentSymbolPath?.length ? c.metadata.parentSymbolPath : undefined,
    symbol_name_qualified: c.metadata.symbolNameQualified || undefined,
  }));
  return { chunks, edges: prepared.edges, content };
}

export async function installCodeChunkEdges(engine: BrainEngine, slug: string, sourceId: string,
  prepared: Awaited<ReturnType<typeof prepareCodeChunks>>): Promise<void> {
  const stored = await engine.getChunks(slug, { sourceId, includeUnsealed: true });
  if (!stored.length) return;
  const ids = stored.map(c => c.id);
  await engine.executeRaw('DELETE FROM code_edges_chunk WHERE from_chunk_id = ANY($1::int[])', [ids]);
  await engine.executeRaw('DELETE FROM code_edges_symbol WHERE from_chunk_id = ANY($1::int[])', [ids]);
  await engine.executeRaw('UPDATE content_chunks SET edges_backfilled_at=NULL WHERE id = ANY($1::int[])', [ids]);
  const ranges = stored.map(c => ({ id: c.id, startLine: c.start_line ?? 1,
    endLine: c.end_line ?? 1, symbol_name_qualified: c.symbol_name_qualified }));
  const edges = mapCodeEdges(prepared.edges, prepared.content, ranges, sourceId);
  if (edges.length) await engine.addCodeEdges(edges);
}

/** The call edges of a page a direct import just committed (`importCodeFile`, `importFromContent` `codePage`): best effort, after the chunks. */
export async function saveCodeChunkEdges(engine: BrainEngine, slug: string, sourceId: string, chunks: ChunkInput[], edges: ExtractedEdge[], content: string): Promise<void> {
  if (edges.length > 0 && chunks.length > 0) {
    try {
      const persistedChunks = await engine.getChunks(slug, { sourceId: sourceId });
      const byIndex = new Map<number, { id?: number; symbol_name_qualified?: string | null; start_line?: number | null; end_line?: number | null }>();
      for (const pc of persistedChunks) {
        byIndex.set(pc.chunk_index, pc);
      }
      // Per-chunk invalidation (codex SP-2): wipe old edges involving
      // chunks whose IDs we know, so re-import doesn't leave stale
      // edges pointing at old symbol names.
      const chunkIds = persistedChunks
        .map(c => c.id)
        .filter((id): id is number => typeof id === 'number');
      if (chunkIds.length > 0) {
        await engine.deleteCodeEdgesForChunks(chunkIds);
      }

      // Build the chunk-range table for offset → chunk-id resolution.
      const rangeList = chunks.map((ch, i) => {
        const persisted = byIndex.get(i);
        return {
          id: persisted?.id as number | undefined,
          startLine: ch.start_line ?? 1,
          endLine: ch.end_line ?? 1,
          symbol_name_qualified: ch.symbol_name_qualified ?? null,
        };
      });

      const edgeInputs = mapCodeEdges(edges, content, rangeList, sourceId);
      if (edgeInputs.length > 0) {
        await engine.addCodeEdges(edgeInputs);
      }
    } catch (edgeErr) {
      // Edge persistence is best-effort. A failed addCodeEdges must not
      // fail the overall import — the chunks + embeddings already
      // landed, which is the primary value.
      console.warn(`[gbrain] edge extraction failed for ${slug}: ${edgeErr instanceof Error ? edgeErr.message : String(edgeErr)}`);
    }
  }
}

/**
 * The one mapping from extracted call sites to `code_edges_symbol` rows, shared by the inline import
 * (`importCodeFile`) and the prepared apply (`installCodeChunkEdges`). An edge hangs on the innermost persisted chunk
 * whose line range holds the call site; a site in a chunk with no id or no qualified symbol (a `merged` run) is
 * dropped. #5001: a site in a top-level statement lands on the file's `__module__` chunk. `source_id` is stamped from
 * the normalized import source ('default' for an unscoped import, never null): `getCallersOf` / `getCalleesOf` add
 * `AND source_id = <scoped>` under a worktree pin or `--source`, and a NULL stamp matched nothing.
 */
export function mapCodeEdges(edges: ExtractedEdge[], content: string,
  ranges: Array<{ id?: number; startLine: number; endLine: number; symbol_name_qualified?: string | null }>,
  sourceId: string): CodeEdgeInput[] {
  const out: CodeEdgeInput[] = [];
  const locate = chunkLocator(content, ranges);
  for (const edge of edges) {
    const index = locate(edge.callSiteByteOffset);
    const from = index === null ? undefined : ranges[index];
    if (!from?.id || !from.symbol_name_qualified) continue;
    out.push({ from_chunk_id: from.id, to_chunk_id: null, from_symbol_qualified: from.symbol_name_qualified,
      to_symbol_qualified: edge.toSymbol, edge_type: edge.edgeType, source_id: sourceId,
      ...(edge.memberCall ? { edge_metadata: { member_call: true } } : {}) });
  }
  return out;
}
