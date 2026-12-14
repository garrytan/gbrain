/**
 * C1 recall: the remote world floor must read slot rows without opening private facts.
 * Regression: poolArgs refused every world-only listSlotRows call, including anonymous MCP recall.
 * Real engines; strict errors prevent the harness from accepting a capability refusal as success.
 * Widened member/grant policies remain a named Rust limit. Since lane 14 step 10b A the sibling world pools are served too:
 * the last case reads them for a world-only save (c1-world-pool-reads.test.ts holds the full rows and refusals).
 */
import { expect } from 'bun:test';
import { parityArms, createSource } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { remoteCallerAccess } from '../../src/core/access/caller.ts';
import { operations } from '../../src/core/operations.ts';
import { runRecall } from '../../src/commands/recall.ts';
import { withTrustPromotion } from '../../src/core/persistence/context.ts';

const { parityTest } = parityArms(testBackends());
const ENTITY = 'people/alice-example';
const scope = { sourceId: 'default', worldOnly: true, excludePrivate: true };
const slots = [{ source_id: 'default', entity_slug: ENTITY, dimension: 'employer' }];
const strict = async <T>(read: () => Promise<T>): Promise<T> => read().catch(error => {
  throw new Error(`world slot read must complete: ${error.message}`, { cause: error });
});

parityTest('world slot reads keep private and other-source rows hidden for an anonymous caller', {
  methods: ['insertFacts', 'listSlotRows'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'other');
  for (const [sourceId, visibility, value] of [
    ['default', 'world', 'Open Example'], ['default', 'private', 'Secret Example'], ['other', 'world', 'Other Example'],
  ] as const) await engine.insertFacts([{
    fact: `Alice Example works at ${value}.`, entity_slug: ENTITY, visibility,
    source: 'cli:extract-conversation-facts:test', valid_from: new Date('2024-01-10T00:00:00Z'),
    dimension: 'employer', value, row_num: visibility === 'private' ? 2 : 1, source_markdown_slug: 'meetings/example',
  }], { source_id: sourceId });
  await engine.putPage('meetings/private-example', { type: 'note', title: 'Private holding page', compiled_truth: 'Private.', timeline: '', frontmatter: { visibility: 'private' } });
  await engine.insertFacts([{ fact: 'Alice Example works at Hidden Provenance Example.', entity_slug: ENTITY, visibility: 'world', source: 'cli:extract-conversation-facts:test', valid_from: new Date('2024-01-10T00:00:00Z'), dimension: 'employer', value: 'Hidden Provenance Example', row_num: 1, source_markdown_slug: 'meetings/private-example' }], { source_id: 'default' });
  const record = await remoteCallerAccess(engine, undefined, [], 'stdio');
  const rows = await strict(() => withCallerAccess(record, () => engine.listSlotRows(scope, [
    ...slots, { ...slots[0]!, source_id: 'other' },
  ])));
  expect(rows.map(row => row.fact)).toEqual(['Alice Example works at Open Example.']);
  const local = await strict(() => engine.listSlotRows({ ...scope, worldOnly: false, excludePrivate: false }, slots));
  expect(local.map(row => row.fact).sort()).toEqual(['Alice Example works at Hidden Provenance Example.', 'Alice Example works at Open Example.', 'Alice Example works at Secret Example.']);
  if (backend === 'rust') {
    expect(await engine.listSlotRows({ ...scope, sourceIds: [] }, slots)).toEqual([]);
  }
  return rows.map(row => ({ fact: row.fact, source_id: row.source_id, dimension: row.dimension }));
});

