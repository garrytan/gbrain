/**
 * Contract: the fact embedding backfill count and the facts insert guard read a withdrawal's reach by forget's one rule
 * (access/member-facts.ts withdrawalCoversFactSql). A claim on the scope page (memory/scope) forgotten there, and a claim
 * on an unbacked name key forgotten under another subject, are not stale for embedding; the scope-page claim saved again
 * after its forget is stored expired; a member-page claim answers only to its own page's forget.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { countStaleFactEmbeddings } from '../../src/core/facts/embedding-identity.ts';
import { parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const SCOPE = 'memory/scope';
const MEMBER = 'memory/members/alice-example';
const MODEL = 'fixture:embedding-model';
const DIMS = 1536;

async function withdraw(engine: BrainEngine, backend: ParityBackend, claim: string, subject: string): Promise<void> {
  if (backend === 'rust') await (engine as RustEngine).openStore('insertFacts').brain.insertFactWithdrawal('default', 'world', claim, subject, null);
  else await engine.insertFactWithdrawal('default', 'world', claim, subject, null);
}

/** The facts the embedding backfill would send for the default source (countStaleFactEmbeddings). */
async function stale(engine: BrainEngine, backend: ParityBackend): Promise<number> {
  if (backend === 'rust') {
    const counted = await (engine as RustEngine).openStore('insertFacts').brain.countStaleFactEmbeddings({ sourceId: 'default', model: MODEL, dims: DIMS });
    return Number((counted as { count: number }).count);
  }
  return (await countStaleFactEmbeddings(engine, MODEL, DIMS, 'default')).count;
}

async function onPage(engine: BrainEngine, claim: string, slug: string): Promise<number> {
  const { ids } = await engine.insertFacts([{ fact: claim, source: 'fixture', visibility: 'world', row_num: 1, source_markdown_slug: slug }], { source_id: 'default' });
  return ids[0];
}

const expired = async (engine: BrainEngine, id: number) => (await engine.readFactPreimages('default', [id]))[0].expired_at !== null;

parityTest('a scope-page claim forgotten on the scope page is not stale for embedding', {
  methods: ['insertFacts', 'readFactPreimages'],
}, async (engine, backend) => {
  const claim = 'Fixture scope page claim';
  const id = await onPage(engine, claim, SCOPE);
  const before = await stale(engine, backend);
  await withdraw(engine, backend, claim, SCOPE);
  const after = { stale: await stale(engine, backend), expired: await expired(engine, id) };
  expect({ before, after }).toEqual({ before: 1, after: { stale: 0, expired: false } });
  return { before, after };
});

parityTest('a scope-page claim forgotten only about someone else is still stale for embedding', {
  methods: ['insertFacts'],
}, async (engine, backend) => {
  const claim = 'Fixture scope claim forgotten about another subject';
  await onPage(engine, claim, SCOPE);
  await withdraw(engine, backend, claim, 'people/bob-example');
  const counted = await stale(engine, backend);
  expect(counted).toBe(1);
  return counted;
});

parityTest('a scope-page claim saved again after its forget there is stored expired and not stale', {
  methods: ['insertFacts', 'readFactPreimages'],
}, async (engine, backend) => {
  const claim = 'Fixture scope claim saved again after forget';
  await withdraw(engine, backend, claim, SCOPE);
  const id = await onPage(engine, claim, SCOPE);
  const out = { expired: await expired(engine, id), stale: await stale(engine, backend) };
  expect(out).toEqual({ expired: true, stale: 0 });
  return out;
});

parityTest('a claim on an unbacked name key forgotten under another subject is not stale for embedding', {
  methods: ['insertFact', 'readFactPreimages'],
}, async (engine, backend) => {
  const claim = 'Fixture claim about a name with no page';
  const { id } = await engine.insertFact({ fact: claim, source: 'fixture', visibility: 'world', entity_slug: 'ghost-example' }, { source_id: 'default' });
  const before = await stale(engine, backend);
  await withdraw(engine, backend, claim, 'people/someone-else-example');
  const after = { stale: await stale(engine, backend), expired: await expired(engine, id) };
  expect({ before, after }).toEqual({ before: 1, after: { stale: 0, expired: false } });
  return { before, after };
});

parityTest('a member-page claim answers only to its own page forget, for embedding and for a save', {
  methods: ['insertFacts', 'readFactPreimages'],
}, async (engine, backend) => {
  const claim = 'Fixture member page claim';
  await onPage(engine, claim, MEMBER);
  await withdraw(engine, backend, claim, '*');
  await withdraw(engine, backend, claim, SCOPE);
  const notOwn = await stale(engine, backend);
  await withdraw(engine, backend, claim, MEMBER);
  const own = await stale(engine, backend);
  const resaved = await expired(engine, await onPage(engine, claim, 'memory/members/bob-example'));
  expect({ notOwn, own, resaved }).toEqual({ notOwn: 1, own: 0, resaved: false });
  return { notOwn, own, resaved };
});
