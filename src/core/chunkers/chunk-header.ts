/**
 * The structured header the code chunker (`chunkers/code.ts` `buildChunk`) prepends:
 * "[Lang] path:N-M symbol\n\n". It carries line numbers, so it is volatile across edits
 * above a symbol — `src/core/embed-reuse.ts` keys the embedding-reuse cache on the stripped
 * body. Lives in this leaf (no WASM asset import) so Node-loadable surfaces can strip a
 * delivered header without reaching the chunker's Bun-embedded tree-sitter asset
 * (test/openclaw-*-node-loadable.test.ts).
 */
export const CHUNK_HEADER_RE = /^\[[^\]]+\] [^\n]+\n\n/;

/** Chunk text minus its header, or unchanged when there is no header. */
export function stripChunkHeader(text: string): string {
  return text.replace(CHUNK_HEADER_RE, '');
}
