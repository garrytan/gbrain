/**
 * gbrain sources harden / pull / unharden — brain-repo git durability (v0.42.44).
 *
 *   gbrain sources harden   <id|--all> [--pat-file <p>] [--branch <b>]
 *                                      [--no-cron] [--no-verify] [--dry-run] [--json]
 *   gbrain sources pull     <id> | --path <dir> [--branch <b>]
 *   gbrain sources unharden <id> [--dry-run] [--json]
 *
 * `harden`/`unharden` write executables, an OS cron, and a credential helper on
 * the host → CLI-only (never MCP). `pull --path` is DB-free (the cron's entry):
 * cli.ts dispatches it BEFORE connectEngine so a live PGLite session keeps its
 * single-writer lock.
 */

import type { BrainEngine } from '../core/engine.ts';
import {
  hardenBrainRepo, unhardenBrainRepo, acceptPat,
  type DurabilityReport,
} from '../core/brain-repo-durability.ts';
import { checkedOutBranch, publishedBranch } from '../core/workspace-push.ts';
import { divergenceSafePull, detectDefaultBranch, isInsideGitRepo, pullStrategyOf, type PullStrategy } from '../core/git-remote.ts';
import { loadAllSources, parseSourceConfig } from '../core/sources-load.ts';
import { formatBackup, type BackupStillOn } from '../core/backup-still-on.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { invalidateBackupStatus } from '../core/backup/status-file.ts';
import { existsSync } from 'fs';
import { join } from 'path';
import { FAILED_EXIT_CODE } from '../core/exit-codes.ts';
import { opError, type OperationError } from '../core/ops/contract.ts';
import { firstPositionalArg, hasExplicitDryRunOrPreviewFlag } from './dry-run-args.ts';

interface SourceRow { id: string; local_path: string | null; config: unknown; }

function flagVal(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i !== -1 && i + 1 < args.length) return args[i + 1];
  const pref = `${name}=`;
  const hit = args.find(a => a.startsWith(pref));
  return hit ? hit.slice(pref.length) : undefined;
}

function configHost(config: unknown): string | null {
  try {
    const url = (config as Record<string, unknown>)?.remote_url;
    if (typeof url === 'string' && url) return new URL(url).hostname;
  } catch { /* */ }
  return null;
}

const HARDEN_USAGE = 'gbrain sources harden <id|--all> [--pat-file <p>] [--branch <b>] [--no-cron] [--no-verify] [--dry-run] [--json]';

/** A3/D4: a missing source id is a caller mistake (exit 2): the usage, an example, and where the ids come from. */
function hardenUsageError(): OperationError {
  return opError('invalid_params', 'gbrain sources harden needs a source id or --all.',
    `Usage: ${HARDEN_USAGE}. Example: gbrain sources harden wiki --pat-file ~/.config/gbrain/pat --dry-run (\`gbrain sources list\` shows the ids).`);
}

async function loadSourceRows(engine: BrainEngine, id: string | undefined, all: boolean): Promise<SourceRow[]> {
  if (all) {
    // #3880: `--all` skips archived sources (v34 legacy fallback, house
    // style per pickSoleNonDefaultSource). Explicit <id> below stays
    // deliberate (recovery ops may target archived rows).
    try {
      return await engine.executeRaw<SourceRow>(
        `SELECT id, local_path, config FROM sources WHERE local_path IS NOT NULL AND archived IS NOT TRUE ORDER BY id`,
      );
    } catch {
      return engine.executeRaw<SourceRow>(`SELECT id, local_path, config FROM sources WHERE local_path IS NOT NULL ORDER BY id`);
    }
  }
  if (!id) throw hardenUsageError();
  return engine.executeRaw<SourceRow>(`SELECT id, local_path, config FROM sources WHERE id = $1`, [id]);
}

// ── harden ──────────────────────────────────────────────────────────────────

export async function runHarden(engine: BrainEngine, args: string[]): Promise<void> {
  const all = args.includes('--all');
  const id = all ? undefined : firstPositionalArg(args, new Set(['--pat-file', '--branch']));
  if (!all && !id) throw hardenUsageError();
  const json = args.includes('--json');
  const dryRun = hasExplicitDryRunOrPreviewFlag(args);
  const installCron = !args.includes('--no-cron');
  const verify = !args.includes('--no-verify');
  const branch = flagVal(args, '--branch');
  const patFile = flagVal(args, '--pat-file');

  const pat = acceptPat({ patFile });
  for (const w of pat?.warnings ?? []) console.error(`[gbrain] ${w}`);

  const rows = await loadSourceRows(engine, id, all);
  if (rows.length === 0) {
    console.error(all ? 'No sources with a local_path to harden.' : `Source "${id}" not found.`);
    process.exit(1);
  }

  // --all guard (codex): one PAT must not silently span multiple hosts/accounts.
  if (all && pat) {
    const hosts = new Set(rows.map(r => configHost(r.config)).filter(Boolean));
    if (hosts.size > 1) {
      console.error(`[gbrain] Refusing --all with one PAT across multiple hosts (${[...hosts].join(', ')}). Harden each source with its own --pat-file.`);
      process.exit(2);
    }
  }

  const reports: DurabilityReport[] = [];
  for (const row of rows) {
    // A source may be a SUBDIRECTORY of a git repo (the bootstrap workspace
    // registers brain/); the durability core resolves the root itself, so the
    // gate only needs "inside a repo", not ".git right here" [CX2-3].
    if (!row.local_path || !isInsideGitRepo(row.local_path)) {
      console.error(`[${row.id}] skipped — no local git repo at ${row.local_path ?? '(none)'}`);
      continue;
    }
    const report = await hardenBrainRepo({
      repoPath: row.local_path, sourceId: row.id, branch, pullStrategy: pullStrategyOf(parseSourceConfig(row.config)),
      pat: pat?.token, installCron, verify, dryRun,
      logger: json ? undefined : (l) => console.error(`  ${l}`),
    });
    reports.push(report);
    if (!json) renderReport(report);
  }

  if (json) console.log(JSON.stringify({ reports }, null, 2));

  // Fix-path invalidation: hardening changes the backup-coverage answer for
  // every touched repo — drop the cached verdict so the next check re-probes.
  if (!dryRun && reports.length > 0) invalidateBackupStatus();

  // Non-zero exit if any source needs attention, so cron/automation notices.
  // Route through setCliExitVerdict — a raw process.exitCode write is zeroed by
  // the owned-verdict flush-exit (#2084 / PGLite-Emscripten pollution defense).
  if (reports.some(r => r.needs_attention.length > 0)) setCliExitVerdict(FAILED_EXIT_CODE);
}

