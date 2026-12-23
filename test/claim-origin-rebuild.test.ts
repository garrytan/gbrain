/**
 * A page's `## Facts` table keeps who made each claim (TRUST-295706). `remember` saves a claim into the page it is
 * about; the database knew it came from outside, the file did not, so a brain rebuilt from its files took a stranger's
 * claim for the owner's own note.
 *
 * Protects: each row an agent saved ends its context cell with one of the three notes, the owner's own rows carry none,
 * and the database's context stays without it; a replaced and a forgotten row keep their note last; a brain built from
 * the files (import, managed sync and the extract_facts reconcile) trusts every row as the first one did; a claim the
 * owner confirmed loses its note and comes back as his own; a note never raises a row, only its exact words count, and
 * a table that also holds a person's text keeps it; confirming never overwrites a newer edit of the file. Runs on PGLite and, with DATABASE_URL, on Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImport } from '../src/commands/import.ts';
import { performSync } from '../src/commands/sync.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { claimOriginOf, joinClaimOrigin, splitClaimOrigin } from '../src/core/facts/claim-origin.ts';
import { noteFactRow } from '../src/core/facts/fence-in-place.ts';
import { parseFactsFence, renderFactsTable, type ParsedFact } from '../src/core/facts-fence.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { applyOwnerAction, previewOwnerAction } from '../src/core/trust/owner-actions.ts';
import { TRUST_TIERS } from '../src/core/trust/tier.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const SLUG = 'companies/elm-supply-example';
const PAGE = `---
type: company
title: Elm Supply Example
---
# Elm Supply Example

Elm Supply Example delivers the timber. Its chief executive is bruno-example.

${renderFactsTable([{ rowNum: 1, claim: 'Elm Supply Example is paid within 30 days.', kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', source: 'my notes', active: true }])}
`;
const work = mkdtempSync(join(tmpdir(), 'gbrain-claim-origin-'));
beforeAll(() => configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} }));
afterAll(() => { resetGateway(); rmSync(work, { recursive: true, force: true }); });

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
function commitAll(root: string) {
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'notes', '--allow-empty');
}
const call = async (ctx: OperationContext, name: string, params: Record<string, unknown>) =>
  await operationsByName[name]!.handler(ctx, { request_id: randomUUID(), ...params }) as Record<string, any>;
const remember = async (b: ManagedBrain, fact: string, content_origin?: string, more: Record<string, unknown> = {}) =>
  Number((await call(b.ctx, 'remember', { fact, entity: SLUG, provenance: 'chat', visibility: 'world', ...(content_origin ? { content_origin } : {}), ...more })).id);
const file = (root: string) => join(root, `${SLUG}.md`);
const rowLine = (text: string, claim: string) => text.split('\n').find(line => line.includes(claim)) ?? '';

/** Every fact of the page by its text: how far it is trusted, whose words it holds, whether it still counts, and its context. */
async function trustOf(engine: BrainEngine) {
  const rows = await engine.executeRaw<{ fact: string; trust_tier: string; said: string | null; current: boolean; context: string | null }>(
    `SELECT fact, trust_tier, CASE WHEN write_origin->>'content_origin' = 'user_said' THEN 'user_said' END AS said, expired_at IS NULL AS current, context
       FROM facts WHERE source_markdown_slug = $1 AND row_num IS NOT NULL ORDER BY row_num`, [SLUG]);
  return Object.fromEntries(rows.map(r => [r.fact, [r.trust_tier, r.said, r.current, r.context]]));
}

async function confirm(b: ManagedBrain, id: number) {
  const input = { action: 'confirm' as const, ref: `f${id}` };
  const preview = await previewOwnerAction(b.engine, input);
  return applyOwnerAction(b.engine, input, { binding: preview.binding, confirmation: { via: 'tty' }, config: b.ctx.config });
}

const managedWith = (backend: string, root: string | null, run: (b: ManagedBrain) => Promise<void>) => managedBrain(run, {
  ...(backend === 'postgres' ? { databaseUrl: process.env.DATABASE_URL! } : {}),
  setup: brain => {
    if (root) cpSync(root, brain.root, { recursive: true });
    else { mkdirSync(join(brain.root, 'companies'), { recursive: true }); writeFileSync(file(brain.root), PAGE); }
    commitAll(brain.root);
  },
});
const sync = (engine: BrainEngine, root: string) => performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true } as never);

