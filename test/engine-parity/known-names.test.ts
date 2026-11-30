/**
 * Engine parity: BrainEngine#listKnownNames (gskills G8, engine-sql/known-names.ts).
 *  - Protects: PGLite and Postgres return the same person rows and names for the same records, so the known_names
 *    digest is the same on both; private and soft-deleted pages stay out under a remote read policy.
 *  - Fails when: an engine drops a name source, keeps a deleted page or reads past the policy.
 *  - Seam: none (typed method only). The Rust arm holds the member as raw_sql and ends on the typed refusal.
 */
import { describe, expect } from 'bun:test';
import type { PageInput } from '../../src/core/types.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms } from './harness.ts';
import { canonicalPeople } from '../../src/core/ops/known-names.ts';

const { parityTest } = parityArms(testBackends());
const page = (type: string, title: string, frontmatter: Record<string, unknown> = {}): PageInput =>
  ({ type: type as never, title, compiled_truth: `${title} body`, timeline: '', frontmatter });

describe('engine parity: known names', () => {
  parityTest(
    'listKnownNames returns titles, frontmatter aliases, handles, page aliases and retirement, within the policy',
    { methods: ['putPage', 'softDeletePage', 'setPageAliases', 'listKnownNames'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'other');
      await engine.putPage('people/bob-example', page('person', 'Bob Example', { twitter: 'bob_ex' }), { sourceId: 'other' });
      await engine.putPage('people/alice-example', page('person', 'Alice Example', { aliases: ['Ali Example'], x_handle: '@alice_ex' }));
      await engine.putPage('people/old-erin-example', page('person', 'Erin Old-Example', { merged_into: 'people/erin-example' }));
      await engine.putPage('people/dana-example', page('person', 'Dana Example', { visibility: 'private' }));
      await engine.putPage('people/gone-example', page('person', 'Gone Example'));
      await engine.softDeletePage('people/gone-example');
      await engine.putPage('companies/acme-example', page('company', 'Acme Example'));
      await engine.setPageAliases('people/alice-example', 'default', ['allie example']);
      const types = { types: ['person'], per_source: [] };
      const all = canonicalPeople(await engine.listKnownNames({ sourceIds: ['default', 'other'], types }));
      const remote = canonicalPeople(await engine.listKnownNames({ sourceIds: ['default'], types, policy: { excludePrivate: true } as never }));
      const view = (people: typeof all) => people.map(p => [p.source_id, p.slug, p.former ?? false, p.names.map(n => `${n.kind}:${n.text}`)]);
      expect(view(all)).toEqual([
        ['default', 'people/alice-example', false, ['title:Alice Example', 'alias:Ali Example', 'alias:allie example', 'handle:@alice_ex']],
        ['default', 'people/dana-example', false, ['title:Dana Example']],
        ['default', 'people/old-erin-example', true, ['title:Erin Old-Example']],
        ['other', 'people/bob-example', false, ['title:Bob Example', 'handle:@bob_ex']],
      ]);
      expect(view(remote).map(r => r[1])).toEqual(['people/alice-example', 'people/old-erin-example']);
      return { all: view(all), remote: view(remote) };
    },
  );
});
