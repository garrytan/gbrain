import type * as EmbeddingCatalogSql from '../engine-sql/embedding-catalog.ts';
import type { ContentSetupSource } from '../engine-sql/content-setup.ts';

/** What `gbrain init` and doctor read before and after the schema exists: the stored embedding identity and the content-setup source. */
export interface SetupIdentityMembers {
  /** A `content_chunks` vector column: whether it exists and its width (null when the type is not a vector type). */
  readChunkVectorColumn(column: string): Promise<EmbeddingCatalogSql.ChunkVectorColumn>;
  /** The stored embedding identity (model and width of `content_chunks.embedding`); null when the brain has no vector column. Postgres and PGLite throw when the width is unknown. */
  readEmbeddingIdentity(): Promise<EmbeddingCatalogSql.EmbeddingIdentity | null>;
  /** The tables that carry an `embedding` vector column, in PRIMARY_EMBEDDING_TABLES order. */
  listEmbeddingStores(): Promise<EmbeddingCatalogSql.EmbeddingStore[]>;
  /** Whether any row of `store` holds a vector. */
  hasStoredVectors(store: EmbeddingCatalogSql.EmbeddingStore): Promise<boolean>;
  /** True while the database has no pages, config or persistence_brain table: the state `gbrain init` creates a brain from (read before initSchema). */
  readFreshContentDatabase(): Promise<boolean>;
  /** The source content setup works on when it is registered and not archived, else null. */
  readContentSetupSource(sourceId: string): Promise<ContentSetupSource | null>;
}
