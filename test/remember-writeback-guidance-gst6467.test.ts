/**
 * GST-6467 (Part C): remember + ambient writeback guidance against no-change /
 * negative meta-facts and stale literals, using existing `replaces` semantics.
 *
 * Dual-backend: runs on PGLite always, and Postgres when DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildAmbientWritebackSection } from '../src/core/facts/writeback-instructions.ts';
import { buildMcpInstructions, GBRAIN_MCP_INSTRUCTIONS } from '../src/mcp/instructions.ts';
import { operations, operationsByName } from '../src/core/operations.ts';
import { renderToolDescription } from '../src/core/operations-descriptions.ts';
import { CORE_OPS, filterOpsForSurface, STARTER_OPS } from '../src/mcp/surface.ts';
import { buildToolDefs } from '../src/mcp/tool-defs.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends, type TestBackend } from './helpers/test-backends.ts';

const BASE = {
  mode: 'salient' as const,
  transientTtl: '3d',
  visibility: 'world' as const,
  extractFactsAvailable: true,
};

async function openBackend(backend: TestBackend): Promise<{ engine: BrainEngine; cleanup: () => Promise<void> }> {
  if (backend === 'postgres') {
    const pg = await isolatedPersistencePostgres(requirePostgresTestDatabase());
    return {
      engine: pg.engine,
      cleanup: async () => {
        await disposePersistenceConsumer(pg.engine);
        await pg.close();
      },
    };
  }
  const engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  return {
    engine,
    cleanup: async () => {
      await disposePersistenceConsumer(engine);
      await engine.disconnect();
    },
  };
}

describe('GST-6467 Part C: remember & writeback guidance', () => {
  test('buildAmbientWritebackSection forbids no-change/negative meta-facts and stale old literals while staying <= 15 lines', () => {
    for (const recallAvailable of [true, false]) {
      for (const mode of ['salient', 'all'] as const) {
        const text = buildAmbientWritebackSection({ ...BASE, mode, recallAvailable });
        expect(text.split('\n').length).toBeLessThanOrEqual(15);
        expect(text).toContain('never store no-change or negative meta-facts');
        expect(text).toContain('does not eat meat');
        expect(text).toContain('save ONLY the new current claim');
        expect(text).toContain('never embed the superseded old value');
        expect(text).toContain('replaces');
      }
    }
    // Off-mode initialize instructions stay byte-identical (no #11468 / #11499 regression).
    expect(buildMcpInstructions()).toBe(GBRAIN_MCP_INSTRUCTIONS);
  });

  test('remember tool description carries concise no-change/meta and new-value+replaces guidance within schema budgets', () => {
    const op = operationsByName.remember!;
    expect(op.description).toContain('Skip no-change/meta');
    expect(op.description).toContain('new value + replaces');

    const withPoll = renderToolDescription(op.name, op.description, name => name === 'get_write_request');
    const withoutPoll = renderToolDescription(op.name, op.description, () => false);
    expect(withPoll).toBe(op.description);
    expect(withoutPoll).toContain('Skip no-change/meta');
    expect(withoutPoll).toContain('new value + replaces');
    expect(withoutPoll).not.toContain('get_write_request');

    const [starterDef] = buildToolDefs([filterOpsForSurface(operations, 'starter').find(o => o.name === 'remember')!]);
    expect(JSON.stringify(starterDef).length).toBeLessThanOrEqual(1080);

    const coreDefs = buildToolDefs(filterOpsForSurface(operations, 'core'));
    expect(coreDefs.map(d => d.name).sort()).toEqual([...CORE_OPS].filter(n => operationsByName[n]).sort());
    expect(JSON.stringify(coreDefs).length).toBeLessThanOrEqual(18_000);
    expect(STARTER_OPS.has('remember')).toBe(true);
  });
});

for (const backend of testBackends()) {
  describe(`[${backend}] GST-6467 Part C: remember replaces keeps current literal clean over MCP`, () => {
    test('replacing a changed literal supersedes the old fact and recall returns only the clean new claim', async () => {
      const { engine, cleanup } = await openBackend(backend);
      try {
        const seed = await dispatchToolCall(engine, 'put_page', {
          request_id: randomUUID(),
          slug: 'projects/acme-example',
          content: '---\ntitle: Acme Example\ntype: project\n---\n\n# Acme Example\n\nInitial overview.\n',
        }, { remote: true, sourceId: 'default' });
        expect(seed.isError).not.toBe(true);

        const first = await dispatchToolCall(engine, 'remember', {
          request_id: randomUUID(),
          entity: 'projects/acme-example',
          fact: 'Acme Example launch date is 2026-08-01.',
          provenance: 'alice-example planning note, 2026-06-01',
        }, { remote: true, sourceId: 'default' });
        expect(first.isError).not.toBe(true);
        const firstBody = JSON.parse(first.content[0]!.text!) as { id: number; status: string };
        expect(firstBody.status).toBe('inserted');

        const updated = await dispatchToolCall(engine, 'remember', {
          request_id: randomUUID(),
          entity: 'projects/acme-example',
          fact: 'Acme Example launch date is 2026-09-15.',
          provenance: 'alice-example planning update, 2026-06-10',
          replaces: firstBody.id,
        }, { remote: true, sourceId: 'default' });
        expect(updated.isError).not.toBe(true);
        const updatedBody = JSON.parse(updated.content[0]!.text!) as { id: number; status: string };
        expect(updatedBody.status).toBe('superseded');
        expect(updatedBody.id).not.toBe(firstBody.id);

        const recalled = await dispatchToolCall(engine, 'recall', {
          entity: 'projects/acme-example',
        }, { remote: true, sourceId: 'default' });
        expect(recalled.isError).not.toBe(true);
        const recalledBody = JSON.parse(recalled.content[0]!.text!) as { facts: Array<{ id: number; fact: string }> };
        expect(recalledBody.facts).toHaveLength(1);
        expect(recalledBody.facts[0]!.fact).toContain('Acme Example launch date is 2026-09-15.');
        expect(recalledBody.facts[0]!.fact).not.toContain('2026-08-01');
      } finally {
        await cleanup();
      }
    }, 60_000);
  });
}
