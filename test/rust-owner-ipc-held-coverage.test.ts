/**
 * Held-file coverage on a Rust owner client: a remote caller's search reports the held files SQL reports
 * (src/core/ops/search.ts `stampHeldHits`, src/core/persistence/held-reads.ts, src/core/rust-engine/owner-ipc/routes.ts).
 *
 * 1. Protects: a remote search through the owner client of a Rust brain (a second process) reads the per-source held-file
 *    counts through the owner (`readHeldCoverageRows` is a remote read, as on rust-engine/main 31dafce26a
 *    owner-ipc/routes.ts:88), so `retrieval.held_files`, `coverage.held_files` and the held_files notice match the
 *    engine itself. The read carries only the caller's own source scope (held-reads.ts readHeldCoverage).
 * 2. Fails on: the coverage read refused for a remote caller on the client, which search turns into a silent 0
 *    (ops/search.ts `.catch(() => ({ coverage: [], couldAffect: 0 }))`): no held files and no notice.
 * 3. Named limit (rust/README.md is not changed; HANDOFF Named limits 14 (a)): `readHeldHitRows` stays owner-local. It
 *    sends the hits' page ids and returns hold records (path, slug) with no caller check on the owner side, so on a
 *    client with hits `could_affect.held_files` is unknown (absent, never 0) where SQL counts it, and the notice has no
 *    "could match" count. The hits case pins that, and that the read is never sent, at the held stage (stampHeldHits):
 *    a search with hits on the client still stops earlier at readPageTrustRows (carry), which the last case pins. The
 *    end-to-end proof comes in the merged-tree run after carry lands those reads.
 * 4. Seam: the owner is the real PGLite engine behind a recording proxy on a real socket; the client is a stand-in engine
 *    with the real owner client installed (as rust-owner-ipc-remote-mark-tools.test.ts). The search operation handler runs
 *    under `remote: true`, so the client marks every member call remote.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { writeGitHold } from '../src/core/persistence/sync-holds.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { serveOwnerEngine, type OwnerEngineServer } from '../src/core/rust-engine/owner-ipc/server.ts';
import { connectOwner, installOwnerClient } from '../src/core/rust-engine/owner-ipc/client.ts';
import { OWNER_IPC_ROUTES } from '../src/core/rust-engine/owner-ipc/routes.ts';
import { withEnv } from './helpers/with-env.ts';
import { stampHeldHits } from '../src/core/persistence/held-reads.ts';
import { coverageRelevance } from '../src/core/search/retrieval-coverage.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { FACT_MATCH_STOPWORDS } from '../src/core/search/saved-facts-match.ts';

const sandbox = mkdtempSync(join(tmpdir(), 'gbrain-owner-held-coverage-'));
const brainHome = join(sandbox, 'home');
let engine: PGLiteEngine;
let owner: OwnerEngineServer;
let undo: () => void;
/** The client engine: a stand-in with the real owner client installed. */
let client: BrainEngine;
/** Members the owner ran for the client. */
const reached: string[] = [];
const search = operations.find(op => op.name === 'search')!;
const QUERY = 'acme-example renewal';
const SOURCE = 'held-a';

const isolated = <T>(fn: () => T | Promise<T>): Promise<T> =>
  withEnv({ GBRAIN_HOME: brainHome, DATABASE_URL: undefined, GBRAIN_CONTRIBUTOR_MODE: '1', GBRAIN_PROJECTION_READINESS_CACHE: '0' }, fn);

beforeAll(async () => isolated(async () => {
  mkdirSync(brainHome);
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.setConfig('search.mcp_keyword_only', 'true');
  await engine.executeRaw(`INSERT INTO sources(id,name,config) VALUES ('${SOURCE}','${SOURCE}','{}') ON CONFLICT DO NOTHING`);
  for (const [slug, type, title, text] of [
    ['companies/acme-example', 'company', 'Acme-example', 'acme-example renewal pricing and the contract terms'],
    ['notes/acme-example-call', 'note', 'Acme-example call', 'acme-example renewal call notes from the review'],
  ] as const) {
    await engine.putPage(slug, { type, title, compiled_truth: text, frontmatter: {} } as never, { sourceId: SOURCE } as never);
    await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: text, chunk_source: 'compiled_truth' }], { sourceId: SOURCE });
  }
  // One held new file whose path matches the query.
  const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id = $1', [SOURCE]);
  const path = 'notes/acme-example-renewal-draft.md';
  await engine.transaction(tx => writeGitHold(tx, {
    source_id: SOURCE, incarnation, path, source_path: path, slug: null, page_id: null, code: 'invalid_frontmatter',
    message: 'synthetic hold', upstream_version: null, observed_at: new Date().toISOString(), run_id: null, mode: 'legacy',
    meta: { recovery_version: 1 },
  } as never));
  const recorded = new Proxy(engine, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (typeof key !== 'string' || typeof value !== 'function' || !Object.hasOwn(OWNER_IPC_ROUTES, key)) return value;
      return (...args: unknown[]) => { reached.push(key); return (value as (...a: unknown[]) => unknown).apply(target, args); };
    },
  });
  owner = (await serveOwnerEngine(recorded as unknown as BrainEngine, join(sandbox, 'owner.sock')))!;
  const standIn = { kind: 'rust', capabilities: new Set<string>() };
  undo = installOwnerClient(standIn, await connectOwner(owner.socketPath));
  client = standIn as unknown as BrainEngine;
}), 120_000);
afterAll(async () => {
  undo?.();
  await owner?.close();
  await engine?.disconnect();
  rmSync(sandbox, { recursive: true, force: true });
}, 60_000);
beforeEach(() => { reached.length = 0; });

