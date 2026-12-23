/**
 * #13337: a commitment found in mail is saved as an open loop and as a fact on the person's page. When the page refused
 * the fact, the loop was saved alone and the `loops_extract` job still answered `extracted`, so nothing told the user
 * that `gbrain recall` doesn't know the promise. The job now answers `facts_not_saved` and names the page and the place
 * in its table. A fact the user forgot is meant to stay out, so that job still answers `extracted`.
 *
 * PGLite, and Postgres with DATABASE_URL. Synthetic data; the model is a stub.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END } from '../src/core/facts-fence.ts';
import { forgetFactInFence } from '../src/core/facts/forget.ts';
import { readLoopsExtractOutcomes } from '../src/core/google/loop-catchup.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { makeLoopsExtractHandler } from '../src/core/minions/handlers/loops-extract.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { operationsByName } from '../src/core/operations.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const ALICE = 'people/alice-example', MAIL = 'emails/example', PROMISE = 'Send Alice the signed contract';
const NEWEST = Date.parse('2026-11-01T10:00:00Z');
const page = (...rows: string[]) => `---
type: person
title: Alice Example
---

# Alice Example

## Facts

${FACTS_FENCE_BEGIN}
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
${rows.join('\n')}
${FACTS_FENCE_END}
`;
const ROW = '| 1 | Alice runs the lab | fact | 1.0 | world | medium | 2026-01-05 |  | manual |  |';
const TOO_FEW_CELLS = '| 3 | Alice likes tea | fact | 1.0 | world | medium | 2026-01-02 |';
const EMAIL = `---\ntype: email\ntitle: Contract thread\nthread_id: contract-thread\nfrom: alice@example.invalid\ndate: '2026-11-01T10:00:00Z'\n---\n\nI will send the signed contract by Friday.\n`;

afterEach(() => { __setChatTransportForTests(null); resetGateway(); });

async function onBrain(kind: 'managed' | 'unmanaged', databaseUrl: string | undefined, alice: string, run: (engine: BrainEngine) => Promise<void>): Promise<void> {
  const pages = { [ALICE]: alice, [MAIL]: EMAIL };
  const fill = async (engine: BrainEngine, root: string) => {
    for (const [slug, text] of Object.entries(pages)) {
      mkdirSync(dirname(join(root, slug)), { recursive: true });
      writeFileSync(join(root, `${slug}.md`), text);
      await importFromContent(engine, slug, text, { noEmbed: true, sourceId: 'default', sourcePath: `${slug}.md` });
    }
  };
  if (kind === 'managed') {
    return managedBrain(async ({ engine }) => {
      await performSync(engine, { sourceId: 'default', noPull: true, noEmbed: true });
      await run(engine);
    }, { databaseUrl, setup: async ({ engine, root }) => {
      await fill(engine, root);
      const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: 'pipe' });
      git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'content');
    } });
  }
  const home = mkdtempSync(join(tmpdir(), 'mail-fact-not-saved-'));
  try {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        _resetWriteThroughCacheForTest();
        const root = join(home, 'content');
        await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
        await fill(engine, root);
        await runExtractFacts(engine, { sourceId: 'default' });
        await run(engine);
      } finally { await close(); }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
}

/** One run of the job over the mail page, as the worker calls it, and what it left behind. */
async function runJob(engine: BrainEngine) {
  configureGateway({ chat_model: 'anthropic:test-stub', env: { ANTHROPIC_API_KEY: 'test-key' } });
  await engine.setConfig('loops.extraction_enabled', 'true');
  __setChatTransportForTests(async () => ({ text: JSON.stringify({ commitments: [{ text: PROMISE, direction: 'owed_by_me', counterparty_name: ALICE, counterparty_email: '',
    due_iso: '2026-11-20', quote: 'I will send the signed contract by Friday.' }], decisions_pending: [] }), blocks: [], stopReason: 'end',
    usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:test-stub', providerId: 'anthropic' }));
  const job = { data: { slug: MAIL, sourceId: 'default', threadId: 'contract-thread', newestMs: NEWEST }, signal: new AbortController().signal } as unknown as MinionJobContext;
  const result = await makeLoopsExtractHandler(engine)(job) as Record<string, unknown>;
  const loops = await engine.executeRaw<{ summary: string; saved: boolean }>("SELECT summary, fact_id IS NOT NULL AS saved FROM open_loops WHERE source_id='default' AND status='open'");
  return { result, loops, outcome: (await readLoopsExtractOutcomes(engine, 'default'))[MAIL]?.outcome };
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  for (const kind of ['managed', 'unmanaged'] as const) {
    describe(`${kind} brain (${backend})`, () => {
      test("a fact the page's unreadable table refused is reported, with the page and the row", () => onBrain(kind, databaseUrl, page(ROW, TOO_FEW_CELLS), async (engine) => {
        const { result, loops, outcome } = await runJob(engine);
        expect(loops).toEqual([{ summary: PROMISE, saved: false }]);
        expect(result).toMatchObject({ status: 'facts_not_saved', commitments: 1, facts_not_saved: [{ page: ALICE, why: expect.stringContaining('the facts fence (body), row 3') }] });
        expect(result.message).toContain(`1 of their facts could not be saved: ${ALICE} (the facts fence (body), row 3`);
        expect(JSON.stringify(result)).not.toContain('likes tea');
        // The mail itself was read, so no later sweep pays to read it again.
        expect(outcome).toBe('extracted');
      }), 180_000);

      test('control: a saved fact is reported as before', () => onBrain(kind, databaseUrl, page(ROW), async (engine) => {
        const { result, loops } = await runJob(engine);
        expect(loops).toEqual([{ summary: PROMISE, saved: true }]);
        expect(result).toEqual({ status: 'extracted', commitments: 1, decisions: 0, loop_ids: [expect.any(Number)] });
      }), 180_000);

      test('a fact the user forgot stays out and is no failure', () => onBrain(kind, databaseUrl, page(ROW), async (engine) => {
        await runJob(engine);
        const [fact] = await engine.executeRaw<{ id: number | string }>('SELECT id FROM facts WHERE fact=$1 AND expired_at IS NULL', [PROMISE]);
        if (kind === 'managed') {
          await operationsByName.forget!.handler({ engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default', remote: false, dryRun: false,
            logger: { info() {}, warn() {}, error() {} } }, { fact_id: String(fact!.id) });
        } else expect(await forgetFactInFence(engine, Number(fact!.id), { sourceId: 'default' })).toMatchObject({ ok: true });
        const { result } = await runJob(engine);
        expect(result.status).toBe('extracted');
        expect(result).not.toHaveProperty('facts_not_saved');
        expect(await engine.executeRaw('SELECT 1 FROM facts WHERE fact=$1 AND expired_at IS NULL', [PROMISE])).toEqual([]);
      }), 180_000);
    });
  }
}
