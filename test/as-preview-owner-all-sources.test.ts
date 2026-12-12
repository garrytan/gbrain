/**
 * `gbrain <read> --source __all__ --as <owner>` spans every live source, as the owner's own key and the trusted local
 * caller do. The CLI builds the `__all__` anchor itself (makeContext, a flag tier carries no federated list), and an
 * owner preview has no hidden personal source, so the preview's source rewrite never ran: the literal `__all__` stayed
 * on the context and the read filtered on a source that does not exist, returning nothing. A member's preview of the
 * same flag spans its floor (the sources its key reads), never the brain, and a remote caller's literal still fails
 * closed. Each case runs the same op as the preview (composed the way the CLI composes it, test/helpers/as-cli.ts) and
 * the trusted local caller side by side.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { bindMemberSource } from '../src/core/access/member-sources.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const OTHER = 'carol-example';
const TEAM = 'team-example';
const PERSONAL = 'dm-carol-example';
const SLUGS = { default: 'notes/zq-default', [TEAM]: 'notes/zq-team', [PERSONAL]: 'notes/zq-carol' } as const;

for (const kind of testBackends()) {
  describe(`--as <owner> --source __all__ (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      for (const id of [TEAM, PERSONAL]) {
        await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`, [id]);
      }
      for (const m of [OWNER, MEMBER, OTHER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      await bindMemberSource(engine, OTHER, PERSONAL);
      for (const [sourceId, slug] of Object.entries(SLUGS)) {
        await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug} body.`, timeline: '' }, { sourceId });
      }
    }, 120_000);
    afterAll(async () => { await close?.(); });

    const slugsOf = (text: string): string[] => Object.values(SLUGS).filter(s => text.includes(s)).sort();
    const as = async (member: string, params: Record<string, unknown>) => slugsOf(asText(await asCliCall(engine, member, 'find_pages', { pattern: 'notes/*', ...params })));
    const local = async (params: Record<string, unknown>) =>
      slugsOf(asText(await dispatchToolCall(engine, 'find_pages', { pattern: 'notes/*', ...params }, { remote: false, sourceId: '__all__' } as never)));

    test('the owner preview of --source __all__ reads every live source, as the trusted local caller does', async () => {
      const all = Object.values(SLUGS).sort();
      expect(await local({})).toEqual(all);
      expect(await as(OWNER, { source: '__all__' })).toEqual(all);
    });

    test('controls: the owner preview with no flag, or with __all__ as the source_id param, reads every live source', async () => {
      const all = Object.values(SLUGS).sort();
      expect(await as(OWNER, {})).toEqual(all);
      expect(await as(OWNER, { source_id: '__all__' })).toEqual(all);
    });

    test('a member preview of --source __all__ spans its floor, never another member\'s personal source', async () => {
      expect(await as(MEMBER, { source: '__all__' })).toEqual([SLUGS.default, SLUGS[TEAM]].sort());
    });
  });
}
