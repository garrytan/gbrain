/**
 * The brain owner's equivalent holder labels (`resolveOwnerHolders`, trusted local reads: calibration, takes scorecards,
 * brainstorm) include the owner page's unique aliases. A Rust brain refuses raw SQL, and the alias read returned nothing
 * there, so a Rust brain answered 3 labels where PGLite and Postgres answered 4: the owner's takes held under an alias
 * dropped out of every local scorecard with no error. Every arm answers the same labels, or says what it cannot read.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember } from '../../src/core/access/members.ts';
import { resolveOwnerHolders } from '../../src/core/owner-holder.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

async function seed(engine: BrainEngine): Promise<void> {
  await addMember(engine, 'alice-example', { name: 'Alice Example', kind: 'person', email: 'alice@example.com' });
  await engine.setConfig('access.owner_member', 'alice-example');
  await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Founder at Acme Example.', timeline: '',
    frontmatter: { email: 'alice@example.com', aliases: ['alice-ex', 'shared-nick'] } });
  await engine.putPage('people/carol-example', { type: 'person', title: 'Carol Example', compiled_truth: 'Advisor at Acme Example.', timeline: '',
    frontmatter: { aliases: ['shared-nick'] } });
}

/** The answer a caller sees: the labels, how the canonical one was resolved, and whether it is the owner. */
async function holders(engine: BrainEngine, opts: Parameters<typeof resolveOwnerHolders>[1]) {
  const resolved = await resolveOwnerHolders(engine, opts);
  return { canonical: resolved.canonical, holders: resolved.holders, source: resolved.source, isOwner: resolved.isOwner };
}

/**
 * The case that read raw SQL: a trusted local read of an owner whose page carries aliases. PGLite and Postgres answer the
 * owner page, 'self', the member id and the alias no other page claims. The Rust store has no typed read of the alias
 * rows (candidates, and the pages that claim the same name), so it must refuse by name, never answer without them.
 */
parityTest('resolveOwnerHolders on a trusted local read names the owner page aliases that no other page claims, or a brain that cannot read them refuses', {
  methods: ['putPage', 'setConfig'], requires: 'raw_sql', timeout: 120_000,
}, async (engine) => {
  await seed(engine);
  return holders(engine, { remote: false });
});

/** Controls that read no alias row: they answer the same on every arm, with or without raw SQL. */
parityTest('resolveOwnerHolders answers the same labels on every arm when no alias row is read: no owner, a remote caller, an override', {
  methods: ['putPage', 'setConfig'], timeout: 120_000,
}, async (engine) => {
  const noOwner = await holders(engine, { remote: false });
  await seed(engine);
  return {
    noOwner,
    remote: await holders(engine, { remote: true }),
    omitted: await holders(engine, {}),
    override: await holders(engine, { remote: false, override: 'bob-example' }),
    configured: await holders(engine, { remote: true, configValue: 'people/alice-example' }),
  };
});
