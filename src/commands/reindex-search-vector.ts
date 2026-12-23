/**
 * `gbrain reindex-search-vector` — recreate FTS trigger functions,
 * backfill existing rows and replace the facts keyword index
 * (`idx_facts_fts`, migration v237) under the language configured via
 * GBRAIN_FTS_LANGUAGE.
 *
 * Why this command exists: schema migration v123 (configurable_fts_language)
 * stamps the trigger functions with the configured language at first apply.
 * After that, changing the env var has no effect on the write side because
 * v123 already shows as "applied" — the migrations runner will skip it.
 * This command is the documented escape hatch: it re-runs the same
 * recreate-and-backfill logic v123 uses, gated on an explicit user
 * action so the operation is intentional and visible (writes touch
 * every row in pages and content_chunks).
 *
 * Idempotent: running twice with the same GBRAIN_FTS_LANGUAGE produces
 * the same trigger function bodies and the same tokenized vectors.
 *
 * Flags:
 *   --dry-run    Show what would happen, exit 0 without touching DB.
 *   --yes        Accepted and ignored: running the command is the request. It rewrites
 *                derived index data only, resumes when interrupted, and a run under the
 *                previous language undoes it.
 *   --json       Machine-readable result envelope.
 *
 * Backfill runs in id-keyset batches (BACKFILL_BATCH_SIZE rows per UPDATE)
 * so a large brain never holds one giant row lock, and streams progress
 * through the shared reporter (stderr; stdout stays clean for --json).
 *
 * Cost: trigger recreate is sub-millisecond. Backfill is one tsvector
 * rebuild per page + per chunk, ~1-5s per 5000-row batch depending on
 * engine CPU and content size (PGLite is the slow end) — budget minutes,
 * not seconds, for a brain with 100K+ chunks.
 *
 * Interrupted runs (#4795): the two CREATE OR REPLACE statements autocommit,
 * so a kill/crash mid-backfill would otherwise leave new writes tokenized in
 * the new language and un-backfilled rows in the old one, silently splitting
 * keyword search. The command therefore stamps `fts.reindex_in_progress`
 * (= target language) in the config table BEFORE the DDL and clears it only
 * after both backfills return; `gbrain doctor` fails (`fts_reindex_incomplete`)
 * while it is set. Each batch persists its keyset cursor under the shared
 * `backfill.<name>.last_id` convention, so re-running with the same language
 * resumes where the killed run stopped (a different language starts over).
 * Deliberately NOT one engine.transaction(): on Postgres that would hold every
 * page/chunk row lock for the whole run (the batching exists to avoid that),
 * and a hang inside it would bank zero progress.
 */

import type { BrainEngine } from '../core/engine.ts';
import { getFtsLanguage, FTS_REINDEX_MARKER_KEY, pageSearchVectorTriggerFnSql, chunkSearchVectorTriggerFnSql } from '../core/fts-language.ts';
import { FUNCTION_SEARCH_PATH_HARDENING_SQL } from '../core/function-search-path.ts';
import { checkpointKey } from '../core/backfill-base.ts';
import { ensureFactsFtsIndex } from '../core/facts/fts-index.ts';
import { createProgress } from '../core/progress.ts';
import { backfillChunkVectors, backfillPageVectors } from '../core/search-vector-backfill.ts';
import { getCliOptions, cliOptsToProgressOptions } from '../core/cli-options.ts';

export interface ReindexSearchVectorOpts {
  dryRun?: boolean;
  json?: boolean;
}

export interface ReindexSearchVectorResult {
  status: 'ok' | 'dry_run';
  language: string;
  pagesUpdated: number;
  chunksUpdated: number;
  triggersRecreated: number;
  durationMs: number;
}

/** Checkpoint names (→ `backfill.<name>.last_id`), one per backfilled table. */
const CHECKPOINT_NAME = { pages: 'fts_pages', content_chunks: 'fts_content_chunks' } as const;

/**
 * Programmatic entrypoint — takes a typed opts object. Used by tests and
 * future internal callers. The CLI wrapper is `runReindexSearchVectorCli`
 * defined at the bottom of this file.
 */
