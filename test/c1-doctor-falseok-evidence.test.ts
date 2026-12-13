/**
 * Capability refusals must not look like empty, legacy, or informationally-ok
 * doctor evidence. Ordinary errors retain each check's historical fallback.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Check } from '../src/commands/doctor.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { skillConformanceCheck, skillPreconditionsCheck } from '../src/commands/doctor/skill-checks.ts';
import { crossModalEntry } from '../src/commands/doctor/checks/data-integrity.ts';
import { imageAssetsEntry } from '../src/commands/doctor/checks/queue-assets.ts';
import { localEditAdoptionsEntry } from '../src/commands/doctor/checks/local-edit-adoptions.ts';

const refusal = () => Object.assign(new Error('raw SQL is not served'), { code: 'engine_capability_missing' });
const envelopeRefusal = () => Object.assign(new Error('wrapped refusal'), { envelope: { code: 'engine_capability_missing' } });
const ordinaryError = () => new Error('connection dropped');
const progress = { heartbeat() {} };
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function checksByName(checks: Check[]): Map<string, Check> {
  return new Map(checks.map(check => [check.name, check]));
}

function expectCapabilityWarning(check: Check, name: string) {
  expect(check.name).toBe(name);
  expect(check.status).toBe('warn');
  expect(check.message).toContain('result is unknown, not zero');
  expect(check.details).toMatchObject({ reason: 'engine_capability_missing', health: 'unknown', count: 'unknown' });
}

function skillsWithPrecondition(): string {
  const root = mkdtempSync('/var/tmp/c1-falseok-skills-');
  homes.push(root);
  mkdirSync(join(root, 'requires-pages'));
  writeFileSync(join(root, 'requires-pages', 'SKILL.md'), '---\nname: requires-pages\nrequires:\n  - pages:1\n---\n# Needs a corpus\n');
  return root;
}

describe('doctor false-ok capability evidence', () => {
  test('skill-preconditions-refusal-never-means-empty-corpus', async () => {
    // test-reads-source-ok[raw-bytes]: pins the existing SQL literal while the runtime refusal cases prove its capability outcome.
    expect(readFileSync(join(import.meta.dir, '../src/commands/doctor/skill-checks.ts'), 'utf8')).toContain("'SELECT COUNT(*)::int AS n FROM pages'");
    const dir = skillsWithPrecondition();
    const result = await skillPreconditionsCheck(dir, {
      executeRaw: async () => { throw refusal(); },
      getConfig: async () => null,
    } as never);
    expectCapabilityWarning(result, 'skill_preconditions');
    expect(result.message).not.toContain('brain has no pages');

    // Filesystem-only conformance remains a real, independent result.
    expect(skillConformanceCheck(dir)).toMatchObject({ name: 'skill_conformance', status: 'ok' });
  });

  test('skill-precondition-ordinary-accessor-defaults-unchanged', async () => {
    const result = await skillPreconditionsCheck(skillsWithPrecondition(), {
      executeRaw: async () => { throw ordinaryError(); },
      getConfig: async () => null,
    } as never);
    expect(result).toMatchObject({ name: 'skill_preconditions', status: 'ok', readiness_state: 'not_applicable' });
    expect(result.message).toContain('brain has no pages');
  });

  test('modality-refusal-is-unknown-not-old-schema', async () => {
    // test-reads-source-ok[raw-bytes]: pins the existing SQL literal while the runtime refusal case proves its capability outcome.
    expect(readFileSync(join(import.meta.dir, '../src/commands/doctor/checks/data-integrity.ts'), 'utf8')).toContain("WHERE embedding_image IS NOT NULL\n         AND chunk_source = 'image_asset'\n         AND (modality IS NULL OR modality != 'image')");
    const checks = checksByName(await crossModalEntry.run({
      engine: { executeRaw: async () => { throw envelopeRefusal(); }, getConfig: async () => null }, progress,
    } as unknown as DoctorContext) as Check[]);
    expectCapabilityWarning(checks.get('cross_modal_modality_backfill')!, 'cross_modal_modality_backfill');
    expect(checks.get('unified_multimodal_coverage')).toMatchObject({ status: 'ok', message: 'search.unified_multimodal is off; coverage check N/A' });
  });

  test('unified-enabled-refusal-is-unknown-not-pre-migration', async () => {
    let reads = 0;
    const checks = checksByName(await crossModalEntry.run({
      engine: {
        executeRaw: async () => {
          if (reads++ === 0) return [{ count: 0 }];
          throw refusal();
        },
        getConfig: async (key: string) => key.endsWith('_only') ? '1' : '1',
      }, progress,
    } as unknown as DoctorContext) as Check[]);
    expect(checks.get('cross_modal_modality_backfill')).toMatchObject({ status: 'ok' });
    expectCapabilityWarning(checks.get('unified_multimodal_coverage')!, 'unified_multimodal_coverage');
  });

  test('image-census-refusal-emits-image-warning-and-retains-ocr', async () => {
    // test-reads-source-ok[raw-bytes]: pins the existing SQL literal while the runtime refusal case proves its capability outcome.
    expect(readFileSync(join(import.meta.dir, '../src/commands/doctor/checks/queue-assets.ts'), 'utf8')).toContain("WHERE f.mime_type LIKE 'image/%' ORDER BY f.id LIMIT 1000");
    const checks = checksByName(await imageAssetsEntry.run({
      engine: {
        executeRaw: async () => { throw refusal(); },
        getConfig: async () => '0',
      }, progress,
    } as unknown as DoctorContext) as Check[]);
    expectCapabilityWarning(checks.get('image_assets')!, 'image_assets');
    expect(checks.get('ocr_health')).toMatchObject({ status: 'ok', message: 'OCR not in use (or no images ingested with OCR opt-in)' });
  });

  test('ocr-counter-refusal-is-not-ocr-not-in-use', async () => {
    let configReads = 0;
    const checks = checksByName(await imageAssetsEntry.run({
      engine: {
        executeRaw: async () => [],
        getConfig: async () => configReads++ === 0 ? null : Promise.reject(refusal()),
      }, progress,
    } as unknown as DoctorContext) as Check[]);
    expect(checks.get('image_assets')).toMatchObject({ status: 'ok', message: 'No image assets indexed yet' });
    expectCapabilityWarning(checks.get('ocr_health')!, 'ocr_health');
  });

  test('local-edit-adoption-capability-refusal-is-warning-not-ok', async () => {
    // test-reads-source-ok[raw-bytes]: pins the existing SQL literal while the runtime refusal case proves its capability outcome.
    expect(readFileSync(join(import.meta.dir, '../src/commands/doctor/checks/local-edit-adoptions.ts'), 'utf8')).toContain("FROM persistence_requests WHERE state='committed' AND operation='put_page' AND outcome ? 'adopted_local_edit'");
    const checks = await localEditAdoptionsEntry.run({
      engine: { executeRaw: async () => { throw envelopeRefusal(); } }, progress,
    } as unknown as DoctorContext) as Check[];
    expectCapabilityWarning(checks[0]!, 'local_edit_adoptions');
    expect(checks[0]!.details).not.toHaveProperty('sources');
  });

  test('local-edit-adoption-ordinary-error-stays-informational', async () => {
    const checks = await localEditAdoptionsEntry.run({
      engine: { executeRaw: async () => { throw ordinaryError(); } }, progress,
    } as unknown as DoctorContext) as Check[];
    expect(checks[0]).toMatchObject({
      name: 'local_edit_adoptions', status: 'ok', details: { health: 'unknown', docs: 'docs/guides/write-refusals.md#file_database_drift' },
      message: 'Could not read local edit adoptions (connection dropped).',
    });
  });
});
