import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { generationHeldCheck } from '../src/commands/doctor/checks/generations.ts';
import { activateSynthesisGenerations } from '../src/core/cycle/synthesize-generations.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';

const transcript = 'sessions/storage.md';
const claims = ['Keep the archive.', 'Compress the logs.', 'Rotate backups.', 'Check restores.'];
const earlier = claims.map((_, i) => `reflections/storage-part-${i}`);
const successor = 'reflections/storage-summary';
const sourceId = 'default';
const quiet = { info() {}, warn() {}, error() {} };

async function synthesize(engine: BrainEngine, slugs: string[], bodies: string[], content: string) {
  for (const [i, slug] of slugs.entries()) {
    await engine.putPage(slug, {
      type: 'note', title: 'Storage', compiled_truth: bodies[i]!, timeline: '',
      frontmatter: { dream_generated: true, raw_source: transcript },
    }, { sourceId });
  }
  return activateSynthesisGenerations(engine, {
    sourceId, maintenance: null, brainDir: null, corpusDir: null, meetingDir: null,
    transcripts: [{ filePath: transcript, contentHash: content, content, basename: 'storage' }],
    refs: slugs.map(slug => ({ slug, source_id: sourceId, raw_source: transcript })),
    outcomes: [{ jobId: 1, status: 'completed' }], jobRawSource: new Map([[1, transcript]]),
    deferred: new Set(), publicationIncomplete: false,
  });
}

async function repair(engine: BrainEngine, expectHash?: string) {
  const scope = await resolveRepairScope(engine, sourceId);
  return (await repairRunner(engine, { apply: expectHash !== undefined, noEmbed: true, logger: quiet })).run(
    'generations', scope, { explicit: true, sourceFlag: sourceId, generations: { kind: 'synthesis', mode: 'release-held', held: true },
      ...(expectHash ? { expect: expectHash } : {}) },
  );
}

for (const replacement of ['live', 'deleted'] as const) {
  describe(`releasing an unmanaged synthesis with a ${replacement} replacement`, () => {
    let engine: BrainEngine;
    beforeAll(async () => { ({ engine } = await isolatedSharedSkillsEngine()); });
    afterAll(async () => { await engine.disconnect(); });

    test('retires the covered pages only while their replacement is live', async () => {
      expect(await synthesize(engine, earlier, claims, 'first')).toMatchObject({ activated: 1 });
      expect(await synthesize(engine, [successor], [claims.join(' ')], 'second version')).toMatchObject({
        activated: 0, held: [{ reason: 'shrunk' }], retired: [],
      });
      const preview = await repair(engine);
      expect(preview.preview_hash).toBeTruthy();
      if (replacement === 'deleted') {
        await engine.softDeletePages([successor], { sourceId });
        await expect(repair(engine, preview.preview_hash)).rejects.toMatchObject({ code: 'generation_live_conflict' });
        for (const slug of earlier) expect(await engine.getPage(slug, { sourceId })).toBeTruthy();
        return;
      }

      const check = await generationHeldCheck(engine, [sourceId]);
      expect(check.details).toMatchObject({ count: 1, releasable: 1 });
      expect(check.fix?.argv).toEqual(['gbrain', 'repair', 'generations', '--kind', 'synthesis',
        '--mode', 'release-held', '--source', sourceId, '--held', '--json']);
      expect(preview.listing).toEqual([expect.objectContaining({ class: 'release-held' })]);
      expect((await repair(engine, preview.preview_hash)).outcomes).toEqual({ released: 1 });
      for (const slug of earlier) {
        const page = await engine.getPage(slug, { sourceId, includeDeleted: true });
        expect(page?.deleted_at).toBeTruthy();
        expect(page?.frontmatter.retired_by).toBe('synthesis-resynthesis');
      }
      expect(await engine.getPage(successor, { sourceId })).toBeTruthy();
      expect((await generationHeldCheck(engine, [sourceId])).status).toBe('ok');
    });
  });
}
