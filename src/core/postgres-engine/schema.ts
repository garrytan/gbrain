import {
  DEFAULT_EMBEDDING_DIMENSIONS,
  DEFAULT_EMBEDDING_MODEL,
} from "../ai/defaults.ts";
import { applyFtsLanguagePolicy } from "../fts-language.ts";
import { SCHEMA_SQL } from "../schema-embedded.generated.ts";
import { applyChunkEmbeddingIndexPolicy } from "../vector-index.ts";

function escapeSqlStringLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

export function getPostgresSchema(
  dims: number = DEFAULT_EMBEDDING_DIMENSIONS,
  model: string = DEFAULT_EMBEDDING_MODEL,
): string {
  const parsedDims = Number(dims);
  if (!Number.isInteger(parsedDims) || parsedDims <= 0) {
    throw new Error(`Invalid embedding dimensions: ${dims}`);
  }
  const sanitizedModel = escapeSqlStringLiteral(String(model));
  return applyFtsLanguagePolicy(
    applyChunkEmbeddingIndexPolicy(SCHEMA_SQL, parsedDims),
  )
    .replace(/vector\(1536\)/g, `vector(${parsedDims})`)
    .replace(/'text-embedding-3-large'/g, `'${sanitizedModel}'`)
    .replace(
      /\('embedding_dimensions', '1536'\)/g,
      `('embedding_dimensions', '${parsedDims}')`,
    );
}
