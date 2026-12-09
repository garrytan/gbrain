/**
 * BrainEngine parity — `readSourcesNotReadable`, the unscoped remote-read guard.
 *
 * Contract: a readable source that has a live visible page answers false; a readable source with no eligible page
 * while another non-archived source has one answers true. Active world facts count only when requested, and a remote
 * read excludes private pages and pages in an owner-only source. The result is the same on PGLite, PostgreSQL and a
 * Rust store that serves the typed member.
 *
 * Regression: the guard used to be exercised only through callers that swallowed the direct result. A source-flag
 * fixture makes both sides of its remote page policy observable rather than treating an empty corpus as coverage.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withEngineScope } from '../../src/core/engine-scope.ts';
import { noteSchemaVersion } from '../../src/core/migrate-pending.ts';
import { LATEST_SCHEMA_VERSION } from '../../src/core/schema-migrations/latest.generated.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const page = (title: string, frontmatter: Record<string, unknown> = {}) =>
  ({ type: 'note' as const, title, compiled_truth: title, timeline: '', frontmatter });

describe('engine parity: sources not readable', () => {
  parityTest('uses live pages, active world facts and the remote source/page visibility floor', {
    methods: ['putPage', 'insertFact', 'readSourcesNotReadable'],
  }, async (engine: BrainEngine, backend) => {
    // These explicit false/true source flags ensure the remote floor checks a source policy, not an empty-only corpus.
    await createSource(engine, backend, 'readable-public', { owner_only: false });
    await createSource(engine, backend, 'readable-empty', { owner_only: false });
    await createSource(engine, backend, 'readable-private', { owner_only: false });
    await createSource(engine, backend, 'facts-only', { owner_only: false });
    await createSource(engine, backend, 'other-public', { owner_only: false });
    noteSchemaVersion(engine, LATEST_SCHEMA_VERSION);

    await engine.putPage('notes/other', page('Other'), { sourceId: 'other-public' });
    await engine.putPage('notes/public', page('Public'), { sourceId: 'readable-public' });
    await engine.putPage('notes/private', page('Private', { visibility: 'private' }), { sourceId: 'readable-private' });

    const read = (source: string, facts = false, excludePrivate = true) =>
      engine.readSourcesNotReadable([source], { facts, excludePrivate });
    const beforeFacts = { ignored: await read('facts-only'), counted: await read('facts-only', true) };
    await engine.insertFact({
      fact: 'An active world fact makes this source readable for fact callers.', kind: 'fact', entity_slug: null,
      visibility: 'world', source: 'parity', embedding: null,
    } as never, { source_id: 'facts-only' });

    const out = {
      public: await read('readable-public'),
      empty: await read('readable-empty'),
      facts: { before: beforeFacts, after: { ignored: await read('facts-only'), counted: await read('facts-only', true) } },
      private: { local: await read('readable-private', false, false), remote: await read('readable-private') },
    };
    // Once a brain holds owner-only data, the legacy closed form hides every remote page. Under the schema-backed
    // form it hides only this source's page. Create it last so the preceding rows still distinguish private visibility.
    await createSource(engine, backend, 'readable-owner', { owner_only: true });
    await engine.putPage('notes/owner', page('Owner only'), { sourceId: 'readable-owner' });
    const ownerOnly = {
      local: await read('readable-owner', false, false),
      remote: await withEngineScope(engine, () => read('readable-owner')),
    };
    expect(out).toEqual({
      public: false,
      empty: true,
      facts: { before: { ignored: true, counted: true }, after: { ignored: true, counted: false } },
      private: { local: false, remote: true },
    });
    expect(ownerOnly).toEqual({ local: false, remote: true });
    return { ...out, ownerOnly };
  });
});
