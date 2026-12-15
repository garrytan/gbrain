/**
 * v0.22.4 migration orchestrator — frontmatter-guard adoption.
 *
 * v0.22.4 ships a shared frontmatter validator (parseMarkdown(..., {validate:true})),
 * a doctor subcheck (frontmatter_integrity), a top-level `gbrain frontmatter`
 * CLI (validate / audit / install-hook), and a new `frontmatter-guard` skill.
 *
 * This migration is AUDIT-ONLY (per D5): it reads the user's brain pages,
 * writes a JSON report to ~/.gbrain/migrations/v0.22.4-audit.json, and emits
 * one entry per source-with-issues to ~/.gbrain/migrations/pending-host-work.jsonl.
 * It NEVER mutates brain content. The agent reads skills/migrations/v0.22.4.md
 * after upgrade and runs `gbrain frontmatter validate <source-path> --fix` with
 * explicit user consent. Missing frontmatter is not queued by default; plain
 * Markdown imports are valid, and generated frontmatter should add real signal
 * rather than blanket `type: note`.
 *
 * Phases (all idempotent):
 *   A. Schema   — no-op (no DB changes in v0.22.4).
 *   B. Audit    — scanBrainSources → write JSON report.
 *   C. Emit-todo — append pending-host-work.jsonl entry per source with errors.
 *   D. Record   — runner-owned ledger write.
 */

import { existsSync, mkdirSync, writeFileSync, readFileSync, appendFileSync } from 'fs';
import { join } from 'path';
import type { Migration, OrchestratorOpts, OrchestratorResult, OrchestratorPhaseResult } from './types.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { loadConfig, gbrainPath } from '../../core/config.ts';
import { connectMigrationEngine } from './run-engine.ts';
import { scanBrainSources, type AuditReport } from '../../core/brain-writer.ts';
import { RUST_FRESH_STEP_REASONS, rustFreshStepHeldHere } from './rust-fresh-skip.ts';

/** Test-only injection point for the audit phase. When set, phaseBAudit uses
 *  this engine instead of loading config + creating a fresh one. Mirrors the
 *  repair-jsonb pattern. Reset to null in afterAll. */
let testEngineOverride: BrainEngine | null = null;
export function __setTestEngineOverride(engine: BrainEngine | null): void {
  testEngineOverride = engine;
}

function migrationsDir(): string { return gbrainPath('migrations'); }
function auditReportPath(): string { return join(migrationsDir(), 'v0.22.4-audit.json'); }
function pendingHostWorkPath(): string { return join(migrationsDir(), 'pending-host-work.jsonl'); }

interface PendingHostWorkEntry {
  migration: string;
  ts: string;
  skill: string;
  reason: string;
  source_id: string;
  source_path: string;
  command: string;
}

// ── Phase A — Schema (no-op) ───────────────────────────────

function phaseASchema(opts: OrchestratorOpts): OrchestratorPhaseResult {
  if (opts.dryRun) return { name: 'schema', status: 'skipped', detail: 'dry-run' };
  return { name: 'schema', status: 'complete', detail: 'no schema changes in v0.22.4' };
}

// ── Phase B — Audit ────────────────────────────────────────

async function phaseBAudit(opts: OrchestratorOpts): Promise<{ phase: OrchestratorPhaseResult; report: AuditReport | null }> {
  if (opts.dryRun) return { phase: { name: 'audit', status: 'skipped', detail: 'dry-run' }, report: null };
  try {
    let report: AuditReport;
    if (testEngineOverride) {
      // Test injection path: caller manages engine lifecycle.
      report = await scanBrainSources(testEngineOverride);
    } else {
      const config = loadConfig();
      if (!config) {
        // No brain configured (fresh dev install or test environment). The
        // migration audit needs a real brain to walk; treat this as a clean
        // skip rather than a failure so apply-migrations doesn't break.
        return {
          phase: { name: 'audit', status: 'skipped', detail: 'no_brain_configured' },
          report: null,
        };
      }
      const { engine, close } = await connectMigrationEngine(config);
      try {
        // A new Rust brain: read the sources through the store's typed list, since the scan's raw-SQL read does not run there.
        if (rustFreshStepHeldHere('0.22.4:audit') && (await engine.listLocalPathSources()).every(s => s.archived)) {
          return { phase: { name: 'audit', status: 'skipped', reason: RUST_FRESH_STEP_REASONS['0.22.4:audit'],
            detail: 'no_sources_registered (no source has a local path on this new Rust brain)' }, report: null };
        }
        report = await scanBrainSources(engine);
      } finally {
        await close();
      }
    }
    if (report.per_source.length === 0) {
      // No sources registered — fresh install or dev-only install. Skip
      // cleanly; the orchestrator should report success.
      return {
        phase: { name: 'audit', status: 'skipped', detail: 'no_sources_registered' },
        report,
      };
    }
    mkdirSync(migrationsDir(), { recursive: true });
    writeFileSync(auditReportPath(), JSON.stringify(report, null, 2));
    return {
      phase: {
        name: 'audit',
        status: 'complete',
        detail: `${report.total} issue(s) across ${report.per_source.length} source(s); report at ${auditReportPath()}`,
      },
      report,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { phase: { name: 'audit', status: 'failed', detail: msg }, report: null };
  }
}

// ── Phase C — Emit pending-host-work entries ──────────────

function existingEntriesForVersion(version: string): Set<string> {
  const out = new Set<string>();
  const p = pendingHostWorkPath();
  if (!existsSync(p)) return out;
  try {
    const raw = readFileSync(p, 'utf8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as PendingHostWorkEntry;
        if (obj.migration === version && obj.source_id) {
          out.add(obj.source_id);
        }
      } catch { /* skip malformed */ }
    }
  } catch { /* read error */ }
  return out;
}

