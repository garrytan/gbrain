/**
 * The doc-to-code edges of one imported Markdown page, on any engine (import-file.ts and
 * page-body/streamed-import.ts call this inside their savepoint).
 *
 * An engine with raw SQL runs addCodeReferenceLinks (engine-sql/links.ts), one statement, unchanged. An engine
 * without it (the Rust store) writes the same edges through typed members: each endpoint is read in the page's
 * source (soft-deleted pages count, as in the statement), an edge with a missing endpoint is skipped alone, and each
 * remaining edge is one addLink with the statement's columns (link_source `markdown`, origin the page in its source,
 * origin_field `compiled_truth`). addLink keeps the statement's conflict rule: an equal edge takes the new context and
 * origin_field. Both paths write the edges in the same order and return the number written.
 */
import type { BrainEngine } from './engine.ts';
import { lacksRawSql } from './engine-capabilities.ts';
import { addCodeReferenceLinks, codeReferenceEdges, type CodeReference } from './engine-sql/links.ts';

export async function writeCodeReferenceLinks(engine: BrainEngine, slug: string, sourceId: string, refs: CodeReference[]): Promise<number> {
  if (!lacksRawSql(engine)) return addCodeReferenceLinks(engine, slug, sourceId, refs);
  const edges = codeReferenceEdges(slug, refs);
  const present = new Map<string, boolean>();
  const exists = async (s: string): Promise<boolean> => {
    if (!present.has(s)) present.set(s, (await engine.getPage(s, { sourceId, includeDeleted: true })) !== null);
    return present.get(s)!;
  };
  const sources = { fromSourceId: sourceId, toSourceId: sourceId, originSourceId: sourceId };
  let written = 0;
  for (const edge of edges) {
    if (!(await exists(edge.from_slug)) || !(await exists(edge.to_slug))) continue;
    await engine.addLink(edge.from_slug, edge.to_slug, edge.context, edge.link_type, 'markdown', slug, 'compiled_truth', sources); // gbrain-allow-direct-insert: import code-reference projection inside the caller's guarded savepoint
    written++;
  }
  return written;
}
