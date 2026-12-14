/**
 * Repair previews and the extract phase's relationship sweep keep a refused engine capability
 * (`engine_capability_missing`) as a refusal. Each caller reads a missing brain id as `host` and a failed sweep as a
 * `relationship_sweep_error` detail; before this, a refusal took the same path, so a preview could print and save an
 * approval hash built on a guessed identity, and a sweep the engine cannot run looked like an ordinary maintenance
 * error. Every other error keeps its old fail-open behavior. Synthetic names only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine, LinkBatchInput } from '../src/core/engine.ts';
import type { Capability } from '../src/core/engine-capabilities.ts';
import { capabilityMissing } from '../src/core/rust-engine/errors.ts';
import { agentSessionFactsRepair } from '../src/core/repair/agent-session-facts.ts';
import { capturedFactsRepair } from '../src/core/repair/captured-facts.ts';
import { redactedFactsRepair } from '../src/core/repair/redacted-facts.ts';
import { resolveRepairScope, type RepairHandler, type RepairScope } from '../src/core/repair/core.ts';
import { PREVIEW_APPROVAL_OP, previewHash } from '../src/core/persistence/preview-approval.ts';
import { sweepStaleRelationships } from '../src/core/link-relationships.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
});

type Kind = 'refusal' | 'plain' | 'missing';

/**
 * The PGLite engine with `member` replaced, also inside its transactions: an asynchronous refusal, a plain failure for
 * the control, or (`missing`) an answer of null, as when the brain has no id row.
 */
function failing(target: BrainEngine, member: keyof BrainEngine, capability: Capability, kind: Kind): BrainEngine {
  return new Proxy(target, {
    get(t, prop, receiver) {
      if (prop === member) {
        return async () => {
          await Promise.resolve();
          if (kind === 'missing') return null;
          throw kind === 'refusal' ? capabilityMissing(capability, String(member)) : new Error(`${String(member)} failed`);
        };
      }
      if (prop === 'transaction') {
        return <T>(fn: (tx: BrainEngine) => Promise<T>) => t.transaction(tx => fn(failing(tx, member, capability, kind)));
      }
      const value = Reflect.get(t, prop, receiver);
      return typeof value === 'function' ? value.bind(t) : value;
    },
  }) as unknown as BrainEngine;
}

