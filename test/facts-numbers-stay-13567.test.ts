/**
 * #13567: saving one fact or take rewrote the other rows of the same table. `€1,200` became `1200`, `0.734` became
 * `0.73`, and a replaced row lost what its context said.
 *
 * PGLite, and Postgres with DATABASE_URL. Synthetic data.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import {
  FACTS_FENCE_BEGIN, FACTS_FENCE_END, factsFenceEditor, parseFactsFence, renderFactsTable, settleRepeatedHiddenRows, strikeFactRowInPage, type ParsedFact,
} from '../src/core/facts-fence.ts';
import { factRowEditor } from '../src/core/facts/fence-in-place.ts';
import { forgetFactInFence } from '../src/core/facts/forget.ts';
import { renderFactsFences } from '../src/core/facts/withdrawal-overlay.ts';
import { writeSingleFact, type SingleFactInput } from '../src/core/facts/write-single.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { parseTakesFence, renderTakesFence, TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../src/core/takes-fence.ts';
import { addTakeToPage, updateTakeOnPage, type AddTakeInput, type TakesWriteTarget } from '../src/core/takes-write.ts';
import { proveFenceRowsOnly } from '../src/core/repair/url-clone-fences.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const ALICE = 'people/alice-example';
const FACT_ROWS = [
  '| 1 | Alice pays rent | fact | 0.734 | world | medium | 2026-01-01 |  | manual | told me on the phone | rent | €1,200 | EUR | 2026-01 |',
  '| 2 | Alice raised a round | fact | 0.875 | world | medium | 2026-01-02 |  | manual |  | raised | $1.25M | USD | 2026 |',
  '| 3 | Alice likes tea | preference | 1 | world | low | 2026-01-03 |  | manual |  |  |  |  |  |',
];
const FACT_HEADER = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context | claim_metric | claim_value | claim_unit | claim_period |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|---|';
const TAKE_ROWS = [
  '| 1 | Alice ships by summer | bet | world | 0.734 | 2026-01-01 | manual |',
  '| 2 | Alice will hire a lead | bet | world | 73.4% | 2026-01-02 | manual |',
  '| 3 | Alice prefers small teams | take | world | 0.5 | 2026-01-03 | manual |',
];
const TAKE_HEADER = '| # | claim | kind | who | weight | since | source |\n|---|---|---|---|---|---|---|';
const factsTable = (rows = FACT_ROWS) => [FACTS_FENCE_BEGIN, FACT_HEADER, ...rows, FACTS_FENCE_END].join('\n');
const takesTable = [TAKES_FENCE_BEGIN, TAKE_HEADER, ...TAKE_ROWS, TAKES_FENCE_END].join('\n');
const PAGE = `---\ntype: person\ntitle: Alice Example\n---\n\n# Alice Example\n\n## Takes\n\n${takesTable}\n\n## Facts\n\n${factsTable()}\n`;

interface Brain { engine: BrainEngine; ctx: OperationContext; root: string }
const context = (engine: BrainEngine): OperationContext => ({ engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default',
  remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } });
const file = (root: string) => join(root, `${ALICE}.md`);
const write = (root: string) => { mkdirSync(dirname(file(root)), { recursive: true }); writeFileSync(file(root), PAGE); };

const commitAll = (root: string) => {
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'content']]) execFileSync('git', args, { cwd: root });
};

const managed = (databaseUrl: string | undefined, run: (brain: Brain) => Promise<void>) => managedBrain(async ({ engine, ctx, root }) => {
  await performSync(engine, { sourceId: 'default', noPull: true, noEmbed: true });
  await run({ engine, ctx, root });
}, { databaseUrl, setup: ({ root }) => {
  write(root);
  commitAll(root);
} });

async function unmanaged(databaseUrl: string | undefined, run: (brain: Brain) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'facts-numbers-'));
  const root = join(home, 'content');
  try {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        _resetWriteThroughCacheForTest();
        await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
        write(root);
        await importFromContent(engine, ALICE, PAGE, { noEmbed: true, sourceId: 'default', sourcePath: `${ALICE}.md` });
        await runExtractFacts(engine, { sourceId: 'default' });
        await run({ engine, ctx: context(engine), root });
      } finally { await close(); }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
}

for (const backend of testBackends()) for (const [kind, brain] of [['managed', managed], ['unmanaged', unmanaged]] as const) {
  test(`${backend}, ${kind}: saving a fact or a take leaves the numbers in the other rows as they were written`, async () => {
    await brain(backend === 'postgres' ? requirePostgresTestDatabase() : undefined, async ({ engine, ctx, root }) => {
      // An unmanaged source on Postgres refuses these operations; the writers of its files are called directly.
      const target = { engine, brainDir: root, slug: ALICE, sourceId: 'default', allowList: null } as TakesWriteTarget;
      const op = async (name: string, params: Record<string, any>): Promise<unknown> => {
        if (kind === 'unmanaged' && backend === 'postgres') switch (name) {
          case 'remember': return writeSingleFact(engine, 'default', params as SingleFactInput);
          case 'takes_add': return addTakeToPage(target, params as AddTakeInput);
          case 'takes_update': return updateTakeOnPage(target, params.row_num, { weight: params.weight });
          case 'forget_fact':
            await importFromContent(engine, ALICE, readFileSync(file(root), 'utf8'), { noEmbed: true, sourceId: 'default', sourcePath: `${ALICE}.md` });
            return forgetFactInFence(engine, params.id, { reason: params.reason, sourceId: 'default' });
          default: throw new Error(name);
        }
        return operationsByName[name]!.handler(ctx, { ...(kind === 'managed' ? { request_id: randomUUID(), wait_ms: 30_000 } : {}), ...params });
      };
      const lines = async () => {
        if (kind === 'managed') await settleManagedGitEffects(engine);
        const text = readFileSync(file(root), 'utf8');
        const stored = (await engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!.page.compiled_truth;
        return [text, stored];
      };
      const same = async (facts: number[], takes: number[]) => {
        for (const text of await lines()) {
          const row = (table: readonly string[], n: number) => table.find(line => line.startsWith(`| ${n} |`));
          for (const n of facts) expect(row(rowsBetween(text, FACTS_FENCE_BEGIN, FACTS_FENCE_END), n)).toBe(FACT_ROWS[n - 1]!.replace('| 1 | world', '| 1.0 | world'));
          for (const n of takes) expect(row(rowsBetween(text, TAKES_FENCE_BEGIN, TAKES_FENCE_END), n)).toBe(TAKE_ROWS[n - 1]);
        }
      };
      await op('remember', { fact: 'Alice moved to Paris', entity: ALICE, provenance: 'test', visibility: 'world' });
      await same([1, 2, 3], [1, 2, 3]);
      await op('takes_add', { slug: ALICE, claim: 'Alice will open a second office', kind: 'bet', holder: 'world', weight: 0.6 });
      await same([1, 2, 3], [1, 2, 3]);
      await op('takes_update', { slug: ALICE, row_num: 1, weight: 0.4 });
      await same([1, 2, 3], [2, 3]);
      const id = (await engine.executeRaw<{ id: number }>("SELECT id FROM facts WHERE fact='Alice likes tea'"))[0]!.id;
      await op('forget_fact', { id: Number(id), reason: 'no longer' });
      await same([1, 2], [2, 3]);
      const [text] = await lines();
      expect(parseTakesFence(text!).takes.find(take => take.rowNum === 1)!.weight).toBe(0.4);
      expect(parseFactsFence(text!).facts.map(fact => fact.active)).toEqual([true, true, false, true]);
    });
  }, 300_000);
}

for (const backend of testBackends()) test(`${backend}, managed: a caller limited to world takes adds one beside a hidden take whose weight stands on two lines`, async () => {
  const hidden = 'Alice may leave in spring';
  await managedBrain(async ({ engine, ctx, root }) => {
    await performSync(engine, { sourceId: 'default', noPull: true, noEmbed: true });
    const remote = { ...ctx, remote: true, transport: 'http', takesHoldersAllowList: ['world'] } as OperationContext;
    const answer = await operationsByName.takes_add!.handler(remote, { request_id: randomUUID(), wait_ms: 30_000, slug: ALICE, claim: 'Alice will open a second office', kind: 'bet', holder: 'world' })
      .catch((error: Error) => error);
    expect(answer).not.toBeInstanceOf(Error);
    expect(JSON.stringify(answer)).not.toContain(hidden);
    await settleManagedGitEffects(engine);
    const text = readFileSync(file(root), 'utf8');
    expect(text).toContain(`| 2 | ${hidden} | bet | brain | 73.4<br>% | 2026-01-02 | manual |`);
    expect(parseTakesFence(text)).toMatchObject({ warnings: [], takes: [{ rowNum: 1 }, { rowNum: 2, holder: 'brain' }, { rowNum: 3 }, { rowNum: 4 }] });
  }, { databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined, setup: ({ root }) => {
    mkdirSync(dirname(file(root)), { recursive: true });
    writeFileSync(file(root), PAGE.replace(TAKE_ROWS[1]!, `| 2 | ${hidden} | bet | brain | 73.4<br>% | 2026-01-02 | manual |`));
    commitAll(root);
  } });
}, 300_000);

/** The table rows between two markers. */
const rowsBetween = (text: string, begin: string, end: string) => text.slice(text.indexOf(begin), text.indexOf(end)).split('\n').filter(line => line.startsWith('|'));

