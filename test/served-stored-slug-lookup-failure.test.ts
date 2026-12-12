/**
 * A stored-slug claim whose page lookup fails (served/stored-slug-claim.ts, session-calls.ts; Astra 6.3 round 18
 * finding M15).
 *
 * 1. Protects: the claim check tells a negative answer (no live page, so the write stores the normal form) from a
 *    lookup that failed (a store error, a cancelled read). A failed lookup ends the write with the lookup's error and
 *    nothing is dispatched; running it unscoped would address the normalized key instead of the stored spelling.
 * 2. Fails on: a check that turns a thrown lookup into "the claim does not hold", so the write runs scoped to no
 *    stored spelling; a transaction call that dispatches after its claim lookup threw.
 * 3. Existing coverage: served-stored-slug-claim-check.test.ts covers negative answers (no page, other source, deleted);
 *    rust-served-stored-slug-claim.serial.test.ts covers them end to end. Neither throws from the lookup.
 * 4. Seam: unit (a reader that throws), and a recording fake engine on a real owner server and a real loopback TCP listener.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { serveOwnerEngine, type OwnerEngineServer } from '../src/core/rust-engine/owner-ipc/server.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { connectServed, type ServedConnection } from '../src/core/rust-engine/served/client.ts';
import { storedSlugClaimHolds } from '../src/core/rust-engine/served/stored-slug-claim.ts';
import { OWNER_TOKEN_IDS_CONFIG_KEY } from '../src/core/rust-engine/served/auth.ts';
import type { ServedServerOptions } from '../src/core/rust-engine/served/session.ts';
import { currentStoredSlug, withStoredSlug } from '../src/core/utils.ts';

const TOKEN = 'gbrain_stored_slug_lookup_token';
const ownerInfo = { principal: { kind: 'legacy_token', id: 'tok-1' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null, attest: null };
const page = { type: 'note', title: 'T', compiled_truth: 'B.', timeline: '' };
const entitled = { access: null, claim: null, remote: false };
const SLUG = 'People/Alice';

let lookup: 'throws' | 'missing' | 'live' = 'live';
const ran: string[] = [];
let dir: string;
let server: OwnerEngineServer;
let listener: ServedListener;

const fake = {
  kind: 'rust', capabilities: new Set<string>(['persistence_journal']),
  getConfig: async (key: string) => key === OWNER_TOKEN_IDS_CONFIG_KEY ? JSON.stringify(['tok-1']) : null,
  transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
    ran.push('transaction:begin');
    const tx = {
      ...fake,
      readPageSnapshot: async (slug: string, opts: { sourceId: string }) => {
        ran.push(`lookup:${slug}`);
        if (lookup === 'throws') throw Object.assign(new Error('snapshot read failed: connection reset'), { code: 'store_unavailable' });
        return lookup === 'live' ? { page: { slug, source_id: opts.sourceId, deleted_at: null } } : null;
      },
      putPage: async (slug: unknown) => { ran.push(`tx.putPage:${String(slug)}:scope=${String(currentStoredSlug())}`); return { slug, tx: true }; },
    };
    try { const v = await fn(tx); ran.push('transaction:commit'); return v; } catch (e) { ran.push('transaction:rollback'); throw e; }
  },
} as unknown as BrainEngine;

const servedOpts: ServedServerOptions = {
  verify: { verify: async (_engine, token) => { if (token === TOKEN) return { ...ownerInfo }; throw new Error('Invalid token'); } },
  transactions: () => true,
  log: () => {},
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gbrain-stored-slug-lookup-'));
  server = (await serveOwnerEngine(fake, join(dir, 'owner.sock'), { served: servedOpts }))!;
  listener = await listenServed(server, { host: '127.0.0.1', port: 0 });
});
afterAll(async () => {
  await listener?.close();
  await server?.close();
  rmSync(dir, { recursive: true, force: true });
});

const open: ServedConnection[] = [];
afterEach(() => { for (const c of open.splice(0)) c.close(); ran.length = 0; lookup = 'live'; });

/** One scoped put of the stored spelling inside a transaction the client holds; the outcome and what the owner ran. */
async function scopedPut(): Promise<{ ok: boolean; error?: { code?: string }; ran: string[] }> {
  const c = await connectServed(`gbrain+tcp://127.0.0.1:${listener.port}`, { token: TOKEN });
  open.push(c);
  const ref = String(await c.txn('begin', {}));
  const out = await withStoredSlug(SLUG, () => c.request('call', 'putPage', [SLUG, page, { sourceId: 'default' }], { txn: ref }))
    .then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error: error as { code?: string } }));
  await c.txn('rollback', { txn: ref }).catch(() => undefined);
  return { ...out, ran: ran.filter(r => r.startsWith('lookup:') || r.startsWith('tx.putPage:')) };
}

describe('the stored-slug claim check, unit', () => {
  test('a lookup that throws is not a negative answer: the check rejects with the lookup\'s error', async () => {
    const boom = new Error('snapshot read failed');
    const engine = { readPageSnapshot: async () => { throw boom; } };
    const outcome = await storedSlugClaimHolds(engine, 'putPage', SLUG, [SLUG, page, { sourceId: 'default' }], entitled).then(v => ({ threw: false, v }), e => ({ threw: true, e }));
    expect(outcome).toEqual({ threw: true, e: boom });
  });

  test('a lookup that finds no page is a negative answer, not an error', async () => {
    const engine = { readPageSnapshot: async () => null };
    expect(await storedSlugClaimHolds(engine, 'putPage', SLUG, [SLUG, page, { sourceId: 'default' }], entitled)).toBe(false);
  });
});

describe('a scoped write inside a client transaction', () => {
  test('whose claim lookup fails is refused and never dispatched', async () => {
    lookup = 'throws';
    const out = await scopedPut();
    expect(out.ok).toBe(false);
    expect(out.ran).toEqual([`lookup:${SLUG}`]);
  });

  test('whose claim finds no live page still runs, unscoped (control: the negative answer is unchanged)', async () => {
    lookup = 'missing';
    expect(await scopedPut()).toMatchObject({ ok: true, ran: [`lookup:${SLUG}`, `tx.putPage:${SLUG}:scope=undefined`] });
  });

  test('whose claim finds the live page runs under the stored spelling (control)', async () => {
    lookup = 'live';
    expect(await scopedPut()).toMatchObject({ ok: true, ran: [`lookup:${SLUG}`, `tx.putPage:${SLUG}:scope=${SLUG}`] });
  });
});
