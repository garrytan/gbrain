/**
 * GST-3058 census companion: a write request records whether its caller read as the owner (WriteAuthority.ownerReads),
 * and a stored write judges the pages it reads by that record. The record only copies the caller's owner flag
 * (CallerAccess.owner); it never switches on the owner's wider reads (CallerAccess.ownerReads, read through
 * ownerWidened()), which only dispatch sets for a direct remote call. So:
 *  - the recorded value is the caller's owner flag whether or not the owner's wider reads were on for the request;
 *  - the stored write reads as the owner through the writer read policy's owner flag (owner-only lineage), and every
 *    read it makes, policy rendering included, runs with the owner's wider reads off.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import type { WriteAuthority } from '../src/core/persistence/model.ts';
import type { WriterReadPolicy } from '../src/core/engine-sql/remote-links.ts';
import { renderWriterReadPolicy } from '../src/core/engine-sql/remote-links.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runAccess } from '../src/commands/access.ts';
import { bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { submissionAuthority } from '../src/core/persistence/authority.ts';
import { storedWriterSubjectReadings } from '../src/core/persistence/page-visibility.ts';
import { currentCallerAccess, ownerWidened, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';

const OWNER = 'alice-example';
const SLUG = 'notes/owner-reads-example';
const MISSING = 'notes/owner-reads-missing';
const SETUP_MS = 120_000;

let engine: BrainEngine;
let incarnation: string;
const ownerToken = { token: '', id: '' };
const unboundToken = { token: '', id: '' };

async function cli(args: string[]): Promise<void> {
  const spy = spyOn(console, 'log').mockImplementation(() => {});
  try { await runAccess(engine, [...args, '--json']); } finally { spy.mockRestore(); }
}

async function mint(name: string, member?: string): Promise<{ token: string; id: string }> {
  const minted = await mintLegacyToken(engine, { name, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['default'] });
  if (member) await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
  return { token: minted.token, id: minted.id };
}

async function ctxFor(token: string): Promise<OperationContext> {
  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const auth = await provider.verifyAccessToken(token) as unknown as AuthInfo;
  return { engine, config: { engine: 'pglite' }, sourceId: 'default', auth, remote: true, dryRun: false,
    logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
}

/** The caller access in effect, as the owner-widening census reads it. */
const widening = () => ({ owner: currentCallerAccess().owner, ownerReads: currentCallerAccess().ownerReads === true, widened: ownerWidened() });

beforeAll(async () => {
  const pglite = new PGLiteEngine();
  await pglite.connect({ engine: 'pglite' } as never);
  await pglite.initSchema();
  engine = pglite;
  await cli(['member', 'add', OWNER]);
  await setOwner(engine, OWNER);
  Object.assign(ownerToken, await mint('owner-reads-owner', OWNER));
  Object.assign(unboundToken, await mint('owner-reads-unbound'));
  [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation FROM sources WHERE id='default'");
}, SETUP_MS);

afterAll(async () => { await engine.disconnect(); }, SETUP_MS);

describe('WriteAuthority.ownerReads copies the caller owner flag and never switches on the owner widening', () => {
  test('the recorded owner read is CallerAccess.owner, whether or not dispatch switched the owner\'s wider reads on; the request\'s caller access is left as it was', async () => {
    const seen: Array<Record<string, unknown>> = [];
    for (const [who, token] of [['owner', ownerToken.token], ['unbound', unboundToken.token]] as const) {
      const ctx = await ctxFor(token);
      for (const owner of [true, false]) {
        for (const ownerReads of [true, false]) {
          await withCallerAccess({ owner, ownerReads }, async () => {
            const before = widening();
            const authority = await submissionAuthority(ctx, 'put_page', 'default', incarnation, SLUG);
            seen.push({ who, owner, ownerReads, recorded: authority.ownerReads, before, after: widening() });
          });
        }
      }
    }
    for (const row of seen) {
      expect(row).toEqual({ ...row, recorded: row.owner, after: row.before });
      expect(row.before).toEqual({ owner: row.owner, ownerReads: row.ownerReads, widened: row.owner === true && row.ownerReads === true });
    }
    expect(seen).toHaveLength(8);
  }, SETUP_MS);

  test('a stored write recorded as the owner reads through the writer policy owner flag; the owner\'s wider reads stay off for every read it makes, policy rendering included', async () => {
    const ctx = await ctxFor(ownerToken.token);
    const authority: WriteAuthority = await withCallerAccess({ owner: true, ownerReads: true }, () => submissionAuthority(ctx, 'put_page', 'default', incarnation, SLUG));
    expect(authority.ownerReads).toBe(true);
    // Every policy the stored write hands the engine, with the caller access at the call.
    const calls: Array<{ method: string; policy: WriterReadPolicy; at: ReturnType<typeof widening> }> = [];
    const spies = (['readLinkTargetPages', 'readPageHiddenFromWriter'] as const).map(method => {
      const original = (engine[method] as (...a: unknown[]) => Promise<unknown>).bind(engine);
      return spyOn(engine, method).mockImplementation((async (...args: unknown[]) => {
        calls.push({ method, policy: args[2] as WriterReadPolicy, at: widening() });
        return original(...args);
      }) as never);
    });
    try {
      // The stored write runs as the persistence consumer runs it: without the request's caller record.
      const readings = storedWriterSubjectReadings(engine as never, authority, 'default');
      expect(typeof readings).toBe('function');
      for (const slug of [SLUG, MISSING]) await (readings as (slug: string) => Promise<boolean>)(slug);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call.at).toEqual({ owner: false, ownerReads: false, widened: false });
    // Rendered, each policy reads as the owner (owner-only lineage) with the wider reads off: the identities are read
    // inside the rendering's own caller access, so a getter there sees what the rendered text was built under.
    const rendered: Array<ReturnType<typeof widening>> = [];
    for (const { policy } of calls) {
      expect(policy.owner).toBe(true);
      const probe = { ...policy, get identities() { rendered.push(widening()); return policy.identities; } } as WriterReadPolicy;
      renderWriterReadPolicy(probe, 'p', true);
    }
    expect(rendered.length).toBeGreaterThan(0);
    for (const at of rendered) expect(at).toEqual({ owner: true, ownerReads: false, widened: false });
  }, SETUP_MS);
});
