// SCRATCH (not committed): census of raw SQL a remember / put_pages reaches on PGLite, from admission through settle.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { submitRememberMutation } from '../src/core/persistence/memory-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { configureGateway } from '../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { openRustBrain } from './engine-parity/rust-arm.ts';
const RUST = process.env.ZZ_RUST === '1';

const RAW = new Set(['executeRaw', 'executeRawDirect']);
const WRAP = new Set(['transaction', 'transactionDirect', 'withReservedConnection']);
type Hit = { phase: string; member: string; sql: string; at: string[] };
const hits: Hit[] = [];
let phase = 'setup';

function frames(): string[] {
  const s = new Error().stack!.split('\n').slice(2);
  return s.filter(l => l.includes('/src/') && !l.includes('zz-tick1')).slice(0, 4)
    .map(l => l.replace(/^.*\/src\//, 'src/').replace(/\)$/, '').trim());
}
function census(engine: BrainEngine): BrainEngine {
  return new Proxy(engine, {
    get(t, k, r) {
      const v = Reflect.get(t, k, r);
      if (typeof v !== 'function' || typeof k !== 'string') return v;
      if (RAW.has(k)) return (...a: unknown[]) => { hits.push({ phase, member: k, sql: String(a[0]).replace(/\s+/g, ' ').slice(0, 140), at: frames() }); return v.apply(t, a); };
      if (RUST && !RAW.has(k) && !WRAP.has(k)) return (...a: unknown[]) => { const at = frames(); const note = (e: any) => { if (e?.code === 'engine_capability_missing') hits.push({ phase, member: 'REFUSED:' + k, sql: String(e.message).slice(0, 140), at }); throw e; };
        try { const o = v.apply(t, a); return o && typeof o.then === 'function' ? o.then((x: unknown) => x, note) : o; } catch (e) { return note(e); } };
      if (WRAP.has(k)) return (...a: unknown[]) => v.apply(t, a.map(x => typeof x === 'function' ? (h: BrainEngine, ...rest: unknown[]) => (x as Function)(census(h), ...rest) : x));
      return v.bind(t);
    },
  });
}

let lite: PGLiteEngine;
let engine: BrainEngine;
const sourceId = 'default';
const ctx = (remote = false): OperationContext => ({ engine, remote, sourceId, config: { engine: engine.kind }, dryRun: false,
  logger: { info() {}, warn() {}, error() {} } } as never);

beforeAll(async () => {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  lite = RUST ? (await openRustBrain()).engine as never : new PGLiteEngine(); if (!RUST) { await lite.connect({}); await lite.initSchema(); }
  await registerLocalWriter(lite, 'cli'); await registerLocalWriter(lite, 'stdio');
  engine = census(lite);
}, 120_000);
afterAll(async () => { await disposePersistenceConsumer(engine).catch(() => {}); await (lite as any).disconnect(); });

test('census', async () => {
  phase = 'remember-1';
  const a = await submitRememberMutation(ctx(), { fact: 'Alice prefers green tea', entity: 'people/alice-example', content_origin: 'user_said', provenance: 'census' }, (RUST ? 3_000 : 20_000)).catch((e: unknown) => ({ status: String(e).slice(0, 200) }));
  phase = 'remember-supersede';
  const b = await submitRememberMutation(ctx(), { fact: 'Alice prefers black coffee', entity: 'people/alice-example', content_origin: 'user_said', provenance: 'census', replaces: Number((a as any).id ?? (a as any).fact_id ?? 1) }, (RUST ? 3_000 : 20_000)).catch((e: unknown) => ({ status: String(e).slice(0, 200) }));
  phase = 'put_pages';
  let c: unknown;
  try { c = await operationsByName.put_pages!.handler(ctx(), { request_id: crypto.randomUUID(), pages: [{ slug: 'notes/census-example', content: '---\ntype: note\ntitle: Census\n---\n# Census\n\nBody.\n' }] }); } catch (e) { c = String(e); }
  phase = 'idle';
  await Bun.sleep(1500);
  const summary = new Map<string, { count: number; phases: Set<string>; sql: string; at: string[] }>();
  for (const h of hits) {
    const key = `${h.member} ${h.at[0]}`; (h as any).m = h.member;
    const s = summary.get(key) ?? { count: 0, phases: new Set(), sql: h.sql, at: h.at };
    s.count++; s.phases.add(h.phase); summary.set(key, s);
  }
  const out = [...summary.entries()].map(([k, s]) => ({ member: k.split(' ')[0], key: k, count: s.count, phases: [...s.phases], sql: s.sql, at: s.at }));
  writeFileSync(RUST ? '/var/tmp/c1/census/tick1-rust.json' : '/var/tmp/c1/census/tick1.json', JSON.stringify({ results: { a: (a as any).status, b: (b as any).status, c }, sites: out }, null, 1));
  expect(out.length).toBeGreaterThanOrEqual(0);
}, 120_000);