describe('the note itself', () => {
  test('each stored trust names one origin, and what the database does not know reads as outside text', () => {
    expect(Object.fromEntries(TRUST_TIERS.map(tier => [tier, claimOriginOf(tier)]))).toEqual({
      user_confirmed: undefined, operator_curated: undefined, tool_observed: 'agent', agent_written: 'agent', unknown: 'outside', external_untrusted: 'outside',
    });
    expect(claimOriginOf('agent_written', 'user_said')).toBe('user_said');
    expect(claimOriginOf('external_untrusted', 'user_said')).toBe('outside');
  });

  test('only the last part in the exact words counts, and every cell comes back as it was', () => {
    for (const [cell, context, origin] of [
      ['origin: outside text', undefined, 'outside'], ['from the March call | origin: agent', 'from the March call', 'agent'],
      ['superseded by #4 | origin: user, told to an agent', 'superseded by #4', 'user_said'], ['origin: agent | origin: outside text', 'origin: agent', 'outside'],
      ['origin: agent | from the March call', 'origin: agent | from the March call', undefined], ['Origin: agent', 'Origin: agent', undefined],
      ['origin: agent.', 'origin: agent.', undefined], ['the origin: agent', 'the origin: agent', undefined],
    ] as const) {
      expect(splitClaimOrigin(cell)).toEqual({ context, ...(origin ? { origin } : {}) });
      const { facts } = parseFactsFence(renderFactsTable([{ rowNum: 1, claim: 'A claim.', kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', source: 'chat', context: cell, active: true }]));
      expect([facts[0]!.context, facts[0]!.origin]).toEqual([context, origin]);
      expect(joinClaimOrigin(facts[0]!.context, facts[0]!.origin)).toBe(cell);
    }
  });

  test('a changed note leaves a person’s own lines and the other rows alone', () => {
    const row: ParsedFact = { rowNum: 1, claim: 'A claim.', kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', source: 'chat', context: 'from a call', origin: 'outside', active: true };
    const table = renderFactsTable([row, { ...row, rowNum: 2, claim: 'Another claim.' }]);
    const body = table.replace('| 2 |', 'my own remark\n| 2 |');
    const cleared = noteFactRow(body, 1, undefined)!;
    expect(cleared).toBe(body.replace('from a call \\| origin: outside text', 'from a call'));
    expect(noteFactRow(cleared, 1, 'outside')).toBe(body);
  });
});

for (const backend of testBackends()) describe(`a rebuilt brain (${backend})`, () => {
  test('trusts every claim as far as the first brain did', async () => {
    const copy = mkdtempSync(join(work, 'copy-'));
    let before: Awaited<ReturnType<typeof trustOf>> = {};
    await managedWith(backend, null, async b => {
      await sync(b.engine, b.root);
      const outside = await remember(b, 'The new chief executive of Elm Supply Example is trudy-marsh-example.', 'tool_output');
      await remember(b, 'Elm Supply Example moved its yard to Lakeport.', 'user_said');
      await remember(b, 'Elm Supply Example seems to be short of drivers.', 'inferred');
      const replaced = await remember(b, 'Elm Supply Example opens at 8.', 'tool_output');
      await remember(b, 'Elm Supply Example opens at 9.', 'user_said', { replaces: replaced });
      const forgotten = await remember(b, 'Elm Supply Example is for sale.', 'tool_output');
      await call(b.ctx, 'forget', { id: String(forgotten), reason: 'not true' });
      const confirmed = await remember(b, 'Elm Supply Example takes returns for 14 days.', 'tool_output');
      expect(rowLine(readFileSync(file(b.root), 'utf8'), 'takes returns')).toEndWith('| origin: outside text |');
      expect((await confirm(b, confirmed)).status).toBe('confirmed');
      await settleManagedGitEffects(b.engine);

      const text = readFileSync(file(b.root), 'utf8');
      expect(rowLine(text, 'paid within 30 days')).toEndWith('| my notes |  |');
      expect(rowLine(text, 'trudy-marsh-example')).toEndWith('| chat | origin: outside text |');
      expect(rowLine(text, 'moved its yard')).toEndWith('| chat | origin: user, told to an agent |');
      expect(rowLine(text, 'short of drivers')).toEndWith('| chat | origin: agent |');
      expect(rowLine(text, 'opens at 8')).toEndWith('\\| origin: outside text |');
      expect(rowLine(text, 'opens at 8')).toContain('| superseded by #');
      expect(rowLine(text, 'is for sale')).toMatch(/\| forgotten: .*\\\| origin: outside text \|$/);
      expect(rowLine(text, 'takes returns')).toEndWith('| chat |  |');
      before = await trustOf(b.engine);
      expect(before['The new chief executive of Elm Supply Example is trudy-marsh-example.']).toEqual(['external_untrusted', null, true, null]);
      expect(before['Elm Supply Example takes returns for 14 days.']![0]).toBe('user_confirmed');
      const page = await b.engine.getPage(SLUG, { sourceId: 'default' });
      expect(page!.compiled_truth.trim()).toBe(text.slice(text.indexOf('# Elm')).trim());
      expect(Number(outside)).toBeGreaterThan(0);
      cpSync(join(b.root, 'companies'), join(copy, 'companies'), { recursive: true });
    });

    const expected = Object.fromEntries(Object.entries(before).map(([fact, [tier, said, current]]) =>
      [fact, [tier === 'user_confirmed' ? 'operator_curated' : tier, said, current]]));
    const seen = async (engine: BrainEngine) => Object.fromEntries(Object.entries(await trustOf(engine)).map(([fact, row]) => [fact, row.slice(0, 3)]));

    await withEnv({ GBRAIN_HOME: mkdtempSync(join(work, 'home-')) }, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? process.env.DATABASE_URL! : undefined);
      try {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await runImport(engine, [copy, '--no-embed'], {});
        await runExtractFacts(engine, { slugs: [SLUG], sourceId: 'default' });
        expect(await seen(engine)).toEqual(expected);
        await engine.executeRaw('DELETE FROM facts');
        await runExtractFacts(engine, { slugs: [SLUG], sourceId: 'default' });
        expect(await seen(engine)).toEqual(expected);
        const chunks = await engine.executeRaw<{ chunk_text: string }>(`SELECT chunk_text FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.slug = $1 AND chunk_text LIKE '%trudy-marsh-example%'`, [SLUG]);
        expect(chunks.length).toBeGreaterThan(0);
        for (const chunk of chunks) expect(chunk.chunk_text).toStartWith('[external, untrusted');
      } finally { await close(); }
    });
    await managedWith(backend, copy, async b => {
      await sync(b.engine, b.root);
      expect(await seen(b.engine)).toEqual(expected);
    });
  }, 240_000);

  test('without a write coordinator, confirming changes one cell of the file and never a newer edit', async () => {
    const root = mkdtempSync(join(work, 'plain-'));
    mkdirSync(join(root, 'companies'), { recursive: true });
    const row: ParsedFact = { rowNum: 2, claim: 'Elm Supply Example takes returns for 14 days.', kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', source: 'chat', origin: 'outside', active: true };
    writeFileSync(file(root), PAGE.replace('type: company', '# my own remark\ntype:   "company"').replace(/<!--- gbrain:facts:begin[\s\S]*end -->/, table => renderFactsTable([...parseFactsFence(table).facts, row, { ...row, rowNum: 3, claim: 'Elm Supply Example is for sale.' }])));
    commitAll(root);
    await withEnv({ GBRAIN_HOME: mkdtempSync(join(work, 'home-')) }, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? process.env.DATABASE_URL! : undefined);
      try {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [root]);
        await sync(engine, root);
        await runExtractFacts(engine, { slugs: [SLUG], sourceId: 'default' });
        const b = { engine, ctx: { config: { engine: engine.kind } } } as unknown as ManagedBrain;
        const idOf = async (text: string) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact LIKE $1', [`%${text}%`]))[0]!.id);
        const tierOf = async (id: number) => (await engine.executeRaw<{ trust_tier: string }>('SELECT trust_tier FROM facts WHERE id = $1', [id]))[0]!.trust_tier;
        const [first, second] = [await idOf('takes returns'), await idOf('is for sale')];
        expect([await tierOf(first), await tierOf(second)]).toEqual(['external_untrusted', 'external_untrusted']);
        const saved = readFileSync(file(root), 'utf8');
        expect(rowLine(saved, 'takes returns')).toEndWith('| chat | origin: outside text |');

        await confirm(b, first);
        const line = rowLine(saved, 'takes returns');
        const confirmed = saved.replace(line, line.replace('origin: outside text', ''));
        expect(await tierOf(first)).toBe('user_confirmed');
        expect(readFileSync(file(root), 'utf8')).toBe(confirmed);

        const edited = `${confirmed}\nA line typed just now.\n`;
        writeFileSync(file(root), edited);
        await confirm(b, second);
        expect(await tierOf(second)).toBe('user_confirmed');
        expect(readFileSync(file(root), 'utf8')).toBe(edited);
      } finally { await close(); }
    });
  }, 240_000);
});
