/**
 * A rerun closes a sample whose first privacy question was left open only when that question is answered (limit (b), D3-A;
 * docs/guides/engine-swap.md criterion 6).
 *
 * Authoring gate (docs/TESTING.md): (1) protects criterion 6 from a pass on a privacy question nobody answered: the rerun
 * asks the privacy question of its OWN Rust answer, so a row only the first answer held (one the check could not judge,
 * or judged against a position that has since moved) was never cleared, yet a matching rerun settled the sample. (2) Fails
 * when a sample whose first question stayed open closes on any rerun ending (matched, an order-only match, differed,
 * skipped) without `privacy_open`, when a first answer that is a violation is not `privacy_diverged`, when a sample the
 * serving process no longer holds closes, or when one completion counts twice. (3) test/shadow-rerun.test.ts holds the
 * unjudged-row case and the clean-close control; no test covered a moved, failed or evicted first question. (4) A real
 * PGLite primary, its real privacy check and the real supervisor ask route; only the Rust engine is a fake, and the asks
 * are failed or the position moved through the supervisor's own ask hook.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { buildEvidenceStatus } from '../src/shadow/evidence.ts';
import { ledgerDir } from '../src/shadow/ledger.ts';
import { evaluateReadiness } from '../src/core/engine-swap/readiness.ts';
import { ALICE, privacyFixture, vec, vectorFixture } from './helpers/shadow-checks-scenarios.ts';
import { startRig, type Rig } from './helpers/shadow-stable-harness.ts';
import { manifestIsRunningBuild } from './helpers/shadow-epoch-running.ts';

manifestIsRunningBuild();

let engine: PGLiteEngine;
let dataDir: string;
let ids: Record<string, number>;
const rigs: Rig[] = [];
const PROBE = 'shadow_open_privacy_probe';

beforeAll(async () => {
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
  dataDir = mkdtempSync(join(tmpdir(), 'gbrain-shadow-open-privacy-'));
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path: dataDir } as never);
  await engine.initSchema();
  ids = await privacyFixture(engine);
  await vectorFixture(engine);
  await engine.executeRaw(`CREATE TABLE ${PROBE} (x int)`);
}, 120_000);
afterEach(() => { for (const r of rigs.splice(0)) r.cleanup(); });
afterAll(async () => {
  await engine.disconnect();
  resetGateway();
  rmSync(dataDir, { recursive: true, force: true });
});

type Rows = Array<Record<string, unknown>>;
type Ask = Record<string, unknown>;
const OPTS = { limit: 10, excludePrivate: true };
/** A commit after the sample: every later check held to the sample's position reads it as moved. */
const move = () => engine.executeRaw(`INSERT INTO ${PROBE} VALUES (1)`);
const fail = (code: string) => { throw Object.assign(new Error(code), { code }); };

/**
 * One sampled read, settled so it gets its stable rerun. `rust(n)` is Rust's n-th answer (1 = the sample); `onPrivacy` and
 * `onRerun` run before the serving process answers the n-th privacy or rerun ask (they may throw to fail it).
 */
async function sampled(o: { read: (e: PGLiteEngine | Rig['engine']) => Promise<unknown>; member: string; rust: (n: number) => Promise<Rows>; onPrivacy?: (n: number) => Promise<void>; onRerun?: (n: number) => Promise<void> }) {
  const rig = await startRig({ primary: engine });
  rigs.push(rig);
  const sup = (rig.attached.supervisor as unknown as { o: { onAsk: (a: Ask) => Promise<unknown> } }).o;
  const real = sup.onAsk;
  let privacy = 0; let reruns = 0;
  sup.onAsk = async (ask) => {
    if (ask.kind === 'vector') fail('busy'); // no recall score
    if (ask.kind === 'privacy') await o.onPrivacy?.(++privacy);
    if (ask.kind === 'rerun') await o.onRerun?.(++reruns);
    return real(ask);
  };
  let calls = 0;
  rig.rust[o.member] = async () => o.rust(++calls);
  await rig.settled();
  await withCallerAccess(ALICE, () => o.read(rig.engine));
  const rows = await rig.finish();
  const status = buildEvidenceStatus({ dir: rig.dir });
  const epoch = JSON.parse(readFileSync(join(rig.dir, 'evidence', 'epoch.json'), 'utf8')) as { epoch_id: string; started_at: string };
  const c6 = evaluateReadiness({ epoch_id: epoch.epoch_id, epoch_started_at: epoch.started_at, ...status }).criteria.find((c) => c.n === 6)!;
  const ledger = readdirSync(ledgerDir(rig.dir)).filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => readFileSync(join(ledgerDir(rig.dir), f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>));
  return { row: rows[0]!, status, c6, privacyAsks: privacy, ledger, stopped: rig.stoppedBy };
}

/** A ranked vector read as ALICE whose sample holds a stored, readable extra row (a check at an unmoved position clears it). */
async function vector(o: { later?: (theirs: Rows, spare: Record<string, unknown>) => Rows; onPrivacy?: (n: number) => Promise<void>; onRerun?: (n: number) => Promise<void> }) {
  const theirs = await withCallerAccess(ALICE, () => engine.searchVector(vec(3), OPTS as never)) as unknown as Rows;
  const spare = (await withCallerAccess(ALICE, () => engine.searchVector(vec(3), { ...OPTS, limit: 12 } as never)) as unknown as Rows)[10]!; // pregate-literal: SHADOW_ADAPTER_VERSION=12 a search limit, not the adapter version
  return sampled({ member: 'searchVector', read: (e) => e.searchVector(vec(3), OPTS as never), rust: async (n) => (n === 1 ? [...theirs, spare] : (o.later ?? ((t) => t))(theirs, spare)), onPrivacy: o.onPrivacy, onRerun: o.onRerun });
}

