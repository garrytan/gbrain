/**
 * Shared fixtures for the part 8 writers-prerequisite red tests: the reserved-key shapes, a call recorder, a file-backed
 * reopen helper and the effect seeding the settle writers need.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { WriteRequestGroupInsert } from '../../src/core/engine-sql/persistence-journal.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { ParityBackend, ParityContext } from './harness.ts';

/** serde_json's private name for its raw-value wrapper: its generic Value visitor treats an object whose FIRST key this is as a raw JSON value. */
export const RESERVED = '$serde_json::private::RawValue';
/** Longer than RESERVED, so jsonb (length, then bytes) stores RESERVED before it. */
export const LONG = 'a-key-that-is-longer-than-the-reserved-name';

/** `"0"` is re-parsed by serde (silent rewrite to the number 0), `"not JSON"` and an object value are refused. */
export const VALUES: ReadonlyArray<readonly [string, unknown]> = [['zero', '0'], ['notjson', 'not JSON'], ['object', { inner: 1 }]];

export interface Placement { name: string; make: (v: unknown) => Record<string, unknown> }
/** (a) reserved key first in JS order, (b) first only after the jsonb reorder, (c) nested one and two levels down. */
export const PLACEMENTS: readonly Placement[] = [
  { name: 'first', make: (v) => ({ [RESERVED]: v }) },
  { name: 'beside-longer-key', make: (v) => ({ [LONG]: 1, [RESERVED]: v }) },
  { name: 'nested', make: (v) => ({ outer: { [RESERVED]: v } }) },
  { name: 'nested-deep', make: (v) => ({ outer: { deeper: { [RESERVED]: v } } }) },
];

/** What one call did: 'ok', or `error <code>: <message>`. */
export async function attempt(run: () => Promise<unknown>): Promise<string> {
  try { await run(); return 'ok'; } catch (e) {
    const err = e as { code?: string; message?: string };
    return `error ${err.code ?? 'none'}: ${String(err.message ?? e).slice(0, 160)}`;
  }
}

/** A stored value as JSON text, whether the engine returned it as text or parsed. */
export function text(v: unknown): string { return typeof v === 'string' ? v : JSON.stringify(v); }
/** Same value, whatever the key order; `stored` is JSON text ('' means no row). */
export function same(want: unknown, stored: string): boolean {
  try { return stored !== '' && isDeepStrictEqual(want, JSON.parse(stored)); } catch { return false; }
}

