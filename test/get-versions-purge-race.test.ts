/**
 * Declared fail-closed race in get_versions: between the history read and the
 * body projection, a purge can remove the page's row, so no source resolves to
 * filter the version body against (federated scope, live row gone). The body
 * must blank rather than return the raw stored text — the PR's promise — while
 * a caller who can read every cited page keeps the exact current bytes.
 *
 * The race is simulated deterministically by intercepting the one page-row
 * lookup the body projection makes (the same query the purge would starve).
 *
 * Seams: real op handlers under the `--as` composition and a remote token,
 * PGLite always, Postgres when DATABASE_URL is set.
 */
import { beforeAll, afterAll, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, memberIdentity } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { operationsByName } from '../src/core/operations.ts';
import { withCallerAccess, __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';

const OWNER = 'owner-example';
const UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/race-private';
const PARENT = 'people/race-citation-parent';
const SECRET = 'canary-race-secret';
const DETAIL = 'canary-race-detail';
const CITATION = `- **2025-06-18** | ${HIDDEN} — ${SECRET}\n  ${DETAIL}`;
const PUBLIC_LEAD = 'public race lead line';

// The exact query get_versions' body projection uses to resolve each version's live page row.
const VERSION_ROWS_SQL = 'LEFT JOIN page_versions pv';

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  const asPreview = async (params: Record<string, unknown>): Promise<unknown> => {
    const identity = (await memberIdentity(engine, UNLISTED)).identity;
    const ctx = {
      engine, sourceId: '__all__', remote: false, dryRun: false,
      config: { engine: engine.kind, embedding_disabled: true } as never,
      logger: { info() {}, warn() {}, error() {} } as never,
      accessIdentity: identity, applyRemoteReadPolicy: true,
    } as unknown as OperationContext;
    return withCallerAccess({
      identity, applyRemoteReadPolicy: true, hidePrivate: true, owner: false, lineage: false,
      ownerReadsRestricted: false, audienceKindMembers: [], labelledOnly: false, privateReadableSources: [],
    }, () => operationsByName.get_versions!.handler(ctx, params));
  };

  /** Simulate the purge race: the body projection's page-row lookup finds nothing. */
  const withPurgedPageRows = async (run: () => Promise<unknown>): Promise<unknown> => {
    const original = engine.executeRaw.bind(engine);
    const spy = spyOn(engine, 'executeRaw').mockImplementation(async (sql: string, params: unknown[]) =>
      sql.includes(VERSION_ROWS_SQL) ? [] : original(sql, params as never[]) as never);
    try {
      return await run();
    } finally {
      spy.mockRestore();
    }
  };

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    await addMember(engine, OWNER);
    await addMember(engine, UNLISTED);
    await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();

    await engine.putPage(HIDDEN, {
      type: 'note', title: 'Private citation source', compiled_truth: 'The source is private.', timeline: '',
      frontmatter: { readable_by: [OWNER, 'reader-example'] },
    }, { sourceId: 'default' });
    await engine.putPage(PARENT, {
      type: 'note', title: 'Race citation parent',
      compiled_truth: `# Public heading\n\n${PUBLIC_LEAD}\n\n## Citation section\n\n${CITATION}`,
      timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await engine.createVersion(PARENT, { sourceId: 'default' });
  }, 180_000);
  afterAll(async () => { await close(); });

  test(`get_versions blanks a version body when a purge race leaves no source to filter against (${kind})`, async () => {
    const raced = await withPurgedPageRows(() => asPreview({ slug: PARENT, include_body: true })) as Array<Record<string, unknown>>;
    expect(Array.isArray(raced)).toBe(true);
    expect(raced.length).toBeGreaterThan(0);
    for (const version of raced) {
      // Fail closed: the body blanks instead of returning the raw stored text.
      expect(version.compiled_truth).toBe('');
    }
    expect(JSON.stringify(raced)).not.toContain(SECRET);
    expect(JSON.stringify(raced)).not.toContain(DETAIL);
  }, 180_000);

  test(`get_versions without the race still filters a member preview through the live page's source (${kind})`, async () => {
    const clean = await asPreview({ slug: PARENT, include_body: true }) as Array<Record<string, unknown>>;
    expect(clean.length).toBeGreaterThan(0);
    for (const version of clean) {
      expect(String(version.compiled_truth)).not.toContain(SECRET);
      expect(String(version.compiled_truth)).not.toContain(DETAIL);
      expect(String(version.compiled_truth)).toContain(PUBLIC_LEAD);
    }
  }, 180_000);
}