/** A remote search on `on` scoped to the held source: its held-file view (retrieval meta and the held_files notice). */
async function heldView(on: BrainEngine, query: string) {
  const notices: Array<{ code: string; why: string }> = [], meta: Record<string, any> = {};
  const ctx = {
    engine: on, config: { engine: 'pglite', embedding_disabled: true }, logger: { info() {}, warn() {}, error() {} }, dryRun: false,
    remote: true, sourceId: SOURCE,
    emitNotice: (notice: { code: string; why: string }) => { notices.push(notice); },
    emitResponseMeta: (key: string, value: unknown) => { meta[key] = value; },
  } as unknown as OperationContext;
  const results = await search.handler(ctx, { query }) as unknown[];
  const notice = notices.find(n => n.code === 'held_files');
  return { hits: results.length, held_files: meta.retrieval?.held_files, coverage: meta.retrieval?.coverage, notice: notice?.why ?? null };
}

describe('held-file coverage on an owner client, for a remote caller', () => {
  // Value: protects=a remote search through a Rust owner client reports the held files the engine reports; fails_when=the client refuses readHeldCoverageRows for a remote caller and search shows a silent 0; why_new=no owner-IPC test read held files; seam=real owner socket and client on a PGLite owner; no_claim=the hits' could_affect count
  test('a search with no hits reports the same held files, coverage and notice as the engine', () => isolated(async () => {
    const query = 'zzqx-unmatched-term';
    const sql = await heldView(engine, query);
    const viaOwner = await heldView(client, query);
    // Not vacuous: the engine reports the held file.
    expect(sql).toMatchObject({ hits: 0, held_files: [{ source_id: SOURCE, missing: 1, stale: 0 }], coverage: { held_files: 1, could_affect: { held_files: 1 } } });
    expect(sql.notice).toContain('Coverage is partial: sync holds 1 file(s)');
    expect(viaOwner).toEqual(sql);
    expect(reached).toContain('readHeldCoverageRows');
  }));

  // Value: protects=with hits, the client still reports held files and never sends readHeldHitRows; fails_when=the coverage read is refused, or the hit read crosses the owner socket with caller page ids; why_new=pins Named limits 14 (a); seam=stampHeldHits (the held stage of ops/search.ts) under the remote mark, because a search with hits on the client stops earlier at readPageTrustRows (carry); no_claim=SQL's could_affect count on the client
  test('with hits, the client reports the same held files; the hit count is unknown and the hit read stays local', () => isolated(async () => {
    const page = await engine.getPage('companies/acme-example', { sourceId: SOURCE } as never);
    const relevance = coverageRelevance([{ type: 'company', page_id: Number(page!.id) }], QUERY, undefined, FACT_MATCH_STOPWORDS, false);
    const stamp = (on: BrainEngine) => withRemoteCaller(true, () => stampHeldHits(on, [{ page_id: Number(page!.id) }], { sourceId: SOURCE }, relevance));
    const sql = await stamp(engine);
    reached.length = 0;
    const viaOwner = await stamp(client);
    // Not vacuous: the engine counts the held file whose path matches the query.
    expect(sql).toEqual({ coverage: [{ source_id: SOURCE, missing: 1, stale: 0 }], couldAffect: 1 });
    // The client shows the same coverage; the count is unknown (null), never 0, and the hit read is never sent.
    expect(viaOwner).toEqual({ coverage: sql.coverage, couldAffect: null });
    expect(reached).toEqual(['readHeldCoverageRows']);
  }));

  // Value: protects=the known stop is named, so the hits case above is read as engine-level only; fails_when=the stop moves (carry lands readPageTrustRows) and this pin must be replaced by an end-to-end search case; why_new=records why the hits case is not a search; seam=as the first case; no_claim=anything past the stop
  test('a search with hits on the client still stops at readPageTrustRows (carry), before the held stage', () => isolated(async () => {
    const error = await heldView(client, QUERY).then(() => null, (e: unknown) => e as Error & { code?: string; detail?: string });
    expect(error?.detail).toBe('member=readPageTrustRows capability=pages outcome=none written=nothing via=owner_ipc');
  }));
});
