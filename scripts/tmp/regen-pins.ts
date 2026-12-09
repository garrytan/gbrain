// Render the new SQL text + params for every changed pin case and write
// them to /var/tmp/new-pins.json for the pin-file update.
import * as fs from 'node:fs';
import * as fr from '/code/garrytan/gbrain/src/core/engine-sql/facts-recall.ts';
import * as ft from '/code/garrytan/gbrain/src/core/engine-sql/facts-trust.ts';
import * as cc from '/code/garrytan/gbrain/src/core/facts/contested-claims.ts';
const cap: Array<{ sql: string; params: unknown[] }> = [];
const raw = (async (sql: string, params: unknown[] = []) => { cap.push({ sql, params }); return []; }) as never;
const tx = (async (fn: (r: unknown) => Promise<unknown[]>) => { cap.length = 0; return await fn(raw); }) as never;
const memberEngine = (fn: (spec: unknown) => Promise<unknown>) => ({ listContestedProposalPairs: fn } as never);
const scopeA = { sourceId: 's1', worldOnly: false, excludePrivate: false } as never;
const scopeB = { sourceIds: ['s1', 's2'], worldOnly: true, excludePrivate: true, minTrust: 'user_confirmed', suppressFlagged: true } as never;
const VEC = { literal: '[0,0.1,0.2,0.3]', type: 'vector', model: 'openai:text-embedding-3-large', dims: 4 };
const HALFVEC = { literal: '[0,0.1,0.2,0.3]', type: 'halfvec', model: 'm', dims: 4 };
const slots = [{ source_id: 's1', entity_slug: 'people/x', dimension: 'role' }, { source_id: 's1', entity_slug: 'people/y', dimension: 'city' }];
const pairs = [{ source_id: 's1', entity_slug: 'people/x' }, { source_id: 's1', entity_slug: 'people/y' }];

const out: Record<string, { sql: string; params: unknown[] }> = {};
async function show(key: string, fn: () => Promise<unknown>) {
  cap.length = 0;
  await fn();
  out[key] = { sql: cap[0]!.sql, params: cap[0]!.params };
}

await show('listSlotRows|one source', () => fr.listSlotRows(raw, scopeA, slots));
await show('listSlotRows|remote, trust floor, two sources', () => fr.listSlotRows(raw, scopeB, slots));
await show('listPoolUnbackedKeys|one source', () => fr.listPoolUnbackedKeys(raw, scopeA, ['people/x', 'people/y'], 5));
await show('listPoolUnbackedKeys|remote, trust floor, two sources', () => fr.listPoolUnbackedKeys(raw, scopeB, ['people/x', 'people/y'], 5));
await show('listCallOffCueFacts|one source', () => fr.listCallOffCueFacts(raw, scopeA, pairs));
await show('listCallOffCueFacts|remote, trust floor, two sources', () => fr.listCallOffCueFacts(raw, scopeB, pairs));
await show('listPoolEntityPairs|no filters', () => fr.listPoolEntityPairs(raw, scopeA, {} as never));
await show('listPoolEntityPairs|remote, trust floor, every filter', () => fr.listPoolEntityPairs(raw, scopeB, { minTrust: 'user_confirmed' } as never));
const nearest = (v: unknown, extra: unknown) => fr.listNearestFacts(raw, null, { scope: scopeA, vector: v, declared: false, limit: 7, ...(extra as object) } as never);
await show('listNearestFacts|column without declared dimensions', () => nearest(VEC, {}));
await show('listNearestFacts|column with declared dimensions', () => nearest(VEC, { declared: true }));
await show('listNearestFacts|halfvec column', () => nearest(HALFVEC, { declared: true }));
await show('listNearestFacts|hnsw iterative scan off: only ef_search is set', () => nearest(VEC, { hnswIterativeScan: 'off' }));
await show('listNearestFacts|hnsw iterative scan strict_order: version read, settings read, settings set, select, settings reset', () => nearest(VEC, { hnswIterativeScan: 'strict_order' }));
await show('listContestedProposalPairs|local', () => cc.withDecideContested(memberEngine(async s => { await raw('', []); return []; }) as never, [1, 2], { remote: false, excludePrivate: false } as never));
await show('listContestedProposalPairs|remote, private hidden', () => cc.withDecideContested(memberEngine(async s => { await raw('', []); return []; }) as never, [1, 2], { remote: true, excludePrivate: true } as never));
await show('listContestedProposalPairs|remote, trust floor', () => cc.withDecideContested(memberEngine(async s => { await raw('', []); return []; }) as never, [1, 2], { remote: true, excludePrivate: false, eligibility: { floor: 'user_confirmed', suppressFlagged: true } } as never));
fs.writeFileSync('/var/tmp/new-pins.json', JSON.stringify(out, null, 1));
console.log('WROTE ' + Object.keys(out).length + ' pins');
