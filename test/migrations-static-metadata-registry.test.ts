/**
 * Consolidated static migration metadata, DDL shape, dry-run contract, and
 * error-type registry tests (Stage 1 consolidation of purely static
 * migration-*.test.ts / migrations-*.test.ts files — zero DB boots, zero
 * behavioral upgrade/rollback tests moved here).
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { migrations, getMigration, compareVersions } from '../src/commands/migrations/index.ts';
import { v0_12_0 } from '../src/commands/migrations/v0_12_0.ts';
import { v0_12_2 } from '../src/commands/migrations/v0_12_2.ts';
import { v0_13_0 } from '../src/commands/migrations/v0_13_0.ts';
import { __testing as v0_16_0Testing } from '../src/commands/migrations/v0_16_0.ts';
import { v0_21_0 } from '../src/commands/migrations/v0_21_0.ts';
import {
  isMigrationIdempotent,
  LATEST_VERSION,
  MigrationDriftError,
  MigrationRetryExhausted,
  MIGRATIONS,
} from '../src/core/migrate.ts';
import { SCHEMA_SQL } from '../src/core/schema-embedded.generated.ts';
import { PGLITE_SCHEMA_SQL } from '../src/core/pglite-schema.ts';

const REPO_ROOT = join(import.meta.dir, '..');

describe('migration registry', () => {
  test('exports a non-empty migrations array', () => {
    expect(migrations.length).toBeGreaterThan(0);
  });

  test('every migration has version + featurePitch.headline + orchestrator', () => {
    for (const m of migrations) {
      expect(typeof m.version).toBe('string');
      expect(m.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(typeof m.featurePitch.headline).toBe('string');
      expect(m.featurePitch.headline.length).toBeGreaterThan(0);
      expect(typeof m.orchestrator).toBe('function');
    }
  });

  test('migrations are in ascending semver order', () => {
    for (let i = 1; i < migrations.length; i++) {
      expect(compareVersions(migrations[i].version, migrations[i - 1].version)).toBe(1);
    }
  });

  test('v0.11.0 is present', () => {
    const m = getMigration('0.11.0');
    expect(m).not.toBeNull();
    expect(m!.featurePitch.headline).toContain('Minions');
  });

  test('getMigration returns null for unknown versions', () => {
    expect(getMigration('99.99.99')).toBeNull();
    expect(getMigration('')).toBeNull();
  });
});

describe('compareVersions', () => {
  test('equal versions return 0', () => {
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
  });

  test('newer returns 1', () => {
    expect(compareVersions('1.2.4', '1.2.3')).toBe(1);
    expect(compareVersions('1.3.0', '1.2.9')).toBe(1);
    expect(compareVersions('2.0.0', '1.99.99')).toBe(1);
  });

  test('older returns -1', () => {
    expect(compareVersions('1.2.2', '1.2.3')).toBe(-1);
    expect(compareVersions('0.11.0', '0.11.1')).toBe(-1);
    expect(compareVersions('0.11.0', '0.12.0')).toBe(-1);
  });

  test('handles single-digit versions', () => {
    expect(compareVersions('9.0.0', '10.0.0')).toBe(-1);
  });
});

describe('v0.12.0 — Knowledge Graph auto-wire migration', () => {
  test('registered in the TS migration registry', () => {
    const versions = migrations.map(m => m.version);
    expect(versions).toContain('0.12.0');
    const m = getMigration('0.12.0');
    expect(m).not.toBeNull();
    expect(m!.featurePitch.headline).toContain('Knowledge Graph');
    expect(typeof m!.orchestrator).toBe('function');
  });

  test('feature pitch includes the headline benchmark numbers', () => {
    const desc = v0_12_0.featurePitch.description ?? '';
    expect(desc).toContain('Recall@5 83% → 95%');
    expect(desc).toContain('Precision@5 39% → 45%');
    expect(desc).toContain('86.6%');
    expect(desc).toContain('57.8%');
  });

  test('dry-run skips all side-effect phases', async () => {
    const result = await v0_12_0.orchestrator({
      yes: true,
      dryRun: true,
      noAutopilotInstall: true,
    });
    expect(result.version).toBe('0.12.0');
    const skipped = result.phases.filter(p => p.status === 'skipped');
    expect(skipped.length).toBeGreaterThanOrEqual(3);
    for (const p of skipped) {
      expect(p.detail).toContain('dry-run');
    }
  });

  test('skill migration markdown exists at the expected path', () => {
    const path = join(REPO_ROOT, 'skills/migrations/v0.12.0.md');
    expect(existsSync(path)).toBe(true);
    const content = readFileSync(path, 'utf-8');
    expect(content).toContain('feature_pitch:');
    expect(content).toContain('Knowledge Graph');
    expect(content).toContain('gbrain extract links --source db');
    expect(content).toContain('gbrain extract timeline --source db');
  });
});

describe('v0.12.2 — JSONB double-encode repair migration', () => {
  test('registered in the TS migration registry', () => {
    const versions = migrations.map(m => m.version);
    expect(versions).toContain('0.12.2');
    const m = getMigration('0.12.2');
    expect(m).not.toBeNull();
    expect(m!.featurePitch.headline).toContain('JSONB');
    expect(typeof m!.orchestrator).toBe('function');
  });

  test('feature pitch lists the affected columns and the recovery path', () => {
    const desc = v0_12_2.featurePitch.description ?? '';
    expect(desc).toContain('pages.frontmatter');
    expect(desc).toContain('raw_data.data');
    expect(desc).toContain('ingest_log.pages_updated');
    expect(desc).toContain('files.metadata');
    expect(desc).toContain('page_versions.frontmatter');
    expect(desc).toContain('gbrain sync --full');
  });

  test('dry-run skips all side-effect phases', async () => {
    const result = await v0_12_2.orchestrator({
      yes: true,
      dryRun: true,
      noAutopilotInstall: true,
    });
    expect(result.version).toBe('0.12.2');
    expect(result.phases.length).toBeGreaterThanOrEqual(3);
    for (const p of result.phases) {
      expect(p.status).toBe('skipped');
      expect(p.detail).toContain('dry-run');
    }
  });
});

describe('v0.13.0 — Frontmatter relationship indexing migration', () => {
  // test-reads-source-ok[structural]: Bug 1 regression pins v0_13_0.ts subprocess invocation without process.execPath
  const v0130Source = readFileSync(join(REPO_ROOT, 'src', 'commands', 'migrations', 'v0_13_0.ts'), 'utf-8');

  test('registered in the TS migration registry', () => {
    const versions = migrations.map(m => m.version);
    expect(versions).toContain('0.13.0');
    const m = getMigration('0.13.0');
    expect(m).not.toBeNull();
    expect(typeof m!.orchestrator).toBe('function');
  });

  test('dry-run skips all side-effect phases', async () => {
    const result = await v0_13_0.orchestrator({ yes: true, dryRun: true, noAutopilotInstall: true });
    expect(result.version).toBe('0.13.0');
    for (const phase of result.phases) {
      expect(phase.status).toBe('skipped');
      expect(phase.detail).toBe('dry-run');
    }
  });

  test('source does NOT reference process.execPath (Bug 1 regression)', () => {
    expect(v0130Source).not.toContain('process.execPath');
  });

  test('source does NOT build commands from a GBRAIN constant (Bug 1 regression)', () => {
    expect(v0130Source).not.toMatch(/const\s+GBRAIN\s*=/);
    expect(v0130Source).not.toMatch(/\$\{GBRAIN\}/);
  });

  test('phases use in-process schema + bare gbrain subprocess (v0.41.37.0 #1605)', () => {
    expect(v0130Source).toContain('runMigrateOnlyCore()');
    expect(v0130Source).not.toContain("execSync('gbrain init --migrate-only'");
    expect(v0130Source).toContain("runGbrainSubprocess('gbrain extract links --source db --include-frontmatter'");
    expect(v0130Source).toContain("execSync(gbrainChildCommand('gbrain call get_stats')");
  });

  test('phase commands never reference bun or .ts paths (Bug 1 regression)', () => {
    expect(v0130Source).not.toMatch(/execSync\([^)]*\bbun\b/);
    expect(v0130Source).not.toMatch(/execSync\([^)]*\.ts/);
  });
});

describe('v0.16.0 migration', () => {
  test('is registered in the migrations registry', () => {
    const v0_16_0 = getMigration('0.16.0');
    expect(v0_16_0).not.toBeNull();
    expect(v0_16_0?.version).toBe('0.16.0');
  });

  test('v0.14.0 noop stub is registered (gapless sequence)', () => {
    const v0_14_0 = getMigration('0.14.0');
    expect(v0_14_0).not.toBeNull();
    expect(v0_14_0?.version).toBe('0.14.0');
  });

  test('migrations array has no version gaps through 0.16.0', () => {
    const versions = migrations.map(m => m.version);
    expect(versions).toContain('0.13.1');
    expect(versions).toContain('0.14.0');
    expect(versions).toContain('0.16.0');
    const v16Idx = versions.indexOf('0.16.0');
    const v14Idx = versions.indexOf('0.14.0');
    const v131Idx = versions.indexOf('0.13.1');
    expect(v131Idx).toBeLessThan(v14Idx);
    expect(v14Idx).toBeLessThan(v16Idx);
  });

  test('feature pitch has headline and description', () => {
    const m = getMigration('0.16.0');
    expect(m?.featurePitch.headline).toBeTruthy();
    expect(m?.featurePitch.description).toBeTruthy();
  });

  test('REQUIRED_TABLES lists all three subagent tables', () => {
    expect(v0_16_0Testing.REQUIRED_TABLES).toEqual([
      'subagent_messages',
      'subagent_tool_executions',
      'subagent_rate_leases',
    ]);
  });

  test('phaseASchema skips on dry-run', async () => {
    const r = await v0_16_0Testing.phaseASchema({ dryRun: true, yes: true, noAutopilotInstall: true });
    expect(r.status).toBe('skipped');
    expect(r.detail).toBe('dry-run');
  });

  test('phaseBVerify skips on dry-run', async () => {
    const r = await v0_16_0Testing.phaseBVerify({ dryRun: true, yes: true, noAutopilotInstall: true });
    expect(r.status).toBe('skipped');
    expect(r.detail).toBe('dry-run');
  });

  test('orchestrator in dry-run returns complete with both phases skipped', async () => {
    const m = getMigration('0.16.0');
    const result = await m!.orchestrator({ dryRun: true, yes: true, noAutopilotInstall: true });
    expect(result.version).toBe('0.16.0');
    expect(result.phases.length).toBe(2);
    expect(result.phases.every(p => p.status === 'skipped')).toBe(true);
  });

  test('embedded Postgres and PGLite schemas reference all three subagent tables', () => {
    expect(SCHEMA_SQL).toContain('CREATE TABLE IF NOT EXISTS subagent_messages');
    expect(SCHEMA_SQL).toContain('CREATE TABLE IF NOT EXISTS subagent_tool_executions');
    expect(SCHEMA_SQL).toContain('CREATE TABLE IF NOT EXISTS subagent_rate_leases');
    expect(SCHEMA_SQL).toContain('idx_subagent_messages_job');
    expect(SCHEMA_SQL).toContain('idx_subagent_tools_job');
    expect(SCHEMA_SQL).toContain('idx_rate_leases_key_expires');
    expect(PGLITE_SCHEMA_SQL).toContain('CREATE TABLE IF NOT EXISTS subagent_messages');
    expect(PGLITE_SCHEMA_SQL).toContain('CREATE TABLE IF NOT EXISTS subagent_tool_executions');
    expect(PGLITE_SCHEMA_SQL).toContain('CREATE TABLE IF NOT EXISTS subagent_rate_leases');
  });
});

describe('v0.21.0 orchestrator — Cathedral II migration', () => {
  test('registered in the TS migration registry in semver order before v0.22.4', () => {
    const versions = migrations.map(m => m.version);
    expect(versions).toContain('0.21.0');
    const m = getMigration('0.21.0');
    expect(m).not.toBeNull();
    expect(m!.featurePitch.headline).toContain('Cathedral II');
    expect(typeof m!.orchestrator).toBe('function');
    const idx21 = versions.indexOf('0.21.0');
    const idx22 = versions.indexOf('0.22.4');
    if (idx22 !== -1) expect(idx21).toBeLessThan(idx22);
    expect(migrations[idx21]!.version).toBe('0.21.0');
  });

  test('feature pitch names the headline capabilities', () => {
    const desc = v0_21_0.featurePitch.description ?? '';
    expect(desc).toContain('CHUNKER_VERSION');
    expect(desc).toContain('chunker_version gate');
    expect(desc).toContain('reindex-code');
    expect(desc).toContain('fence extraction');
  });

  test('dry-run skips all side-effect phases', async () => {
    const result = await v0_21_0.orchestrator({
      yes: true,
      dryRun: true,
      noAutopilotInstall: true,
    });
    expect(result.version).toBe('0.21.0');
    expect(result.phases.length).toBeGreaterThanOrEqual(3);
    const skippedCount = result.phases.filter(p => p.status === 'skipped').length;
    expect(skippedCount).toBeGreaterThanOrEqual(2);
  });
});

describe('v0.21.0 Cathedral II — Layer 1 Foundation (v27 DDL)', () => {
  const v27 = MIGRATIONS.find(m => m.version === 27);

  test('v27 migration exists in registry at or below current head', () => {
    expect(v27).toBeDefined();
    expect(v27?.name).toBe('cathedral_ii_foundation');
    expect(Math.max(...MIGRATIONS.map(m => m.version))).toBeGreaterThanOrEqual(27);
  });

  test('adds parent_symbol_path column to content_chunks (A3)', () => {
    expect(v27!.sql).toMatch(/ADD COLUMN IF NOT EXISTS parent_symbol_path TEXT\[\]/);
  });

  test('adds doc_comment column to content_chunks (A4)', () => {
    expect(v27!.sql).toMatch(/ADD COLUMN IF NOT EXISTS doc_comment TEXT/);
  });

  test('adds symbol_name_qualified column to content_chunks (A1)', () => {
    expect(v27!.sql).toMatch(/ADD COLUMN IF NOT EXISTS symbol_name_qualified TEXT/);
  });

  test('adds search_vector column to content_chunks (1b chunk-grain FTS)', () => {
    expect(v27!.sql).toMatch(/ADD COLUMN IF NOT EXISTS search_vector TSVECTOR/);
  });

  test('creates GIN index on content_chunks.search_vector', () => {
    expect(v27!.sql).toMatch(/CREATE INDEX.*idx_chunks_search_vector.*GIN\(search_vector\)/s);
  });

  test('adds sources.chunker_version column (SP-1 fix)', () => {
    expect(v27!.sql).toMatch(/ALTER TABLE sources/);
    expect(v27!.sql).toMatch(/ADD COLUMN IF NOT EXISTS chunker_version TEXT/);
  });

  test('creates code_edges_chunk table with FK CASCADE (SP-2 chunk lifecycle)', () => {
    expect(v27!.sql).toMatch(/CREATE TABLE IF NOT EXISTS code_edges_chunk/);
    expect(v27!.sql).toMatch(/from_chunk_id.*REFERENCES content_chunks\(id\) ON DELETE CASCADE/s);
    expect(v27!.sql).toMatch(/to_chunk_id.*REFERENCES content_chunks\(id\) ON DELETE CASCADE/s);
  });

  test('code_edges_chunk has UNIQUE constraint on (from_chunk_id, to_chunk_id, edge_type)', () => {
    expect(v27!.sql).toMatch(/UNIQUE \(from_chunk_id, to_chunk_id, edge_type\)/);
  });

  test('code_edges_chunk.source_id is TEXT matching sources.id (codex F4)', () => {
    expect(v27!.sql).toMatch(/source_id\s+TEXT REFERENCES sources\(id\) ON DELETE CASCADE/);
  });

  test('creates code_edges_symbol table for unresolved refs (codex 1.3b UNION-on-read)', () => {
    expect(v27!.sql).toMatch(/CREATE TABLE IF NOT EXISTS code_edges_symbol/);
    expect(v27!.sql).toMatch(/code_edges_symbol.*to_symbol_qualified.*TEXT NOT NULL/s);
  });

  test('code_edges_symbol UNIQUE on (from_chunk_id, to_symbol_qualified, edge_type)', () => {
    expect(v27!.sql).toMatch(/UNIQUE \(from_chunk_id, to_symbol_qualified, edge_type\)/);
  });

  test('creates chunk_search_vector trigger function (plpgsql)', () => {
    expect(v27!.sql).toMatch(/CREATE OR REPLACE FUNCTION update_chunk_search_vector/);
    expect(v27!.sql).toMatch(/LANGUAGE plpgsql/);
  });

  test('trigger weights doc_comment + symbol_name_qualified at A, chunk_text at B', () => {
    expect(v27!.sql).toMatch(/setweight\(to_tsvector\('english', COALESCE\(NEW\.doc_comment, ''\)\), 'A'\)/);
    expect(v27!.sql).toMatch(/setweight\(to_tsvector\('english', COALESCE\(NEW\.symbol_name_qualified, ''\)\), 'A'\)/);
    expect(v27!.sql).toMatch(/setweight\(to_tsvector\('english', COALESCE\(NEW\.chunk_text, ''\)\), 'B'\)/);
  });

  test('trigger fires BEFORE INSERT OR UPDATE OF specific columns (not every update)', () => {
    expect(v27!.sql).toMatch(/BEFORE INSERT OR UPDATE OF chunk_text, doc_comment, symbol_name_qualified/);
    expect(v27!.sql).toMatch(/FOR EACH ROW EXECUTE FUNCTION update_chunk_search_vector/);
  });

  test('migration is idempotent (uses IF NOT EXISTS + DROP IF EXISTS)', () => {
    expect(v27!.sql).toMatch(/ADD COLUMN IF NOT EXISTS parent_symbol_path/);
    expect(v27!.sql).toMatch(/CREATE TABLE IF NOT EXISTS code_edges_chunk/);
    expect(v27!.sql).toMatch(/DROP TRIGGER IF EXISTS chunk_search_vector_trigger/);
  });
});

describe('isMigrationIdempotent — D6 default', () => {
  test('default is true (existing migrations were authored as idempotent)', () => {
    expect(isMigrationIdempotent({ version: 1, name: 'x', sql: '' })).toBe(true);
  });

  test('explicit true', () => {
    expect(isMigrationIdempotent({ version: 1, name: 'x', sql: '', idempotent: true })).toBe(true);
  });

  test('explicit false opts out (destructive)', () => {
    expect(isMigrationIdempotent({ version: 1, name: 'x', sql: '', idempotent: false })).toBe(false);
  });

  test('every existing migration has idempotent default-true', () => {
    for (const m of MIGRATIONS) {
      expect(isMigrationIdempotent(m)).toBe(true);
    }
  });
});

describe('LATEST_VERSION', () => {
  test('matches max version in MIGRATIONS', () => {
    const expected = Math.max(...MIGRATIONS.map(m => m.version));
    expect(LATEST_VERSION).toBe(expected);
  });
});

describe('MigrationDriftError', () => {
  test('carries the version + name + hint', () => {
    const err = new MigrationDriftError(42, 'pages_emotional_weight', 'column missing');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('MigrationDriftError');
    expect(err.version).toBe(42);
    expect(err.migrationName).toBe('pages_emotional_weight');
    expect(err.hint).toBe('column missing');
    expect(err.message).toContain('v42');
    expect(err.message).toContain('pages_emotional_weight');
  });
});

describe('MigrationRetryExhausted (F2 named-PID UX)', () => {
  test('with a blocker, suggests pg_terminate_backend', () => {
    const err = new MigrationRetryExhausted(
      42,
      'some_migration',
      3,
      [{ pid: 12345, state: 'idle in transaction', query_start: '2026-05-08 14:02:00', query: 'SELECT 1' }],
      new Error('canceling statement due to statement timeout'),
    );
    expect(err.message).toContain('PID 12345');
    expect(err.message).toContain('pg_terminate_backend(12345)');
    expect(err.message).toContain('failed after 3 attempts');
    expect(err.lastBlockers[0].pid).toBe(12345);
  });

  test('without a blocker, suggests checking pg_locks + audit log', () => {
    const err = new MigrationRetryExhausted(
      1,
      'm',
      3,
      [],
      new Error('connection refused'),
    );
    expect(err.message).toContain('No idle-in-transaction blockers');
    expect(err.message).toContain('pg_locks');
  });
});
