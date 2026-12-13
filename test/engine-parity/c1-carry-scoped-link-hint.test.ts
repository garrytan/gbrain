/**
 * C1 carry: local link misses retain the exact rerun-with-source warning.
 * Authoring gate: both directions, sorted distinct live sources, deleted and
 * archived exclusions, JSON/remote/explicit-source silence. Rust previously
 * swallowed executeRaw and silently lost the warning. Real engine operations;
 * no SQL or warning stub. The logger records the user-facing stderr text.
 */
import { expect } from 'bun:test';
import { operationsByName, type OperationContext } from '../../src/core/operations.ts';
import { archiveSource, createSource, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';

const { parityTest } = parityArms(testBackends());
const SLUG = 'notes/anchor';

async function fixture(engine: BrainEngine, backend: ParityBackend) {
  for (const sourceId of ['z-last', 'a-first', 'archived', 'deleted']) {
    await createSource(engine, backend, sourceId);
    for (const slug of [SLUG, 'notes/other']) {
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: slug, timeline: '', frontmatter: {} }, { sourceId });
    }
    const opts = { fromSourceId: sourceId, toSourceId: sourceId };
    await engine.addLink(SLUG, 'notes/other', '', 'mentions', 'manual', undefined, undefined, opts);
    await engine.addLink('notes/other', SLUG, '', 'mentions', 'manual', undefined, undefined, opts);
  }
  await archiveSource(engine, backend, 'archived');
  await engine.softDeletePage(SLUG, { sourceId: 'deleted' });
}

parityTest('scoped link misses preserve warning bytes in both directions and never warn remote or JSON callers', {
  methods: ['putPage', 'addLink', 'softDeletePage', 'getLinks', 'getBacklinks'],
}, async (engine, backend) => {
  await fixture(engine, backend);
  const answers: Record<string, unknown> = {};
  for (const [name, command, direction] of [['get_links', 'links', 'outgoing'], ['get_backlinks', 'backlinks', 'incoming']] as const) {
    const run = async (params: Record<string, unknown> = {}, remote = false) => {
      const warnings: string[] = [];
      const ctx: OperationContext = {
        engine, config: {} as never, dryRun: false, remote, sourceId: 'default',
        ...(remote ? { auth: { sourceId: 'default', allowedSources: ['default'] } as never } : {}),
        logger: { info() {}, error() {}, warn: (text: string) => { warnings.push(text); } },
      };
      const rows = await operationsByName[name].handler(ctx, { slug: SLUG, ...params });
      return { rows, warnings };
    };
    const result = await run();
    expect(result).toEqual({ rows: [], warnings: [
      `[gbrain] ${command}: no ${direction} links for ${SLUG} in source default; found 1 in source a-first, 1 in source z-last. Rerun with:\n` +
      `  gbrain ${command} ${SLUG} --source a-first\n  gbrain ${command} ${SLUG} --source z-last`,
    ] });
    for (const [params, remote] of [[{ json: true }, false], [{ source_id: 'default' }, false], [{}, true]] as const) {
      expect(await run(params, remote)).toEqual({ rows: [], warnings: [] });
    }
    answers[name] = result;
  }
  return answers;
});