function phaseCEmitTodo(opts: OrchestratorOpts, report: AuditReport | null): OrchestratorPhaseResult {
  if (opts.dryRun) return { name: 'emit-todo', status: 'skipped', detail: 'dry-run' };
  if (!report) return { name: 'emit-todo', status: 'skipped', detail: 'no report' };

  const sourcesWithIssues = report.per_source.filter(s => s.total > 0);
  if (sourcesWithIssues.length === 0) {
    return { name: 'emit-todo', status: 'complete', detail: 'no issues; nothing to queue' };
  }

  try {
    mkdirSync(migrationsDir(), { recursive: true });
    const already = existingEntriesForVersion('0.22.4');
    let added = 0;
    for (const src of sourcesWithIssues) {
      if (already.has(src.source_id)) continue;
      const entry: PendingHostWorkEntry = {
        migration: '0.22.4',
        ts: new Date().toISOString(),
        skill: 'skills/migrations/v0.22.4.md',
        reason: `${src.total} frontmatter issue(s) in source ${src.source_id}`,
        source_id: src.source_id,
        source_path: src.source_path,
        command: `gbrain frontmatter validate ${src.source_path} --fix`,
      };
      appendFileSync(pendingHostWorkPath(), JSON.stringify(entry) + '\n');
      added++;
    }
    return {
      name: 'emit-todo',
      status: 'complete',
      detail: `appended ${added} entr${added === 1 ? 'y' : 'ies'} to ${pendingHostWorkPath()}`,
    };
  } catch (e) {
    return { name: 'emit-todo', status: 'failed', detail: e instanceof Error ? e.message : String(e) };
  }
}

// ── Orchestrator ────────────────────────────────────────────

async function orchestrator(opts: OrchestratorOpts): Promise<OrchestratorResult> {
  console.log('');
  console.log('=== v0.22.4 — frontmatter-guard adoption ===');
  if (opts.dryRun) console.log('  (dry-run; no side effects)');
  console.log('');

  const phases: OrchestratorPhaseResult[] = [];

  phases.push(phaseASchema(opts));

  const { phase: bPhase, report } = await phaseBAudit(opts);
  phases.push(bPhase);
  if (bPhase.status === 'failed') {
    return { version: '0.22.4', status: 'partial', phases };
  }

  phases.push(phaseCEmitTodo(opts, report));

  const overallStatus: 'complete' | 'partial' | 'failed' =
    phases.some(p => p.status === 'failed') ? 'partial' : 'complete';

  return {
    version: '0.22.4',
    status: overallStatus,
    phases,
    pending_host_work: report?.per_source.filter(s => s.total > 0).length ?? 0,
  };
}

export const v0_22_4: Migration = {
  version: '0.22.4',
  featurePitch: {
    headline: 'Frontmatter-guard ships — broken brain pages can\'t hide',
    // Getter: paths follow GBRAIN_HOME at print time, not module load.
    get description() {
      return (
        'gbrain v0.22.4 adds end-to-end frontmatter validation: a `gbrain frontmatter` CLI ' +
        '(validate / audit / install-hook), a `frontmatter_integrity` doctor subcheck, a ' +
        'pre-commit hook helper, and a new frontmatter-guard skill. The migration is audit-only ' +
        '(it never mutates your brain) — it scans every registered source, writes a per-source ' +
        `report to ${auditReportPath()}, and queues a TODO with the exact fix ` +
        'command for malformed frontmatter only. Missing frontmatter is treated as optional metadata ' +
        'coverage for broad document sources. Run `gbrain frontmatter validate <source-path> --fix` ' +
        `to repair (creates centralized backups under ${gbrainPath('backups', 'frontmatter')}). Ships frontmatter-guard.`
      );
    },
  },
  orchestrator,
  sharesRunEngine: true,
};

/** Exported for unit tests. */
export const __testing = {
  phaseASchema,
  phaseBAudit,
  phaseCEmitTodo,
  auditReportPath,
  pendingHostWorkPath,
};
