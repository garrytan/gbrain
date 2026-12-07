/**
 * The enforced member CLI (GBRAIN_ENFORCED_MEMBER) asks the output guard's read before every write
 * (enforced-member.ts hiddenSlugsNamed, asked of no slugs). When that read is refused or cannot look the member up, the
 * write must stop; a swallowed error would let the write commit unguarded.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Protects: checkEnforcedWrite for remember and for put_page rejects with the error the member lookup raised
 *     (engine_capability_missing from an engine that refuses the read, access_identity_unavailable from a lookup that
 *     failed), and an ordinary lookup still lets both through.
 *  2. Fails when: hiddenSlugsNamed turns a refusal or an identity error into "no record" so the write is checked as allowed.
 *  3. Existing coverage: test/engine-parity/enforced-member-reads.test.ts and test/held-row-writeback-2891.test.ts
 *     (the allowed path); neither makes the lookup fail after the member's access is resolved.
 *  4. Seams: readLiveMember is stubbed on a PGLite engine after the member's access was resolved once.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { checkEnforcedWrite, enforcedAccess, ENFORCED_MEMBER_ENV } from '../src/cli/enforced-member.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { opError } from '../src/core/ops/contract.ts';
import { withEnv } from './helpers/with-env.ts';

const MEMBER = 'member-example';
const ENTITY = 'notes/open-example';

describe('the enforced member write check fails closed when the member lookup fails', () => {
  let engine: PGLiteEngine;
  const realLookup = PGLiteEngine.prototype.readLiveMember;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1), ($2) ON CONFLICT DO NOTHING', [MEMBER, 'owner-example']);
    await setOwner(engine, 'owner-example'); // a named owner makes every record build look the bound member up
    await importFromContent(engine, ENTITY, '---\ntype: note\ntitle: Open example\n---\n# Open example\n\nBody.\n', { noEmbed: true });
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); });

  const stubLookup = (e: BrainEngine, error: Error | null) => {
    (e as { readLiveMember: unknown }).readLiveMember = error ? async () => { throw error; } : realLookup.bind(e);
  };
  const remember = () => checkEnforcedWrite(engine, 'remember', 'remember', { fact: 'A fact', entity: ENTITY, provenance: 'test' }, 'default');
  const put = () => checkEnforcedWrite(engine, 'put', 'put_page', { slug: ENTITY, content: '---\ntype: note\ntitle: Open example\n---\n# Open example\n\nBody.\n' }, 'default');
  const failure = (run: () => Promise<unknown>) => run().then(() => 'allowed', (e: { code?: string }) => e.code ?? String(e));

  const refusals: Array<[string, () => Error]> = [
    ['engine_capability_missing', () => opError('engine_capability_missing', 'The engine refuses this read.', 'Run it on another engine.')],
    ['access_identity_unavailable', () => opError('access_identity_unavailable', 'The member could not be looked up.', 'Retry in a few seconds.')],
  ];
  for (const [expected, make] of refusals) {
    test(`remember and put_page reject with ${expected} when the member lookup raises it`, async () => {
      await withEnv({ [ENFORCED_MEMBER_ENV]: MEMBER }, async () => {
        __resetPrivateVisibilityCacheForTests();
        stubLookup(engine, null);
        await enforcedAccess(engine, 'put'); // the member's access is resolved and cached while the lookup works
        expect(await failure(remember)).toBe('allowed');
        expect(await failure(put)).toBe('allowed'); // control: the same checks pass while the lookup answers
        __resetPrivateVisibilityCacheForTests();
        stubLookup(engine, make());
        try {
          expect(await failure(remember)).toBe(expected);
          expect(await failure(put)).toBe(expected);
        } finally { stubLookup(engine, null); }
      });
    });
  }
});