const codeOf = async (p: Promise<unknown>): Promise<unknown> => p.then(() => 'answered', (e: { code?: unknown }) => e?.code);
const savedApprovals = async () =>
  (await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM op_checkpoints WHERE op = $1`, [PREVIEW_APPROVAL_OP]))[0].n;

const SCOPE: RepairScope = { brain_id: 'host', source_ids: ['default'] };
const PREVIEW = { apply: false };

/** [name, handler, the identity member it reads, the hash parts of an empty preview for a brain id (empty when the parts carry more than the id)]. */
const IDENTITY_READERS: Array<[string, RepairHandler, keyof BrainEngine, (brain: string) => unknown[]]> = [
  ['captured-facts', capturedFactsRepair, 'readRepairBrainId', brain => ['captured-facts-v1', brain, SCOPE.source_ids, false, []]],
  ['agent-session-facts', agentSessionFactsRepair, 'readRepairBrainId', () => []],
  ['redacted-facts', redactedFactsRepair, 'readPersistenceBrainId', brain => ['redacted-facts-v1', brain, SCOPE.source_ids, []]],
];

describe('repair preview identity reads', () => {
  for (const [name, handler, member] of IDENTITY_READERS) {
    test(`${name}: a refused ${member} refuses the preview and saves no approval set`, async () => {
      const refused = failing(engine, member, 'persistence_journal', 'refusal');
      expect(await codeOf(handler.plan(refused, SCOPE, null, PREVIEW))).toBe('engine_capability_missing');
      expect(await savedApprovals()).toBe(0);
    });

    test(`${name}: a plain ${member} failure still previews as the host brain, like a missing row`, async () => {
      const plain = await handler.plan(failing(engine, member, 'persistence_journal', 'plain'), SCOPE, null, PREVIEW);
      const none = await handler.plan(failing(engine, member, 'persistence_journal', 'missing'), SCOPE, null, PREVIEW);
      const own = await handler.plan(engine, SCOPE, null, PREVIEW);
      expect(plain.preview_hash).toBe(none.preview_hash);
      expect(own.preview_hash).not.toBe(none.preview_hash);
    });

    test(`${name}: the empty-approval check of an apply refuses on a refused ${member}`, async () => {
      const { preview_hash } = await handler.plan(failing(engine, member, 'persistence_journal', 'missing'), SCOPE, null, PREVIEW);
      const refused = failing(engine, member, 'persistence_journal', 'refusal');
      expect(await codeOf(handler.plan(refused, SCOPE, null, { apply: true, expect: preview_hash })))
        .toBe('engine_capability_missing');
      const plain = failing(engine, member, 'persistence_journal', 'plain');
      expect(await codeOf(handler.plan(plain, SCOPE, null, { apply: true, expect: preview_hash }))).toBe('answered');
    });
  }

  test('an empty preview hashes the host brain when no brain id row exists', async () => {
    for (const [, handler, member, parts] of IDENTITY_READERS) {
      const { preview_hash } = await handler.plan(failing(engine, member, 'persistence_journal', 'missing'), SCOPE, null, PREVIEW);
      if (parts('host').length) expect(preview_hash).toBe(previewHash(parts('host')));
    }
  });

  test('resolveRepairScope refuses on a refused readPersistenceBrainId and reads a plain failure as the host brain', async () => {
    expect(await codeOf(resolveRepairScope(failing(engine, 'readPersistenceBrainId', 'persistence_journal', 'refusal'))))
      .toBe('engine_capability_missing');
    const missing = await resolveRepairScope(failing(engine, 'readPersistenceBrainId', 'persistence_journal', 'missing'));
    expect(missing.brain_id).toBe('host');
    expect(await resolveRepairScope(failing(engine, 'readPersistenceBrainId', 'persistence_journal', 'plain'))).toEqual(missing);
    const real = await engine.readPersistenceBrainId();
    expect(real).not.toBeNull();
    expect((await resolveRepairScope(engine)).brain_id).toBe(real!);
  });
});

const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '',
  effective_date: new Date('2026-01-02T03:04:05.000Z'), effective_date_source: 'date' as const });

/** One relationship whose state rows were lost, so the sweep has work to do. */
async function staleRelationship(): Promise<void> {
  const f = await engine.putPage('sweep/from', note('sweep/from'));
  const t = await engine.putPage('sweep/to', note('sweep/to'));
  const rows: LinkBatchInput[] = [{ from_slug: 'sweep/from', to_slug: 'sweep/to', link_type: 'works_at', context: 'sweep proof', link_source: 'markdown',
    origin_slug: 'sweep/from', origin_field: 'body', from_source_id: 'default', to_source_id: 'default', origin_source_id: 'default' }];
  expect(await engine.addLinksBatch(rows)).toBe(1);
  const key = { from_page_id: f.id, to_page_id: t.id, link_type: 'works_at' };
  await engine.writeLinkRelationshipState({ upserts: [], removals: [{ ...key, scope: 'all' }, { ...key, scope: 'world' }], changed: 0 });
  expect((await engine.staleLinkRelationshipKeys(10)).length).toBeGreaterThan(0);
}

describe('the extract phase relationship sweep', () => {
  const SWEEP_MEMBERS: Array<keyof BrainEngine> = ['staleLinkRelationshipKeys', 'readLinkRelationshipEvidence', 'writeLinkRelationshipState'];
  for (const member of SWEEP_MEMBERS) {
    test(`a refused ${member} refuses the sweep`, async () => {
      await staleRelationship();
      expect(await codeOf(sweepStaleRelationships(failing(engine, member, 'links', 'refusal')))).toBe('engine_capability_missing');
    });

    test(`a plain ${member} failure is still a relationship_sweep_error detail`, async () => {
      await staleRelationship();
      expect(await sweepStaleRelationships(failing(engine, member, 'links', 'plain'))).toEqual({ relationship_sweep_error: `${member} failed` });
    });
  }
});