/** File-backed PGLite is essential: `reconnect` on the harness's in-memory arm is a no-op. */
export async function withReopenStore<T>(backend: ParityBackend, ctx: ParityContext, run: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const opened = ctx.unconnectedEngine();
  const dir = backend === 'pglite' ? mkdtempSync(join('/var/tmp/', 'p8-writers-red-')) : null;
  const config = dir ? { ...opened.config, database_path: dir } : opened.config;
  try {
    await opened.engine.connect(config);
    // Postgres shares the already initialized arm schema; its per-case reset removes config rows.
    if (backend !== 'postgres') await opened.engine.initSchema();
    return await run(opened.engine);
  } finally {
    await opened.engine.disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/** One expectation per probe; a list of every mismatch so one run names all of them. */
export interface Probe { label: string; outcome: string; stored: string; reopened: string }
export function judge(probes: readonly Probe[], expected: (label: string) => unknown): string[] {
  const problems: string[] = [];
  for (const p of probes) {
    const want = expected(p.label);
    if (p.outcome !== 'ok') problems.push(`${p.label}: call ${p.outcome}`);
    if (!same(want, p.stored)) problems.push(`${p.label}: stored ${p.stored}, expected ${JSON.stringify(want)}`);
    if (!same(want, p.reopened)) problems.push(`${p.label}: after reopen ${p.reopened}, expected ${JSON.stringify(want)}`);
  }
  return problems;
}

export const HOST = 'c1000000-0000-4000-8000-000000000001';
export function requestUuid(n: number): string { return `a8000000-0000-4000-8000-${String(n).padStart(12, '0')}`; }
export function tokenUuid(n: number): string { return `b8000000-0000-4000-8000-${String(n).padStart(12, '0')}`; }

export function worktreeUuid(n: number): string { return `d8000000-0000-4000-8000-${String(n).padStart(12, '0')}`; }

/** A persistence worktree row (setup only: no engine member writes one), so a request can carry a worktree id. */
export async function seedWorktree(engine: BrainEngine, backend: ParityBackend, id: string): Promise<void> {
  if (backend === 'rust') await (engine as unknown as RustEngine).openStore('insertWriteRequestGroup').brain.insertWorktree({ id, ownerHostId: HOST });
  else await engine.executeRaw('INSERT INTO persistence_worktrees(id,owner_host_id) VALUES ($1::uuid,$2::uuid)', [id, HOST]);
}

/** Where a seeded request sits: a worktree and a sync group name make it a follower `claimFollowers` can claim. */
export interface RequestPlace { worktreeId: string; group: string }

/** One queued write request (no effects yet); its id. */
export async function seedRequest(engine: BrainEngine, backend: ParityBackend, n: number, extraKeys: readonly string[] = [], place?: RequestPlace): Promise<string> {
  const key = `p8wb-effect-${n}`;
  let incarnation: string;
  if (backend === 'rust') {
    const { brain } = (engine as unknown as RustEngine).openStore('insertWriteRequestGroup');
    incarnation = (await brain.readSourceState('default')).incarnation;
    await brain.lockPersistenceCounters([key, ...extraKeys]);
  } else {
    incarnation = (await engine.readSourceMembership('default'))!.incarnation;
    await engine.lockPersistenceCounters([key, ...extraKeys]);
  }
  const requestId = requestUuid(n);
  const group: WriteRequestGroupInsert = { principalKind: 'local_cli', principalId: requestId, operation: 'put', sourceId: 'default',
    sourceIncarnation: incarnation, worktreeId: place?.worktreeId ?? null, topologyGeneration: null, authority: { attestedOp: 'fixture' },
    admitterVersion: 'fixture', admitterHostId: null, counterKeys: [key, ...extraKeys], items: [{
      requestId, pageId: null, slug: `notes/p8wb-${n}`, digest: 'fixture', intent: place ? { kind: 'put', group: place.group } : { kind: 'put' }, intentBytes: 10,
      terminalReservation: 1000, clientRequestId: null }] };
  const [row] = await engine.insertWriteRequestGroup(group);
  return row!.id;
}

/** Claims every effect the claim read still offers, so the next seeded effect is the only claimable one (a parked mirror frees its git effect). */
export async function drainClaimable(engine: BrainEngine): Promise<void> {
  for (let k = 0; k < 20; k++) {
    const row = await engine.selectClaimableEffect<{ id: string | number }>(HOST, []);
    if (!row) return;
    await engine.stampEffectClaim({ id: String(row.id), token: tokenUuid(900 + k), ownerJson: '{}' });
  }
  throw new Error('fixture: the claim read never ran dry');
}

/** One request with its withdrawal-mirror effect (and the git effect), seeded with `data`; the request and effect ids. */
export async function seedEffect(engine: BrainEngine, backend: ParityBackend, n: number, data: Record<string, unknown>): Promise<{ request: string; effect: string; token: string }> {
  await drainClaimable(engine);
  const request = await seedRequest(engine, backend, n);
  await engine.insertRemirrorEffects(request, 'default', data);
  const claimable = await engine.selectClaimableEffect<{ id: string | number; request_id: string }>(HOST, []);
  if (!claimable || claimable.request_id !== request) throw new Error(`fixture: expected the claim read to pick request ${request}, got ${JSON.stringify(claimable?.request_id)}`);
  return { request, effect: String(claimable.id), token: tokenUuid(n) };
}

/** The withdrawal-mirror data the gate read returns for `request`, as JSON text ('' when no row; `error <code>: ...` when the read refuses). */
export async function mirrorData(engine: BrainEngine, request: string): Promise<string> {
  let out = '';
  const outcome = await attempt(async () => { const [row] = await engine.readMirrorGateRows([request]); out = row ? text(row.data) : ''; });
  return outcome === 'ok' ? out : outcome;
}

/** One write and the served read of what it stored. `again` is a second write run after the first reopen (a repeat or merge path). */
export interface Item { label: string; write: () => Promise<unknown>; read: () => Promise<unknown>; again?: () => Promise<unknown>; mergedWant?: unknown }

async function readText(read: () => Promise<unknown>): Promise<string> {
  let out = '';
  const outcome = await attempt(async () => { out = text(await read()); });
  return outcome === 'ok' ? out : outcome;
}

/** Writes every item, reads it, reopens (`engine.reconnect`), reads it again; then runs each `again`, reads, and reopens once more. */
export async function runItems(engine: BrainEngine, items: readonly Item[]): Promise<Probe[]> {
  const first: Array<{ item: Item; outcome: string; stored: string }> = [];
  for (const item of items) first.push({ item, outcome: await attempt(item.write), stored: await readText(item.read) });
  await engine.reconnect();
  const probes: Probe[] = [];
  for (const f of first) probes.push({ label: f.item.label, outcome: f.outcome, stored: f.stored, reopened: await readText(f.item.read) });
  const repeats = items.filter((i) => i.again);
  if (repeats.length === 0) return probes;
  const second: Array<{ item: Item; outcome: string; stored: string }> = [];
  for (const item of repeats) second.push({ item, outcome: await attempt(item.again!), stored: await readText(item.read) });
  await engine.reconnect();
  for (const s of second) probes.push({ label: `${s.item.label} (repeat)`, outcome: s.outcome, stored: s.stored, reopened: await readText(s.item.read) });
  return probes;
}
