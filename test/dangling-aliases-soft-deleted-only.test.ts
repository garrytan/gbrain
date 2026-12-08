/**
 * When every dangling alias belongs to a soft-deleted page (`orphaned` is empty), `dangling_aliases`
 * must report ok/info with no fix so doctor does not attach a no-op `gbrain repair aliases` action (#11178).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { checkDanglingAliases } from '../src/core/onboard/checks.ts';
import { finalizeCheckFixes } from '../src/commands/doctor/check-fix.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  await engine?.disconnect();
});

describe('dangling_aliases with soft-deleted pages (#11178)', () => {
  test('reports ok/info and attaches no repair fix when only soft-deleted page aliases exist', async () => {
    const slug = 'concepts/soft-deleted-alias-example';
    await engine.putPage(slug, { type: 'concept', title: 'Soft Deleted Example', compiled_truth: '# Soft Deleted Example', timeline: '' }, { sourceId: 'default' });
    await engine.executeRaw(
      `INSERT INTO page_aliases(source_id, alias_norm, slug) VALUES ('default', 'alias one', $1), ('default', 'alias two', $1)`,
      [slug],
    );
    await engine.softDeletePage(slug, { sourceId: 'default' });

    const { check } = await checkDanglingAliases(engine);
    expect(check.details).toMatchObject({
      orphaned: [],
      soft_deleted: { slug_redirects: 0, page_aliases: 2 },
    });
    expect(check.status).toBe('ok');
    expect(check.severity).toBe('info');
    expect(check.fix).toBeUndefined();
    expect(check.message).toContain('soft-deleted');

    const [finalized] = finalizeCheckFixes([check]);
    expect(finalized!.status).toBe('ok');
    expect(finalized!.fix).toBeUndefined();
  });

  test('still warns with per-source repair fix when orphaned alias rows also exist', async () => {
    await engine.executeRaw(
      `INSERT INTO page_aliases(source_id, alias_norm, slug) VALUES ('default', 'orphan alias', 'concepts/missing-target-example')`,
    );

    const { check } = await checkDanglingAliases(engine);
    expect(check.status).toBe('warn');
    expect(check.severity).toBeUndefined();
    expect(check.fix).toBeDefined();
    expect((check.fix as { argv?: string[] }).argv).toEqual(['gbrain', 'repair', 'aliases', '--source', 'default']);
  });
});
