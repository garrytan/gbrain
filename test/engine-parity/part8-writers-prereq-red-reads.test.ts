/**
 * Engine parity: the served effect reads keep working on an effect whose stored JSON holds
 * serde_json's reserved RawValue name as a key.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: after an effect is stored with data that holds `$serde_json::private::RawValue` as a key (first, beside a longer key,
 *     nested one and two levels down), the claim read (selectClaimableEffect), the gate read (readMirrorGateRows) and the state read
 *     (readRemirrorEffects) return the stored row exactly as PGLite and Postgres return it (data byte for byte, in jsonb key order),
 *     a claim stamp on it leaves the reads working, an unrelated plain effect is still claimed, and a reopen reads the same.
 *  2. Regression: the Rust store keeps each effect as one JSON row and decodes it through serde_json's generic Value visitor, which
 *     treats an object whose first key is the reserved name as a raw JSON value. Data stored beside a longer key is rewritten with the
 *     reserved key first after the first Rust write of that row (the claim stamp), and every later effect read, of any request, then
 *     fails with rust_store_unreadable ("a stored record is not valid JSON"). A fixed writer alone leaves that stored row unreadable.
 *  3. Why existing coverage misses it: the writer cases of part8-writers-prereq-red-effects read the stored data once, before any later
 *     Rust write of the same row; effect-settle-direct and part7-exact21 never put the reserved name in effect data.
 *  4. Seam: none. Real engines, real request and effect rows; the PGLite arm is file-backed so the reopen is a real one.
 *
 * Red tests only: the fix waits for a ruling. Each case is meant to be red on the Rust arm and green on PGLite and Postgres. A case's
 * failure message lists every step that diverged. The `first` placement cannot be stored through insertRemirrorEffects on Rust (the write
 * is refused or rewritten before any read), so its read steps are reached through the beside-longer-key case, which is the same stored
 * shape after the first Rust rewrite.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { attempt, HOST, PLACEMENTS, seedRequest, text, tokenUuid, VALUES, withReopenStore } from './part8-writers-prereq-fixtures.ts';
import { parityArms, type ParityBackend } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** jsonb's key order (shorter key first, then by bytes), applied at every level; what PGLite and Postgres return. */
function jsonbOrder(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(jsonbOrder);
  if (v === null || typeof v !== 'object') return v;
  const keys = Object.keys(v as object).sort((a, b) => Buffer.byteLength(a) - Buffer.byteLength(b) || Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return Object.fromEntries(keys.map((k) => [k, jsonbOrder((v as Record<string, unknown>)[k])]));
}
const exact = (v: unknown): string => JSON.stringify(jsonbOrder(v));

/** The claim read's row reduced to the fields a claimer uses, with data and claim owner as JSON text; or `error <code>: <message>`. */
async function claimRead(engine: BrainEngine, dead: readonly string[]): Promise<{ shown: string; id: string }> {
  let id = '';
  const shown = await attemptText(async () => {
    const row = await engine.selectClaimableEffect<{ id: string | number; request_id: string; kind: string; state: string; data: unknown; claim_owner?: unknown }>(HOST, dead);
    if (!row) return 'none';
    id = String(row.id);
    return `${row.request_id} ${row.kind} ${row.state} data=${text(row.data)} owner=${text(row.claim_owner ?? null)}`;
  });
  return { shown, id };
}
async function gateRead(engine: BrainEngine, request: string): Promise<string> {
  return attemptText(async () => (await engine.readMirrorGateRows([request])).map((r) => `${r.request_id} ${r.state} data=${text(r.data)}`).join(' | ') || 'none');
}
async function stateRead(engine: BrainEngine, request: string): Promise<string> {
  return attemptText(async () => (await engine.readRemirrorEffects(request)).map((r) => `${r.kind} ${r.state} code=${r.error_code} recovering=${r.recovering} parked=${r.parked} skipped=${JSON.stringify(r.skipped)}`).join(' | ') || 'none');
}
async function attemptText(run: () => Promise<string>): Promise<string> {
  let out = '';
  const outcome = await attempt(async () => { out = await run(); });
  return outcome === 'ok' ? out : outcome;
}

interface Want { claim: string; gate: string; states: string }
/** What every read must return for one request's mirror effect (and its git effect) in `state`, holding `data`. */
function want(request: string, state: 'queued' | 'running', data: unknown, owner: unknown | null): Want {
  const mirror = `${request} withdrawal-mirror ${state} data=${exact(data)} owner=${exact(owner)}`;
  return { claim: mirror, gate: `${request} ${state} data=${exact(data)}`,
    states: `git queued code=null recovering=false parked=false skipped=[] | withdrawal-mirror ${state} code=null recovering=false parked=false skipped=[]` };
}

/** Reads the three effect reads of `request` (the claim read offered `dead` owner keys) and reports each mismatch with the step's name. */
async function readsMatch(engine: BrainEngine, step: string, request: string, dead: readonly string[], w: Want): Promise<string[]> {
  const problems: string[] = [];
  const claim = await claimRead(engine, dead);
  if (claim.shown !== w.claim) problems.push(`${step}: selectClaimableEffect returned ${claim.shown}, expected ${w.claim}`);
  const gate = await gateRead(engine, request);
  if (gate !== w.gate) problems.push(`${step}: readMirrorGateRows returned ${gate}, expected ${w.gate}`);
  const states = await stateRead(engine, request);
  if (states !== w.states) problems.push(`${step}: readRemirrorEffects returned ${states}, expected ${w.states}`);
  return problems;
}

const PLAIN = { plain: 1 };
let caseNumber = 0;

/**
 * Stores `data` as a request's effect, reads it (queued), stamps a claim with a dead owner, reads it again (running), stores an unrelated plain
 * effect and reads that; then reopens and repeats every read. One request per case so a stored row that Rust cannot read stops only that case.
 */
async function effectReadProblems(engine: BrainEngine, backend: ParityBackend, data: Record<string, unknown>, n: number): Promise<string[]> {
  const problems: string[] = [];
  const request = await seedRequest(engine, backend, n);
  const written = await attempt(() => engine.insertRemirrorEffects(request, 'default', data));
  if (written !== 'ok') problems.push(`insertRemirrorEffects: ${written}`);
  const queued = want(request, 'queued', data, null);
  problems.push(...await readsMatch(engine, 'queued', request, [], queued));

  const first = await claimRead(engine, []);
  const token = tokenUuid(n);
  const owner = { pid: n, nonce: 'n', start: 's' };
  const claimOwner = { token, owner };
  const dead = [`${n}:n:s`];
  const stamped = first.id === '' ? 'no effect id from the claim read' : await attempt(() => engine.stampEffectClaim({ id: first.id, token, ownerJson: JSON.stringify(claimOwner) }));
  if (stamped !== 'ok') problems.push(`stampEffectClaim: ${stamped}`);
  const running = want(request, 'running', data, claimOwner);
  if (stamped === 'ok') problems.push(...await readsMatch(engine, 'running (claim stamped by a dead owner)', request, dead, running));

  // An unrelated request with plain data: the claim read must still offer it while the first request's claim is live.
  const other = await seedRequest(engine, backend, n + 500);
  const otherWritten = await attempt(() => engine.insertRemirrorEffects(other, 'default', PLAIN));
  if (otherWritten !== 'ok') problems.push(`insertRemirrorEffects (unrelated): ${otherWritten}`);
  const unrelated = want(other, 'queued', PLAIN, null);
  const otherClaim = await claimRead(engine, []);
  if (otherClaim.shown !== unrelated.claim) problems.push(`unrelated plain effect: selectClaimableEffect returned ${otherClaim.shown}, expected ${unrelated.claim}`);
  const otherGate = await gateRead(engine, other);
  if (otherGate !== unrelated.gate) problems.push(`unrelated plain effect: readMirrorGateRows returned ${otherGate}, expected ${unrelated.gate}`);

  await engine.reconnect();
  if (stamped === 'ok') problems.push(...await readsMatch(engine, 'after reopen, running', request, dead, running));
  const afterClaim = await claimRead(engine, []);
  if (afterClaim.shown !== unrelated.claim) problems.push(`after reopen, unrelated plain effect: selectClaimableEffect returned ${afterClaim.shown}, expected ${unrelated.claim}`);
  const afterGate = await gateRead(engine, other);
  if (afterGate !== unrelated.gate) problems.push(`after reopen, unrelated plain effect: readMirrorGateRows returned ${afterGate}, expected ${unrelated.gate}`);
  return problems;
}

parityTest('effect reads after a plain effect is stored, claimed and reopened (control: nothing reserved in the data)', { methods: ['insertWriteRequestGroup', 'insertRemirrorEffects', 'selectClaimableEffect', 'stampEffectClaim', 'readMirrorGateRows', 'readRemirrorEffects', 'reconnect', 'connect', 'disconnect'], timeout: 120000 },
  async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    const problems = await effectReadProblems(engine, backend, { busy_streak: 1 }, ++caseNumber);
    expect(problems).toEqual([]);
    return problems;
  }));

for (const p of PLACEMENTS) {
  for (const [label, value] of VALUES) {
    const data = (): Record<string, unknown> => p.make(value);
    parityTest(`effect reads return a stored effect that holds a reserved key (${p.name}, ${label}) exactly, after a claim stamp and after a reopen`, { methods: ['insertWriteRequestGroup', 'insertRemirrorEffects', 'selectClaimableEffect', 'stampEffectClaim', 'readMirrorGateRows', 'readRemirrorEffects', 'reconnect', 'connect', 'disconnect'], timeout: 120000 },
      async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
        const problems = await effectReadProblems(engine, backend, data(), ++caseNumber);
        expect(problems).toEqual([]);
        return problems;
      }));
  }
}