describe('the cells themselves', () => {
  const facts = parseFactsFence(factsTable()).facts;
  const cell = (fact: ParsedFact, at: number) => renderFactsTable([fact]).split('\n').find(line => line.startsWith(`| ${fact.rowNum} |`))!.split(' | ')[at];

  test('a changed value is written, never the old text', () => {
    expect(cell({ ...facts[0]!, confidence: 0.5 }, 3)).toBe('0.5');
    expect(cell({ ...facts[0]!, claimValue: 1300 }, 11)).toBe('1300');
    expect(cell({ ...facts[0]!, claimValue: undefined }, 11)).toBe('');
    const take = parseTakesFence(takesTable).takes[0]!;
    expect(renderTakesFence([{ ...take, weight: 0.4 }])).toContain('| world | 0.4 |');
  });

  test('a number written over two lines stays in its own row', () => {
    const takes = takesTable.replace('73.4%', '73.4<br>%');
    const parsed = parseTakesFence(takes).takes;
    expect(parsed.map(take => take.weight)).toEqual([0.734, 73.4 / 100, 0.5]);
    const rendered = renderTakesFence(parsed);
    expect(parseTakesFence(rendered)).toMatchObject({ takes: parsed, warnings: [] });
    expect(rendered).toContain('| 73.4<br>% |');
    const table = renderFactsTable(parseFactsFence(factsTable([FACT_ROWS[0]!.replace('0.734', '<br>0.734<br>').replace('€1,200', '€1,200<br>'), FACT_ROWS[2]!])).facts);
    expect(parseFactsFence(table)).toMatchObject({ warnings: [], facts: [{ rowNum: 1, confidence: 0.734, claimValue: 1200 }, { rowNum: 3 }] });
  });

  test('text that means the same to the last digit still gets the usual form, and digits a number would round stay', () => {
    for (const [written, usual] of [['1', '1.0'], ['.5', '0.5'], ['0.50', '0.5'], ['+0.5', '0.5'], ['0.734', '0.734'], ['0.7340', '0.7340'], ['0.50000000000000001', '0.50000000000000001']]) {
      const [fact] = parseFactsFence(factsTable([FACT_ROWS[0]!.replace('0.734', written!)])).facts;
      expect([written, cell(fact!, 3)]).toEqual([written, usual]);
    }
    for (const [written, usual] of [['50%', '0.5'], ['50.0%', '0.5'], ['7%', '0.07'], ['100%', '1.0'], ['73.4%', '73.4%'], ['0.50000000000000001', '0.50000000000000001'], ['50.000000000000001%', '50.000000000000001%']]) {
      expect(renderTakesFence(parseTakesFence(takesTable.replace('0.734', written!)).takes)).toContain(`| world | ${usual} |`);
    }
  });

  test('a table an older version rendered still compares as the same page, and one with a number of its own does not pass for such a table', () => {
    const page = `# Alice\n\n${factsTable()}\n`;
    const older = page.replace('0.734', '0.73').replace('€1,200', '1200').replace('0.875', '0.88').replace('$1.25M', '1250000').replace('| 1 | world | low', '| 1.0 | world | low');
    const rendered = renderFactsFences(older);
    expect(renderFactsFences(rendered)).toBe(rendered);
    expect(renderFactsFences(page)).toBe(rendered);
    expect(renderFactsFences(page)).not.toBe(page);
  });

  test('two copies of a private row that differ only in how a number is written are one row, and the written number stays', () => {
    const row = FACT_ROWS[0]!.replace('world', 'private').replace('0.734', '0.9');
    const [written] = parseFactsFence(factsTable([row])).facts;
    const [plain] = parseFactsFence(factsTable([row.replace('€1,200', '1200')])).facts;
    for (const stored of [[written!, plain!], [plain!, written!]]) for (const incoming of [[], [written!], [plain!]]) {
      expect(settleRepeatedHiddenRows(incoming, stored)).toEqual({ facts: [written!], max: 1, moved: 0 });
    }
  });

  test('two copies of a private row with different written numbers are both kept', () => {
    const [euro, dollar, exact, half] = [['€1,200', '0.734'], ['$1,200', '0.734'], ['1200', '0.50000000000000001'], ['1200', '0.5']].map(([value, confidence]) =>
      parseFactsFence(factsTable([FACT_ROWS[0]!.replace('world', 'private').replace('€1,200', value!).replace('0.734', confidence!)])).facts[0]!);
    expect(settleRepeatedHiddenRows([], [euro!, dollar!])).toEqual({ facts: [{ ...euro!, rowNum: 2 }, { ...dollar!, rowNum: 3 }], max: 3, moved: 2 });
    for (const stored of [[exact!, half!], [half!, exact!]]) expect(settleRepeatedHiddenRows([], stored)).toEqual({ facts: [exact!], max: 1, moved: 0 });
  });

  test('gbrain repair url-clone-fences still recognises a file to which an older version only added a fact', () => {
    const { facts } = parseFactsFence(factsTable([FACT_ROWS[0]!.replace('0.734', '0.9'), FACT_ROWS[2]!]));
    const page = (rows: ParsedFact[], plainNumbers = false) => `# Alice\n\n${renderFactsTable(rows, { plainNumbers })}\n`;
    const more = [...facts, { ...facts[1]!, rowNum: 4, claim: 'Alice moved to Paris' }];
    const head = page(facts), work = page(more, true), both = page(more);
    expect(work).toContain('| 1200 |');
    for (const added of [work, both]) expect(proveFenceRowsOnly(head, added)).toMatchObject({ ok: true, added: [{ rowNum: 4 }] });
    // A number a person wrote another way since is their edit, which the repair would undo.
    for (const edited of [both.replace('€1,200', '$1,200'), both.replace('€1,200', '1.2k'), both.replace('| 0.9 |', '| 0.90000000000000001 |')]) {
      expect(edited).not.toBe(both);
      expect(proveFenceRowsOnly(head, edited)).toMatchObject({ ok: false, class: 'non_fence_edit' });
      expect(proveFenceRowsOnly(page(facts, true), edited)).toMatchObject({ ok: false, class: 'non_fence_edit' });
    }
  });

  test('a replaced row keeps what its context said, on every path that replaces one', () => {
    const page = { compiled_truth: `# Alice\n\n${factsTable()}\n`, timeline: '' };
    const editors = [factsFenceEditor(page, 'compiled_truth'), factRowEditor({ ...page, compiled_truth: page.compiled_truth.replace(FACTS_FENCE_END, '_a note_\n' + FACTS_FENCE_END) }, 'compiled_truth')].map(editor => {
      editor.append({ claim: 'Alice pays more rent', kind: 'fact', confidence: 0.9, visibility: 'world', notability: 'medium', source: 'manual', rowNum: 4 });
      editor.strike(1, 4, '2026-02-01');
      return editor.page();
    });
    for (const next of [strikeFactRowInPage(page, 1, 4, '2026-02-01'), ...editors]) {
      const row = parseFactsFence(next.compiled_truth).facts[0]!;
      expect(row).toMatchObject({ active: false, supersededBy: 4, validUntil: '2026-02-01', context: 'superseded by #4 | told me on the phone' });
      expect(next.compiled_truth).toContain('€1,200');
      expect(next.compiled_truth).toContain('$1.25M');
    }
  });
});
