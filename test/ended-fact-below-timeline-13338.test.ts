/**
 * #13338: a page's `## Facts` table may stand below the `<!-- timeline -->` marker. The writers that end one fact
 * (a closed commitment, a changed connector item, an accepted proposal) looked for its row above the marker alone. The
 * fact then ended in the database while its row stayed active in the page, so the next read of the page made it active
 * again. An ended fact stays ended wherever its row stands, and undoing a proposal brings its row back.
 *
 * PGLite, and Postgres with DATABASE_URL. Synthetic data.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import { insertProposal } from '../src/core/ai/decide/proposals-store.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseAllFactsFencesFor } from '../src/core/facts-fence.ts';
import { applyProposalAction } from '../src/core/facts/proposal-supersede.ts';
import { retireFactsFromPage } from '../src/core/facts/retire.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { upsertOpenLoop } from '../src/core/loops/loops-store.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const ALICE = 'people/alice-example';
const ITEM = 'tickets/example-1';
const COMMITMENT = '| 1 | Send Alice the signed contract | commitment | 1.0 | world | medium | 2026-01-05 |  | manual |  |';
const TICKET = `| 2 | Alice's ticket is waiting on legal | fact | 1.0 | world | medium | 2026-01-06 |  | manual | ${ITEM} |`;
const NEWER = '| 3 | The contract goes to Bob instead | fact | 1.0 | world | medium | 2026-02-01 |  | manual |  |';
const table = (...rows: string[]) => `## Facts

${FACTS_FENCE_BEGIN}
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
${rows.join('\n')}
${FACTS_FENCE_END}
`;
const HEAD = '---\ntype: person\ntitle: Alice Example\n---\n\n# Alice Example\n\nMet at the spring workshop.\n';
const EVENTS = '<!-- timeline -->\n\n- 2026-01-05: Met Alice at the spring workshop.\n';
const LAYOUTS = {
  'whose only facts table is below the timeline marker': `${HEAD}\n${EVENTS}\n${table(COMMITMENT, TICKET, NEWER)}`,
  'with a facts table on both sides of the marker': `${HEAD}\n${table(NEWER)}\n${EVENTS}\n${table(COMMITMENT, TICKET)}`,
  'whose facts table is above the marker (control)': `${HEAD}\n${table(COMMITMENT, TICKET, NEWER)}\n${EVENTS}`,
};

interface Brain { engine: BrainEngine; ctx: OperationContext; root: string | null }
type Kind = 'managed' | 'unmanaged' | 'unmanaged, no files';

async function onBrain(kind: Kind, databaseUrl: string | undefined, text: string, run: (brain: Brain) => Promise<void>): Promise<void> {
  if (kind === 'managed') {
    return managedBrain(async (brain) => {
      await performSync(brain.engine, { sourceId: 'default', noPull: true, noEmbed: true });
      await run(brain);
    }, { databaseUrl, setup: ({ root }) => {
      mkdirSync(dirname(join(root, ALICE)), { recursive: true });
      writeFileSync(join(root, `${ALICE}.md`), text);
      const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: 'pipe' });
      git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'content');
    } });
  }
  const home = mkdtempSync(join(tmpdir(), 'ended-below-timeline-'));
  const root = kind === 'unmanaged' ? join(home, 'content') : null;
  try {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        _resetWriteThroughCacheForTest();
        if (root) {
          await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
          mkdirSync(dirname(join(root, ALICE)), { recursive: true });
          writeFileSync(join(root, `${ALICE}.md`), text);
        }
        await importFromContent(engine, ALICE, text, { noEmbed: true, sourceId: 'default', ...(root ? { sourcePath: `${ALICE}.md` } : {}) });
        await runExtractFacts(engine, { sourceId: 'default' });
        await run({ engine, root, ctx: { engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default', remote: false, dryRun: false,
          logger: { info() {}, warn() {}, error() {} } } });
      } finally { await close(); }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
}

const factAt = async ({ engine }: Brain, rowNum: number) => {
  const [row] = await engine.executeRaw<{ id: number | string; expired_at: unknown }>(
    "SELECT id, expired_at FROM facts WHERE source_id='default' AND source_markdown_slug=$1 AND row_num=$2 ORDER BY id DESC LIMIT 1", [ALICE, rowNum]);
  expect(row).toBeDefined();
  return { id: Number(row!.id), ended: row!.expired_at !== null };
};
/** Row number and whether it is active, as the page and (where there is one) its file hold them. */
const rows = async (brain: Brain) => {
  if (brain.root && (await brain.engine.executeRaw('SELECT 1 FROM persistence_source_bindings')).length) await settleManagedGitEffects(brain.engine);
  const page = (await brain.engine.getPage(ALICE, { sourceId: 'default' }))!;
  const read = (text: string) => Object.fromEntries(parseAllFactsFencesFor(text).facts.map(f => [f.rowNum, f.active]));
  const stored = read(`${page.compiled_truth}\n\n<!-- timeline -->\n\n${page.timeline}`);
  if (brain.root) expect(read(readFileSync(join(brain.root, `${ALICE}.md`), 'utf8'))).toEqual(stored);
  return stored;
};
/** What reads the page's table again later. */
const reread = async (brain: Brain, kind: Kind) => {
  await runExtractFacts(brain.engine, { sourceId: 'default' });
  if (kind !== 'managed') return;
  const snapshot = (await brain.engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!;
  const content = serializePageToMarkdown(snapshot.page, snapshot.tags).replace('# Alice Example\n', '# Alice Example\n\nMoved in May.\n');
  await operationsByName.put_page!.handler(brain.ctx, { slug: ALICE, content, expected_revision: snapshot.revision, request_id: randomUUID() });
  await runExtractFacts(brain.engine, { sourceId: 'default' });
};

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  test(`undo leaves a copy of the ended row on the other side of the marker alone (${backend})`, () => onBrain('unmanaged, no files', databaseUrl, LAYOUTS['whose facts table is above the marker (control)'], async (brain) => {
    const { engine, ctx } = brain;
    const id = (await insertProposal(engine, { source_id: 'default', sweep_id: 'example', pair_index: 0, new_fact_id: (await factAt(brain, 3)).id, old_fact_id: (await factAt(brain, 1)).id,
      direction: 'new_supersedes_old', p_supersede: 0.9, threshold: 0.8, proposal_floor: 0.5, model_resolved: null }))!;
    expect(await applyProposalAction(engine, id, 'accept', ctx.config)).toMatchObject({ status: 'accepted' });
    const page = (await engine.getPage(ALICE, { sourceId: 'default' }))!;
    const ended = page.compiled_truth.split('\n').find(line => line.startsWith('| 1 |'))!;
    const edited = page.compiled_truth.replace(ended, ended.replace('| manual |', '| manual | edited later;'));
    expect(edited).not.toBe(page.compiled_truth);
    const below = `${page.timeline}\n\n${table(ended)}`;
    await engine.refreshPageBody(ALICE, 'default', edited, below, 'edited-by-hand');
    expect(await applyProposalAction(engine, id, 'undo', ctx.config)).toMatchObject({ status: 'refused', reason: 'fence_changed' });
    expect(await engine.getPage(ALICE, { sourceId: 'default' })).toMatchObject({ compiled_truth: edited, timeline: below });
  }), 180_000);

  test(`a file that keeps a row in its second table still matches the stored page (${backend})`, () => onBrain('unmanaged', databaseUrl, LAYOUTS['with a facts table on both sides of the marker'], async (brain) => {
    await brain.engine.executeRaw(`INSERT INTO facts(source_id, fact, entity_slug, visibility, source, context, source_markdown_slug, row_num)
      VALUES ('default', $1, $2, 'world', 'manual', $3, $2, 2)`, ["Alice's ticket is waiting on legal", ALICE, ITEM]);
    const before = await rows(brain);
    expect(await retireFactsFromPage(brain.engine, { sourceId: 'default', slug: ITEM, reason: 'item changed', managed: false })).toMatchObject({ retired: 1, failed: 0 });
    expect((await factAt(brain, 2)).ended).toBe(true);
    expect(await rows(brain)).toEqual(before);
  }), 180_000);

  for (const [layout, text] of Object.entries(LAYOUTS)) {
    describe(`a page ${layout} (${backend})`, () => {
      for (const remote of [false, true]) {
        test(`managed brain: a closed commitment stays closed (remote=${remote})`, () => onBrain('managed', databaseUrl, text, async (brain) => {
          const loop = await upsertOpenLoop(brain.engine, { sourceId: 'default', dedupKey: 'commit:example', loopType: 'commitment_owed_by_me',
            summary: 'Send Alice the signed contract', evidence: [], threadId: 'example', pageSlug: ALICE, detector: 'llm_extract', factId: (await factAt(brain, 1)).id });
          expect(await operationsByName.loops_close!.handler({ ...brain.ctx, remote }, { id: loop.id, status: 'done' })).toMatchObject({ closed: true, fact_expired: true });
          await reread(brain, 'managed');
          expect((await factAt(brain, 1)).ended).toBe(true);
          expect(await rows(brain)).toEqual({ 1: false, 2: true, 3: true });
        }), 180_000);
      }

      // An unmanaged brain doesn't read the facts of a page with two tables; it names the page and waits for one table.
      for (const kind of layout.includes('both sides') ? ['managed'] as const : ['managed', 'unmanaged', 'unmanaged, no files'] as const) {
        test(`${kind} brain: the fact of a changed connector item stays ended`, () => onBrain(kind, databaseUrl, text, async (brain) => {
          expect(await retireFactsFromPage(brain.engine, { sourceId: 'default', slug: ITEM, reason: 'item changed', managed: kind === 'managed' })).toMatchObject({ retired: 1, failed: 0 });
          await reread(brain, kind);
          expect((await factAt(brain, 2)).ended).toBe(true);
          expect(await rows(brain)).toEqual({ 1: true, 2: false, 3: true });
        }), 180_000);

        test(`${kind} brain: an accepted proposal keeps the old fact ended, and undoing it brings the row back`, () => onBrain(kind, databaseUrl, text, async (brain) => {
          const { engine, ctx } = brain;
          const [old, newer] = [await factAt(brain, 1), await factAt(brain, 3)];
          const id = (await insertProposal(engine, { source_id: 'default', sweep_id: 'example', pair_index: 0, new_fact_id: newer.id, old_fact_id: old.id,
            direction: 'new_supersedes_old', p_supersede: 0.9, threshold: 0.8, proposal_floor: 0.5, model_resolved: null }))!;
          expect(await applyProposalAction(engine, id, 'accept', ctx.config)).toEqual({ id, action: 'accept', status: 'accepted' });
          await runExtractFacts(engine, { sourceId: 'default' });
          expect((await factAt(brain, 1)).ended).toBe(true);
          expect(await rows(brain)).toEqual({ 1: false, 2: true, 3: true });
          expect(await applyProposalAction(engine, id, 'undo', ctx.config)).toEqual({ id, action: 'undo', status: 'undone' });
          await runExtractFacts(engine, { sourceId: 'default' });
          expect((await factAt(brain, 1)).ended).toBe(false);
          expect(await rows(brain)).toEqual({ 1: true, 2: true, 3: true });
          const page = (await engine.getPage(ALICE, { sourceId: 'default' }))!;
          expect(`${page.compiled_truth}\n${page.timeline}`).toContain(COMMITMENT);
          expect(page.timeline).toContain('Met Alice at the spring workshop.');
        }), 180_000);
      }
    });
  }
}
