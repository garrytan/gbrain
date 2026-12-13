const root = '/code/garrytan/gbrain';
const { loadConfig, toEngineConfig } = await import(`${root}/src/core/config.ts`);
const { createEngine } = await import(`${root}/src/core/engine-factory.ts`);
const config = loadConfig();
if (!config || config.engine !== 'rust' || !config.database_path?.startsWith('/var/tmp/c1/embed-first-boundary/')) throw new Error('unsafe config');
const ec = toEngineConfig(config);
const engine = await createEngine(ec);
await engine.connect(ec);
try {
 const sources = await engine.listAllSources({ includeArchived: true });
 const pages = await engine.listPages({ limit: 20 });
 const chunks = await Promise.all(pages.map(async (page: any) => ({ source: page.source_id, slug: page.slug,
  sealed: page.text_projection_revision === page.knowledge_revision,
  chunks: (await engine.getChunksWithEmbeddings(page.slug, { sourceId: page.source_id })).map((chunk: any) => ({
   index: chunk.chunk_index, dims: chunk.embedding?.length ?? null, model: chunk.embedding_model })) })));
 console.log(JSON.stringify({ sourceCount: sources.length, archivedSources: sources.filter((s:any) => s.archived).length,
  staleChunks: await engine.countStaleChunks({ signature: 'openai:text-embedding-3-small:1536' }),
  identity: await engine.readEmbeddingIdentity(), chunks }, null, 2));
 const members = ['countArchivedEmbeddingWork','countEmbedPendingProjections','listEmbedPendingProjections','listEmbedProjectionRepairPages','ensureConfig','invalidateContentDriftChunks'];
 console.log(JSON.stringify({ memberAvailability: members.map(member => ({ member, engine: typeof (engine as any)[member], native: typeof (engine as any)._store.brain[member] })) }, null, 2));
} finally { await engine.disconnect(); }
