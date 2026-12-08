/**
 * BrainEngine parity: the brain owner's lineage read widens only the fact form that judges the caller (the member
 * case). The plain fact form judges its provenance page with no caller identity; only its entity gate reads the owner.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: under the remote owner's record with lineage on (CallerAccess.owner + lineage + ownerReads, GST-2490), the
 *    plain fact form (privateFactFilterForCaller, used by readBriefWorldFacts and listContestedProposalPairs) gives
 *    exactly what PGLite gives: the facts of the open page only, never the facts of a page kept to the owner
 *    (notes/owner) or of a page derived from it (notes/derived-owner). The member-case form (listFactsByEntity under the
 *    same record) still serves the owner lineage read: the owner gets the facts of all three pages. Every answer is
 *    compared across arms.
 *  - Regression: the Rust store policy (src/core/rust-engine/store-members/private-provenance.ts) set ownerRead and
 *    ownerLineage for every fact form whenever the caller record had lineage. On the plain form the Rust store then put
 *    the owner's identity on the provenance page, so a Rust brain returned the restricted owner facts (and contested
 *    pairs naming them) that PGLite and Postgres hide. This case is red there and green once ownerLineage goes only
 *    with the member-case form (the plain form keeps ownerRead for its entity gate; owner-fact-reads pins that part).
 *    Dropping every owner flag also fails here: the member-case read loses the owner's facts.
 *  - Why other coverage misses it: brief-reads and facts-rest-sites read the plain form with no owner lineage record;
 *    owner-fact-reads puts the restricted fact on the old side of its one contested pair. Here the restricted and the
 *    derived facts are on the new side, and the member-case read runs under the same record.
 *  - Seams: none (real engines, typed members only). The caller record is set with withCallerAccess, as the remote
 *    dispatcher does for a credential bound to the owner. Embeddings are off.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withCallerAccess, __resetPrivateVisibilityCacheForTests } from '../../src/core/search/private-visibility.ts';
import { addMember } from '../../src/core/access/members.ts';
import { setOwner } from '../../src/core/access/owner.ts';

const { parityTest } = parityArms(testBackends());

const SRC = 'default';
const OWNER = 'owner-example';
const ENTITY = 'people/subject-example';
const note = (title: string, frontmatter: Record<string, unknown> = {}) => ({ type: 'note' as const, title, compiled_truth: 'x', frontmatter });

/** The remote owner's record with the owner lineage read on, as the dispatcher builds it for a bound owner credential. */
const OWNER_LINEAGE = {
  hidePrivate: true, restricted: true, applyRemoteReadPolicy: true,
  identity: [`member:${OWNER}`], owner: true, ownerReads: true, lineage: true,
};

/** One world fact per source page; the name is the page it came from. */
const FACTS = [
  { name: 'public', page: 'notes/public' },
  { name: 'owner', page: 'notes/owner' },
  { name: 'derivedOwner', page: 'notes/derived-owner' },
  { name: 'publicOld', page: 'notes/public' },
] as const;

async function seed(engine: BrainEngine): Promise<Map<string, number>> {
  __resetPrivateVisibilityCacheForTests();
  await addMember(engine, OWNER);
  await engine.putPage('notes/public', note('Public'));
  await engine.putPage('notes/owner', note('Owner', { readable_by: [OWNER] }));
  await engine.putPage('notes/derived-owner', note('Derived from owner', { derived_from: ['notes/owner'] }));
  const res = await engine.insertFacts(FACTS.map((f, i) => ({
    fact: `subject fact from ${f.name}`, entity_slug: ENTITY, kind: 'fact', visibility: 'world', source: 'fence', row_num: i + 1,
    valid_from: new Date(Date.UTC(2026, 6, 1 + i)), source_markdown_slug: f.page,
  })) as never, { source_id: SRC });
  await setOwner(engine, OWNER);
  return new Map(FACTS.map((f, i) => [f.name as string, Number(res.ids[i])]));
}

describe('engine parity: the owner lineage read is the member-case fact form only', () => {
  parityTest('the plain fact form under the owner lineage record hides the owner\'s restricted pages and their derivatives; the member-case form still serves them', {
    methods: ['readBriefWorldFacts', 'listContestedProposalPairs', 'insertDecideProposal', 'listFactsByEntity', 'insertFacts', 'putPage'],
  }, async (engine) => {
    const ids = await seed(engine);
    const byId = new Map([...ids].map(([n, id]) => [id, n]));
    const name = (id: number | string) => byId.get(Number(id)) ?? `unknown:${id}`;
    const pair = (i: number, n: string, o: string) => ({
      source_id: SRC, sweep_id: 'sweep-owner', pair_index: i, new_fact_id: ids.get(n)!, old_fact_id: ids.get(o)!,
      direction: 'new_supersedes_old' as const, p_supersede: 0.9, threshold: 0.8, proposal_floor: 0.5, model_resolved: 'model-a',
    });
    for (const [i, [n, o]] of ([['owner', 'publicOld'], ['derivedOwner', 'publicOld'], ['public', 'publicOld']] as const).entries()) {
      expect(await engine.insertDecideProposal(pair(i, n, o))).not.toBeNull();
    }
    const all = [...ids.values()];
    const out = await withCallerAccess(OWNER_LINEAGE as never, async () => ({
      brief: (await engine.readBriefWorldFacts(all)).map(r => name(r.id)).sort(),
      contested: (await engine.listContestedProposalPairs(all, { remote: true, excludePrivate: true }))
        .map(r => `${name(r.delivered)}: ${name(r.new_fact_id)}>${name(r.old_fact_id)}`).sort(),
      memberCase: (await engine.listFactsByEntity(SRC, ENTITY, { excludePrivate: true } as never)).map(r => name(r.id)).sort(),
    }));
    expect(out).toEqual({
      brief: ['public', 'publicOld'],
      contested: ['public: public>publicOld', 'publicOld: public>publicOld'],
      memberCase: ['derivedOwner', 'owner', 'public', 'publicOld'],
    });
    return out;
  });
});