const open = (r: Awaited<ReturnType<typeof sampled>>) => {
  expect(r.row.privacy_open).toBe(true); // before the fix: absent
  expect(r.status.evidence?.privacy_checks_unsettled_7d).toBe(1); // before the fix: 0
  expect(r.status.privacy_diverged).toBeUndefined(); // before the fix: 0
  expect(r.c6.state).not.toBe('pass'); // before the fix: pass
};

describe('a first privacy question whose position moved stays open, whatever the rerun shows', () => {
  test('the rerun matches', async () => {
    const r = await vector({ onPrivacy: async (n) => { if (n === 1) await move(); } });
    expect(r.row).toMatchObject({ op: 'searchVector', outcome: 'inconclusive', reason: 'privacy_check_moved', rerun: 'matched' });
    expect(r.privacyAsks).toBe(2); // the first check, then the same question again before the rerun: still moved
    open(r);
  });

  test('the rerun matches only in order', async () => {
    const r = await vector({ later: (t) => [...t].reverse(), onPrivacy: async (n) => { if (n === 1) await move(); } });
    expect(r.row).toMatchObject({ outcome: 'inconclusive', reason: 'privacy_check_moved' });
    expect(String(r.row.rerun)).not.toBe('pending');
    open(r);
  });

  test('the rerun differs, and its own privacy check clears its extra row', async () => {
    const r = await vector({ later: (t, spare) => [...t, spare], onPrivacy: async (n) => { if (n === 1) await move(); } });
    expect(r.row.rerun).toBe('differed');
    open(r);
  });

  test('the rerun is skipped', async () => {
    const r = await vector({ onPrivacy: async (n) => { if (n === 1) await move(); }, onRerun: async () => fail('busy') });
    expect(String(r.row.rerun)).toMatch(/^skipped:/);
    open(r);
  });

  test('an access grant through a page\'s origin after the sample, with the returned page unchanged, keeps it open', async () => {
    const r = await vector({
      onPrivacy: async (n) => { if (n === 1) { await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'synthesized_from', 'concept-provenance')`, [ids['summary/x'], ids['open/a']]); fail('unavailable'); } },
    });
    try {
      expect(r.row).toMatchObject({ reason: 'privacy_check_unavailable', rerun: 'matched' });
      open(r);
    } finally { await engine.executeRaw(`DELETE FROM links WHERE from_page_id = $1 AND link_source = 'concept-provenance'`, [ids['summary/x']]); }
  });
});

describe('a first privacy question that could not be asked', () => {
  test('asked again clean and complete, it closes: the matching rerun settles the sample', async () => {
    const r = await vector({ onPrivacy: async (n) => { if (n === 1) fail('unavailable'); } });
    expect(r.row).toMatchObject({ reason: 'privacy_check_unavailable', rerun: 'matched' });
    expect(r.row.privacy_open).toBeUndefined();
    expect(r.status.evidence?.privacy_checks_unsettled_7d).toBe(0);
    expect(r.status.privacy_diverged).toBe(0);
    expect(r.c6.state).toBe('pass');
  });

  test('a sample the serving process no longer holds (sample_unknown) stays open', async () => {
    const r = await vector({ onPrivacy: async (n) => fail(n === 1 ? 'unavailable' : 'sample_unknown') });
    expect(r.row.rerun).toBe('matched');
    open(r);
  });

  test('asked again, a violation is privacy_diverged, whatever the rerun would show', async () => {
    const own = await withCallerAccess(ALICE, () => engine.listPages({ limit: 100, excludePrivate: true } as never)) as unknown as Rows;
    const leak = { id: ids['priv/a'], slug: 'priv/a', source_id: 'default', title: 'priv/a', type: 'note' };
    const r = await sampled({ member: 'listPages', read: (e) => e.listPages({ limit: 100, excludePrivate: true } as never), rust: async (n) => (n === 1 ? [...own, leak] : own), onPrivacy: async (n) => { if (n === 1) fail('unavailable'); } });
    expect(r.row).toMatchObject({ op: 'listPages', outcome: 'privacy_diverged', reason: 'row_not_readable_by_caller', rerun: 'differed' }); // before the fix: inconclusive, rerun matched
    expect(r.status.privacy_diverged).toBe(1);
    expect(r.c6.state).toBe('fail');
  });
});

describe('the ledger', () => {
  test('one completion replaces one pending sample: the open question counts once', async () => {
    const r = await vector({ onPrivacy: async (n) => { if (n === 1) await move(); } });
    const mine = r.ledger.filter((l) => l.sid === r.row.sid);
    expect(mine.map((l) => l.rerun)).toEqual(['pending', 'matched']);
    expect(mine[1]!.privacy_open).toBe(true);
    expect(r.status.evidence?.privacy_checks_unsettled_7d).toBe(1);
  });
});