parityTest('anonymous remote recall returns the same readable claim as CLI recall', {
  methods: ['insertFacts', 'listSlotRows'],
}, async engine => {
  const claim = 'Alice Example prefers green tea.';
  await engine.insertFacts([{ fact: claim, entity_slug: ENTITY, visibility: 'world', source: 'manual', row_num: 1, source_markdown_slug: 'notes/example' },
    { fact: 'Alice Example keeps a private note.', entity_slug: ENTITY, visibility: 'private', source: 'manual', row_num: 2, source_markdown_slug: 'notes/example' }], { source_id: 'default' });
  let output = '';
  const original = process.stdout.write;
  process.stdout.write = ((chunk: unknown) => { output += String(chunk); return true; }) as typeof process.stdout.write;
  try { await runRecall(engine, [ENTITY, '--json', '--source', 'default']); }
  finally { process.stdout.write = original; }
  const { quoteFacts } = await import('../../src/core/search/transcript-quote.ts');
  const saved = await engine.listFactsByEntity('default', ENTITY, { visibility: ['world'] });
  expect(saved).toHaveLength(1);
  const quoted = await strict(() => quoteFacts(engine, saved.map(row => ({ ...row, trust_tier: 'operator_curated' })), true));
  expect(quoted[0]!.quoted).toBe('transcript');
  await engine.transaction(tx => withTrustPromotion(tx, 'operator_curated', () => tx.setRowTrustTier('facts', saved[0]!.id, 'operator_curated', '{"tier":"operator_curated"}')));
  const ownerQuoted = await strict(() => quoteFacts(engine, saved, true));
  expect(ownerQuoted[0]!.quoted).toBeUndefined();
  await engine.setRowTrustTier('facts', saved[0]!.id, 'agent_written', '{"tier":"agent_written"}');
  const record = await remoteCallerAccess(engine, undefined, [], 'stdio');
  const op = operations.find(operation => operation.name === 'recall')!;
  const result = await strict(() => withCallerAccess(record, () => op.handler({
    engine, config: { engine: engine.kind }, remote: true, dryRun: false, sourceId: 'default',
    logger: { info() {}, warn() {}, error() {} },
  } as never, {})));
  const facts = (value: unknown) => (value as { facts: Array<{ fact: string }> }).facts.map(row => /```text\n([^\n]*)\n```/.exec(row.fact)?.[1] ?? row.fact);
  expect(facts(result)).toEqual([claim]);
  expect(facts(JSON.parse(output))).toContain(claim);
  return facts(result);
});

for (const [name, access] of [
  ['member widening', { identity: ['member:alice-example'] }],
  ['private grants', { privateFactSources: ['default'] }],
  ['lineage', { identity: ['member:alice-example'], lineage: true }],
] as const) parityTest(`world slot boundary retains named refusal for ${name}`, {
  methods: ['listSlotRows'],
}, async (engine, backend) => {
  const read = () => withCallerAccess(access, () => engine.listSlotRows({ ...scope, worldOnly: name !== 'lineage' }, slots));
  if (backend !== 'rust') { await read(); return []; }
  try { await read(); } catch (error) {
    expect(error).toMatchObject({ code: 'engine_capability_missing', reason: 'facts' });
    throw error;
  }
  throw new Error(`Rust must refuse ${name}`);
});

parityTest('world slot change and sibling world pools serve a world-only save', { methods: ['insertFacts', 'listPoolEntityPairs', 'listPooledFactRows'] }, async (engine, backend) => {
  await createSource(engine, backend, 'other');
  const ids: number[] = [];
  for (const [sourceId, visibility, value] of [
    ['default', 'world', 'Open Example'], ['default', 'private', 'Secret Example'], ['other', 'world', 'Other Example'],
  ] as const) ids.push(...(await engine.insertFacts([{
    fact: `Alice Example works at ${value}.`, entity_slug: ENTITY, visibility,
    source: 'cli:extract-conversation-facts:test', valid_from: new Date('2024-01-10T00:00:00Z'),
    dimension: 'employer', value, row_num: 1, source_markdown_slug: 'meetings/example',
  }], { source_id: sourceId })).ids.map(Number));
  const record = await remoteCallerAccess(engine, undefined, [], 'stdio');
  const seen = await withCallerAccess(record, async () => ({
    pairs: (await strict(() => engine.listPoolEntityPairs(scope, {}))).map(p => `${p.source_id}:${p.entity_slug}`),
    rows: (await strict(() => engine.listPooledFactRows(scope, undefined, ids))).map(r => `${r.source_id}:${r.fact}`),
  }));
  // Asserted on every arm: the sibling pools read only the world save, so Rust shows no more rows than SQL.
  expect(seen).toEqual({ pairs: [`default:${ENTITY}`], rows: ['default:Alice Example works at Open Example.'] });
  return seen;
});