function renderReport(r: DurabilityReport): void {
  console.log(`\n[${r.source_id}] durability — ${r.repo_path} (branch ${r.branch})`);
  for (const s of r.steps) {
    const mark = s.status === 'ok' ? '✓' : s.status === 'fixed' ? '+' : s.status === 'skipped' ? '·' : '⚠';
    console.log(`  ${mark} ${s.step.padEnd(11)} ${s.detail}`);
  }
  if (r.needs_attention.length) {
    console.log(`  NEEDS ATTENTION:`);
    for (const n of r.needs_attention) console.log(`    - ${n}`);
  }
  console.log(`  clean against origin: ${r.clean_against_origin ? 'yes' : 'no'}`);
}

// ── pull (DB-free when --path is given) ─────────────────────────────────────

export async function runPull(engine: BrainEngine | null, args: string[]): Promise<void> {
  const dryRun = hasExplicitDryRunOrPreviewFlag(args);
  const path = flagVal(args, '--path');
  const branchFlag = flagVal(args, '--branch');

  let repoPath: string;
  let pullStrategy: PullStrategy = 'rebase';
  if (path) {
    repoPath = path;
  } else {
    const id = firstPositionalArg(args, new Set(['--path', '--branch']));
    if (!engine || !id) {
      console.error('Usage: gbrain sources pull <id> | --path <dir> [--branch <b>]');
      process.exit(2);
    }
    const rows = await engine.executeRaw<SourceRow>(`SELECT id, local_path, config FROM sources WHERE id = $1`, [id]);
    if (rows.length === 0 || !rows[0].local_path) {
      console.error(`Source "${id}" not found or has no local_path.`);
      process.exit(1);
    }
    repoPath = rows[0].local_path;
    pullStrategy = pullStrategyOf(parseSourceConfig(rows[0].config));
  }

  if (!isInsideGitRepo(repoPath)) {
    console.error(`[gbrain] not a git repo: ${repoPath}`);
    process.exit(1);
  }
  const on = checkedOutBranch(repoPath) ?? undefined, own = branchFlag || publishedBranch(repoPath), branch = typeof own === 'string' ? own : detectDefaultBranch(repoPath);
  if (dryRun) {
    console.log(`Would pull ${repoPath} (${branch}, strategy ${pullStrategy}). (dry-run; no side effects)`);
    return;
  }
  const outcome = divergenceSafePull(repoPath, branch, { strategy: pullStrategy, on });
  switch (outcome.status) {
    case 'up_to_date': console.log(`up to date (${branch})`); break;
    case 'advanced': console.log(`advanced ${outcome.from.slice(0, 7)}→${outcome.to.slice(0, 7)} (${branch})`); break;
    case 'skipped_dirty': console.log(`skipped — working tree dirty or another branch checked out (${branch})`); break;
    case 'skipped_busy': console.log(`skipped — another writer holds the commit lock (${branch})`); break;
    case 'blocked':
    case 'conflict_aborted':
      console.error(`[gbrain] ${outcome.detail}`);
      process.exit(FAILED_EXIT_CODE);
  }
}

// ── unharden ────────────────────────────────────────────────────────────────

export async function runUnharden(engine: BrainEngine, args: string[]): Promise<void> {
  const json = args.includes('--json');
  const say = (line: string) => (json ? console.error(line) : console.log(line));
  let backup: BackupStillOn | null = null;
  const dryRun = hasExplicitDryRunOrPreviewFlag(args);
  const id = firstPositionalArg(args);
  if (!id) {
    console.error('Usage: gbrain sources unharden <id> [--dry-run] [--json]');
    process.exit(2);
  }
  const rows = await engine.executeRaw<SourceRow>(`SELECT id, local_path, config FROM sources WHERE id = $1`, [id]);
  if (rows.length === 0) {
    console.error(`Source "${id}" not found.`);
    process.exit(1);
  }
  const steps = await unhardenBrainRepo({
    repoPath: rows[0].local_path ?? '',
    sourceId: rows[0].id,
    dryRun,
    knownSources: await loadAllSources(engine, { includeArchived: true }),
    onBackup: (b) => { backup = b; },
    logger: (l) => console.error(l),
  });
  if (backup) say(formatBackup(backup));
  for (const s of steps) {
    const mark = s.status === 'fixed' ? '+' : '·';
    say(`  ${mark} ${s.step}: ${s.detail}`);
  }
  if (dryRun) say('(dry-run; no side effects)');
  if (json) console.log(JSON.stringify({ source_id: id, dry_run: dryRun, steps, backup_still_on: backup }, null, 2));
}
