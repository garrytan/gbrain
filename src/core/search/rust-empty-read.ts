/**
 * The Rust engine's stop for `query` and `search`, called just before a read's first write (last_retrieved_at, eval
 * capture, lookup telemetry). The engine has no raw SQL for the answer's ranking and coverage reads, so it keeps only
 * the answers it gave before its keyword reads took the caller's tiers: no rows, on a brain with embeddings off,
 * from a read the store already served for this caller. That is a keyword page (`match: "keyword"`, which carried
 * the caller's tiers already) or a caller whose page filter is callerless (a trusted local caller, or a remote one
 * with no caller record). Any other answer refuses here, so a refused read writes nothing. SQL engines never stop.
 */
import { embeddingsDisabled } from '../embedding-disabled.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import { callerlessPagePolicy } from '../rust-engine/store-members/private-provenance.ts';
import { sqlEngineKind } from '../sql-engine-kind.ts';

export interface EmptyReadPath {
  /** The read hides private pages from this caller (resolveExcludePrivatePages). */
  excludePrivate: boolean;
  /** The rows came from a keyword page (readKeywordPage), not from searchKeyword or hybrid search. */
  keywordPage: boolean;
}

export async function refuseRustReadBeforeWrite(
  engine: object & { getConfig(key: string): Promise<string | null> }, member: string, rows: readonly unknown[], path: EmptyReadPath,
): Promise<void> {
  if (!lacksRawSql(engine)) return;
  const servedBefore = path.keywordPage || !path.excludePrivate || callerlessPagePolicy();
  if (rows.length === 0 && servedBefore && await embeddingsDisabled(engine)) return;
  sqlEngineKind('rust', member);
}