export async function runReindexSearchVector(
  engine: BrainEngine,
  opts: ReindexSearchVectorOpts
): Promise<ReindexSearchVectorResult> {
  const lang = getFtsLanguage();
  const startedAt = Date.now();

  // Inventory: how many rows will the backfill touch?
  const { pages: pagesCount, chunks: chunksCount } = await engine.countSearchVectorRows();

  if (opts.dryRun) {
    const result: ReindexSearchVectorResult = {
      status: 'dry_run',
      language: lang,
      pagesUpdated: pagesCount,
      chunksUpdated: chunksCount,
      triggersRecreated: 0,
      durationMs: Date.now() - startedAt,
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`[dry-run] Would recreate 2 trigger functions with language='${lang}'`);
      console.log(`[dry-run] Would backfill ${pagesCount} pages + ${chunksCount} chunks and rebuild the facts keyword index`);
      console.log(`[dry-run] Skipping all DB writes. Run gbrain reindex-search-vector to apply.`);
    }
    return result;
  }

  // Trigger bodies come from the shared builders (fts-language.ts), the same
  // text the fts-cjk-boundary migration applies. gbrain_fts_input(), which
  // they call, exists on every brain: the schema blob and that migration
  // create it before any command runs.
  const recreatePagesFn = pageSearchVectorTriggerFnSql(lang);
  const recreateChunksFn = chunkSearchVectorTriggerFnSql(lang);

  // #4795: marker first (see the docblock). A prior run interrupted on the
  // SAME language resumes from its checkpoints; any other state starts over.
  const inProgress = await engine.getConfig(FTS_REINDEX_MARKER_KEY);
  if (inProgress === lang) {
    console.error(`Resuming interrupted reindex to language='${lang}' from the saved checkpoint.`);
  } else {
    await engine.unsetConfig(checkpointKey(CHECKPOINT_NAME.pages));
    await engine.unsetConfig(checkpointKey(CHECKPOINT_NAME.content_chunks));
  }
  await engine.setConfig(FTS_REINDEX_MARKER_KEY, lang);

  try {
    await engine.executeRaw(recreatePagesFn);
  } catch (err) {
    // Nothing landed (e.g. no CREATE FUNCTION privilege): put the marker back
    // the way THIS run found it. Absent before → clear it, so doctor doesn't
    // report a permanent fts_reindex_incomplete whose suggested fix re-fails.
    // Set before (a prior run was interrupted) → the index is still split, so
    // restore the prior value; clearing it would hide a real incomplete
    // reindex. Once the pages trigger has flipped, the marker MUST stay.
    await (inProgress === null
      ? engine.unsetConfig(FTS_REINDEX_MARKER_KEY)
      : engine.setConfig(FTS_REINDEX_MARKER_KEY, inProgress)
    ).catch(() => {});
    throw err;
  }
  await engine.executeRaw(recreateChunksFn);
  // CREATE OR REPLACE reset both functions' search_path; pg_temp goes back last (#7632, function-search-path.ts).
  await engine.executeRaw(FUNCTION_SEARCH_PATH_HARDENING_SQL);

  const progress = createProgress(cliOptsToProgressOptions(getCliOptions()));

  // Backfill: pages through the seal's expression over the sanitized
  // timeline; content_chunks gets a direct vector compute since the column
  // itself is what we want.
  progress.start('reindex_search_vector.pages', pagesCount);
  await backfillPageVectors(engine, { lang, checkpoint: CHECKPOINT_NAME.pages, tick: n => progress.tick(n) });
  progress.finish();

  progress.start('reindex_search_vector.chunks', chunksCount);
  await backfillChunkVectors(engine, { lang, checkpoint: CHECKPOINT_NAME.content_chunks, tick: n => progress.tick(n) });
  progress.finish();

  // The facts keyword index is an expression index under a literal language: build the new one beside it and swap (no row rewrite, no gap).
  await ensureFactsFtsIndex(engine, { lang, version: 0, notice: line => process.stderr.write(line) });

  // Both backfills returned: the index is whole again under `lang`.
  await engine.unsetConfig(checkpointKey(CHECKPOINT_NAME.pages));
  await engine.unsetConfig(checkpointKey(CHECKPOINT_NAME.content_chunks));
  await engine.unsetConfig(FTS_REINDEX_MARKER_KEY);

  const result: ReindexSearchVectorResult = {
    status: 'ok',
    language: lang,
    pagesUpdated: pagesCount,
    chunksUpdated: chunksCount,
    triggersRecreated: 2,
    durationMs: Date.now() - startedAt,
  };

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`✅ Recreated 2 trigger functions with language='${lang}'`);
    console.log(`✅ Backfilled ${pagesCount} pages + ${chunksCount} chunks and rebuilt the facts keyword index (${result.durationMs}ms)`);
  }

  return result;
}

/**
 * CLI entrypoint. Parses argv flags and dispatches to runReindexSearchVector.
 * --yes/-y stay accepted for scripts written when the command asked first.
 */
export async function runReindexSearchVectorCli(
  engine: BrainEngine,
  args: string[]
): Promise<void> {
  const dryRun = args.includes('--dry-run');
  const json = args.includes('--json');

  await runReindexSearchVector(engine, { dryRun, json });
}
