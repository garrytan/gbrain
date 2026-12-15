/**
 * Queue and asset health: queue health, subagent capability, facts health, the opt-in index audit, image assets and OCR.
 *
 * Doctor registry entry module (refactor wave 1, W4 doctor). Each run*(ctx)
 * function holds one block of the former `buildChecks` body, moved
 * verbatim; the check order and the check-name categories are owned by
 * src/commands/doctor/registry.ts and src/core/doctor-categories.ts.
 */

import { startHeartbeat } from '../../../core/progress.ts';
import { computeQueueHealthCheck } from './queue-jobs.ts';
import { checkSubagentCapability } from './search-eval.ts';
import { checkSubagentRunnerMigration } from './subagent-migration.ts';
import type { Check } from '../../doctor.ts';
import { connectedEngine, type DoctorContext, type DoctorEntry } from '../context.ts';

async function runQueueHealth(ctx: DoctorContext): Promise<Check[]> {
  const { progress } = ctx;
  const engine = connectedEngine(ctx);
  const checks: Check[] = [];
  const want = (name: string) => !ctx.only || ctx.only.has(name);

  if (want('queue_health')) {
    progress.heartbeat('queue_health');
    const queueHealthHb = startHeartbeat(progress, 'scanning queue health…');
    try {
      checks.push(await computeQueueHealthCheck(engine));
    } finally {
      queueHealthHb();
    }
  }

  // 11.4 subagent_capability (v0.38 — D7; was subagent_provider in v0.31.12). Surfaces a
  // warn when models.tier.subagent or models.default points at a non-Anthropic
  // provider. Layers 1 (queue.ts submit-time) and 2 (handler runtime) also
  // enforce; this is the surfacing layer so users see the config drift before
  // a job is submitted.
  if (want('subagent_capability')) {
    progress.heartbeat('subagent_capability');
    checks.push(await checkSubagentCapability(engine));
  }

  // 11.4b subagent_runner_migration (GST-6681 Stage 1). Read-only inventory of
  // nonterminal public subagent jobs, markdown subagent plugins, and live
  // agent-scoped OAuth clients before public AI runner retirement.
  if (want('subagent_runner_migration')) {
    progress.heartbeat('subagent_runner_migration');
    checks.push(await checkSubagentRunnerMigration(engine));
  }

  // 11.5 facts_health (v0.31 hot memory). Surfaces per-source counters so
  // operators can see the extraction pipeline's pulse without raw SQL.
  // Lightweight: one COUNT-with-filters query + a top-5 aggregate. Only
  // runs when the facts table exists (post-v40 brains); pre-v40 the
  // probe is a no-op.
  if (want('facts_health')) {
    progress.heartbeat('facts_health');
    try {
      const factsExists = await engine.executeRaw<{ exists: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'facts') AS exists`,
      );
      if (factsExists[0]?.exists) {
        const health = await engine.getFactsHealth('default');
        const status: 'ok' | 'warn' = health.total_active >= 0 ? 'ok' : 'warn';
        const top = health.top_entities
          .slice(0, 3)
          .map(t => `${t.entity_slug}:${t.count}`)
          .join(', ') || '—';
        // #5831: atom pages are no longer a fact source; name what earlier extraction left behind.
        // Fenced rows name their page in source_markdown_slug; DB-only rows lead their context with it.
        const [atoms] = await engine.executeRaw<{ n: number }>(
          `SELECT count(*)::int AS n FROM facts
            WHERE expired_at IS NULL AND (source_markdown_slug LIKE 'atoms/%' OR context LIKE 'atoms/%')`);
        const atomFacts = Number(atoms?.n ?? 0);
        checks.push({
          name: 'facts_health',
          status,
          message:
            `facts_health(default): ${health.total_active} active, ` +
            `${health.total_today} today, ${health.total_week} this week, ` +
            `${health.total_consolidated} consolidated, ` +
            `top entities ${top}` +
            (atomFacts > 0 ? `; ${atomFacts} active fact(s) came from atom pages, which are no longer extracted (they stay searchable; ones without an entity are not counted as pending consolidation)` : ''),
        });
      } else {
        checks.push({
          name: 'facts_health',
          status: 'ok',
          message: 'facts table not present (pre-v0.31 brain or migration pending)',
        });
      }
    } catch (e) {
      checks.push({
        name: 'facts_health',
        status: 'warn',
        message: `facts_health probe failed: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  }
  return checks;
}

export const queueHealthEntry: DoctorEntry = {
  name: 'queue_health',
  emits: ['queue_health', 'subagent_capability', 'subagent_runner_migration', 'facts_health'],
  tier: 'quick',
  run: runQueueHealth,
};

async function runIndexAudit(ctx: DoctorContext): Promise<Check[]> {
  const { args, progress } = ctx;
  const engine = connectedEngine(ctx);
  const checks: Check[] = [];

  // 12. Index audit (opt-in via --index-audit). v0.13.1 follow-up to #170.
  // Reports indexes with zero recorded scans on Postgres. Informational only;
  // we DO NOT auto-drop. On #170's brain, idx_pages_frontmatter and
  // idx_pages_trgm showed 0 scans — the suggestion there is "consider
  // investigating on YOUR brain," not "drop these globally." Zero scans on a
  // fresh install is also normal (nothing has queried yet); the real signal
  // is zero scans on a long-running active brain.
  if (args.includes('--index-audit')) {
    progress.heartbeat('index_audit');
    if (engine.kind === 'pglite') {
      checks.push({
        name: 'index_audit',
        status: 'ok',
        message: 'Skipped (PGLite — pg_stat_user_indexes is a Postgres extension)',
      });
    } else {
      try {
        // #9966/#10413/#10510/#10512: separate PostgreSQL index health (invalid or unready
        // live public indexes, including partitioned parents without pg_stat_user_indexes rows)
        // from workload usage (healthy zero-scan plain indexes). Unusable indexes sort first so
        // the 20-name display limit never buries a failed build behind larger unread indexes.
        const rows = await engine.executeRaw<{
          name: string;
          size: string | null;
          unusable: boolean;
          zero_scan_count: number;
          unusable_count: number;
        }>(`
          WITH candidates AS (
            SELECT idx.relname AS name, pg_relation_size(i.indexrelid) AS bytes,
                   NOT (i.indisvalid AND i.indisready) AS unusable
              FROM pg_catalog.pg_index i
              JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
              JOIN pg_catalog.pg_namespace ns ON ns.oid = idx.relnamespace
              LEFT JOIN pg_catalog.pg_stat_user_indexes s ON s.indexrelid = i.indexrelid
             WHERE ns.nspname = 'public' AND i.indislive
               AND (NOT (i.indisvalid AND i.indisready)
                 OR (s.idx_scan = 0 AND NOT (i.indisprimary OR i.indisunique)))
          )
          SELECT name, pg_size_pretty(bytes) AS size, unusable,
                 (count(*) FILTER (WHERE NOT unusable) OVER ())::int AS zero_scan_count,
                 (count(*) FILTER (WHERE unusable) OVER ())::int AS unusable_count
            FROM candidates
           ORDER BY unusable DESC, bytes DESC NULLS LAST, name
           LIMIT 20
        `);
        const zeroScanCount = Number(rows[0]?.zero_scan_count ?? 0);
        const unusableCount = Number(rows[0]?.unusable_count ?? 0);
        const formatSample = (wantUnusable: boolean) => {
          const listed = rows
            .filter((row) => row.unusable === wantUnusable)
            .map((row) => (row.size ? `${row.name}(${row.size})` : row.name));
          return listed.length ? ` Sample: ${listed.join(', ')}.` : '';
        };
        const messages = [
          unusableCount > 0
            ? `${unusableCount} invalid or unready public index(es).${formatSample(true)} Check for in-progress index builds before repairing.`
            : 'No invalid or unready public indexes.',
        ];
        if (zeroScanCount > 0) {
          messages.push(
            `${zeroScanCount} healthy zero-scan index(es), workload advisory.${formatSample(false)} ` +
            'Confirm usage on your workload before dropping any index.',
          );
        }
        checks.push({
          name: 'index_audit',
          status: unusableCount > 0 ? 'warn' : 'ok',
          details: {
            exact: zeroScanCount + unusableCount === rows.length,
            zero_scan_count: zeroScanCount,
            unusable_count: unusableCount,
          },
          message: messages.join(' '),
        });
      } catch (e) { // capability-refusal-ok: an opt-in audit reports any failed read, a refusal included, as a warn naming it
        const msg = e instanceof Error ? e.message : String(e);
        checks.push({ name: 'index_audit', status: 'warn', message: `Index audit failed: ${msg}` });
      }
    }
  }
  return checks;
}

export const indexAuditEntry: DoctorEntry = {
  name: 'index_audit',
  emits: ['index_audit'],
  run: runIndexAudit,
};

async function runImageAssets(ctx: DoctorContext): Promise<Check[]> {
  const { progress } = ctx;
  const engine = connectedEngine(ctx);
  const checks: Check[] = [];

  // v0.27.1: image_assets — vanished images (files row exists but file
  // missing on disk). Cherry-4b. Engine-agnostic; uses listFilesForPage's
  // sibling SQL via raw query for cross-engine compatibility.
  if (engine) {
    progress.heartbeat('image_assets');
    try {
      const rows = await engine.executeRaw<{ storage_path: string; source_local_path: string | null; page_source_path: string | null; metadata: unknown }>(
        `SELECT f.storage_path, f.metadata, s.local_path AS source_local_path, p.source_path AS page_source_path FROM files f
           LEFT JOIN sources s ON s.id = COALESCE(f.source_id, 'default') LEFT JOIN pages p ON p.id = f.page_id
          WHERE f.mime_type LIKE 'image/%' ORDER BY f.id LIMIT 1000`
      );
      let vanished = 0;
      let foreign = 0;
      let remote = 0;
      let unrooted = 0;
      let caseOnly = 0;
      const vanishedPaths: string[] = [];
      const ambiguousPaths: string[] = [];
      const fs = await import('node:fs');
      const { join } = await import('node:path');
      const { resolveImageAssetPath, imageAssetStorageLane } = await import('../../doctor-asset-paths.ts');
      const { resolveRecordedImageFile } = await import('../../../core/image-asset-resolver.ts');
      const listings = new Map<string, string[] | null>();
      // storage_path is repo-relative for sync-ingested assets. Prefer the
      // owning source's root; sync.repo_path is only a legacy fallback, and a
      // row with neither is not checkable here (never joined onto the cwd).
      const repoRoot = await engine.getConfig('sync.repo_path');
      for (const r of rows) {
        // #4910: an explicit non-git lane (supabase/s3/local backend) means
        // storage_path is a bucket key, never a source-relative file. Only
        // `gbrain files verify` can probe those; unmarked rows keep the stat.
        if (imageAssetStorageLane(r.metadata) === 'backend') { remote++; continue; }
        const root = r.source_local_path ?? repoRoot;
        if (!root) { unrooted++; continue; }
        // #1835: Windows drive paths (D:/…) translate to the WSL automount
        // (/mnt/d/…) under WSL, and are SKIPPED (not "missing") on hosts
        // where they cannot exist (macOS / plain Linux) — never joined onto
        // repoRoot, which produced a false "restore from git" WARN.
        const resolved = resolveImageAssetPath(r.storage_path, root, root);
        if (resolved.abs === null) {
          foreign++;
          continue;
        }
        // #6543 D3: a relative path resolves through the shared case-insensitive resolver (exact first; the page's
        // recorded source_path is a second candidate); an absolute or translated path is stat'ed as it is.
        if (resolved.abs !== join(root, r.storage_path)) {
          try { fs.statSync(resolved.abs); } catch { vanished++; if (vanishedPaths.length < 5) vanishedPaths.push(r.storage_path); }
          continue;
        }
        const located = resolveRecordedImageFile(root, [r.storage_path, r.page_source_path], listings);
        if (located.status === 'found') { if (located.caseMismatch) caseOnly++; continue; }
        if (located.status === 'ambiguous') { if (ambiguousPaths.length < 5) ambiguousPaths.push(`${r.storage_path} (${located.matches.join(' | ')})`); continue; }
        vanished++;
        if (vanishedPaths.length < 5) vanishedPaths.push(r.storage_path);
      }
      const ambiguous = ambiguousPaths.length;
      const checked = rows.length - foreign - remote - unrooted;
      const foreignNote = (foreign > 0
        ? ` (${foreign} Windows-drive path(s) skipped — not resolvable on this platform)`
        : '') + (remote > 0
        ? ` (${remote} storage-backend object(s) not checked locally — run \`gbrain files verify\`)`
        : '') + (unrooted > 0
        ? ` (${unrooted} image(s) not checkable here: their source has no local path)`
        : '') + (caseOnly > 0
        ? ` (${caseOnly} found under a different letter case than recorded)`
        : '') + (rows.length === 1000 ? ' (the first 1000 image rows by id were checked)' : '');
      if (rows.length === 0) {
        checks.push({ name: 'image_assets', status: 'ok', message: 'No image assets indexed yet' });
      } else if (checked === 0) {
        checks.push({ name: 'image_assets', status: 'ok', message: `No local image assets to check${foreignNote}` });
      } else if (vanished === 0 && ambiguous === 0) {
        checks.push({ name: 'image_assets', status: 'ok', message: `${checked} image(s) all present on disk${foreignNote}` });
      } else {
        checks.push({
          name: 'image_assets',
          status: 'warn',
          message: (vanished > 0 ? `${vanished} of ${checked} image(s) missing from disk (e.g. ${vanishedPaths.join(', ')}). ` : '')
            + (ambiguous > 0 ? `${ambiguous} image path(s) are ambiguous: more than one file matches when letter case is ignored (${ambiguousPaths.join(', ')}); rename one so the recorded path names a single file. ` : '')
            + `${foreignNote.trim()}${foreignNote ? ' ' : ''}Fix: restore missing files from git, or delete the pages whose file is gone.`,
        });
      }
    } catch {
      // Pre-v36 brains may not have the files table on PGLite — quiet skip.
    }

    // v0.27.1 Eng-1B: ocr_health — counters incremented by importImageFile.
    // Warns when OCR is opted-in (attempted > 0) but never succeeds.
    progress.heartbeat('ocr_health');
    try {
      const attempted = parseInt((await engine.getConfig('ocr_attempted')) ?? '0', 10);
      const succeeded = parseInt((await engine.getConfig('ocr_succeeded')) ?? '0', 10);
      const failedNoKey = parseInt((await engine.getConfig('ocr_failed_no_key')) ?? '0', 10);
      const failedOther = parseInt((await engine.getConfig('ocr_failed_other')) ?? '0', 10);
      // #3973: images skipped by the per-run OCR budget cap (maybeOcr).
      const skippedBudget = parseInt((await engine.getConfig('ocr_skipped_budget')) ?? '0', 10);
      if (attempted === 0 && skippedBudget === 0) {
        checks.push({ name: 'ocr_health', status: 'ok', message: 'OCR not in use (or no images ingested with OCR opt-in)' });
      } else if (succeeded === 0 && (failedNoKey > 0 || failedOther > 0)) {
        const reasons: string[] = [];
        if (failedNoKey > 0) reasons.push(`${failedNoKey} no-key`);
        if (failedOther > 0) reasons.push(`${failedOther} other`);
        checks.push({
          name: 'ocr_health',
          status: 'warn',
          message: `OCR is opted-in but no calls succeeded (${attempted} attempted, ${reasons.join(', ')}). ` +
                   `Fix: verify OPENAI_API_KEY is set, or set embedding_image_ocr=false to disable.`,
        });
      } else if (skippedBudget > 0) {
        checks.push({
          name: 'ocr_health',
          status: 'warn',
          message: `OCR budget cap skipped ${skippedBudget} image(s) (${succeeded}/${attempted} attempted calls succeeded). ` +
                   `Fix: raise embedding_image_ocr_max_images / embedding_image_ocr_max_usd and re-import, or ignore if the cap is intentional.`,
        });
      } else {
        checks.push({
          name: 'ocr_health',
          status: 'ok',
          message: `OCR healthy (${succeeded}/${attempted} succeeded; ${failedNoKey} no-key, ${failedOther} other failures)`,
        });
      }
    } catch { /* config table missing on a very old brain — skip */ }
  }
  return checks;
}

export const imageAssetsEntry: DoctorEntry = {
  name: 'image_assets',
  emits: ['image_assets', 'ocr_health'],
  run: runImageAssets,
};
