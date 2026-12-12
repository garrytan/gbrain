/**
 * A local `--as <member>` preview's source floor and one-snapshot read, in the brain server's per-member policy.
 *
 * 1. Protects: a `--as` preview (remote mark off, caller access record with `applyRemoteReadPolicy`) that names pages by id,
 *    or steps the exact-scan cursor, is cut to the member's own source floor: a personal source bound to someone else is
 *    never answered, however open the page is; the brain owner's preview keeps every source; a preview of the member the
 *    source is bound to keeps it. A remote member's rule is unchanged (its grant decides; a remote caller with no grant
 *    and no claim reads no page by id), and so is the trusted local caller. In multi-user mode a preview's guarded read runs
 *    in one rolled-back snapshot as a remote caller's does; the retrieval stamp (a side write) never does and is never guarded
 *    for a preview.
 * 2. Fails on: a preview that reads a personal source of another member; a floor that cuts the owner's preview or the bound
 *    member's own preview; a remote member or a remote caller with no grant that changed; a preview read that skips the
 *    snapshot; a preview stamp that was snapshotted or refused.
 * 3. Seam: the real engine under `remoteMemberPolicy` (PGLite, and Postgres when DATABASE_URL is set). The "multi-user"
 *    engine is the real one with `multiuser` set and `transaction` counted. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { memberClaimOf, withMemberClaim } from '../src/core/member-claim.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { remoteMemberPolicy } from '../src/core/rust-engine/served/remote-member-policy.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { bindMemberSource } from '../src/core/access/member-sources.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

type Who = 'remote' | 'remote-no-grant' | 'alice-preview' | 'bob-preview' | 'owner-preview' | 'local';
interface Fixture { engine: BrainEngine; name: string; openId: number; diaryId: number; claim: ReturnType<typeof memberClaimOf> }

const fixtures: Fixture[] = [];
const closers: Array<() => Promise<void>> = [];
const dataDir = mkdtempSync(join(tmpdir(), 'gbrain-preview-floor-'));

const preview = (identity: string[], owner: boolean) => ({ identity, audience: null, audienceIdentities: [], hidePrivate: !owner, owner, applyRemoteReadPolicy: true, privateReadableSources: [] });
const remote = { identity: ['member:alice-example'], audience: null, audienceIdentities: [], hidePrivate: true };

function as<T>(who: Who, claim: Fixture['claim'], fn: () => Promise<T>): Promise<T> {
  switch (who) {
    case 'local': return fn();
    case 'alice-preview': return withCallerAccess(preview(['member:alice-example'], false) as never, fn);
    case 'bob-preview': return withCallerAccess(preview(['member:bob-example'], false) as never, fn);
    case 'owner-preview': return withCallerAccess(preview([], true) as never, fn);
    case 'remote': return withRemoteCaller(true, () => withCallerAccess(remote as never, () => withMemberClaim(claim, fn)));
    case 'remote-no-grant': return withRemoteCaller(true, () => withCallerAccess(remote as never, () => withMemberClaim(null, fn)));
  }
}

async function outcome(run: () => Promise<unknown>): Promise<string> {
  try { await run(); return 'answered'; } catch (e) { const err = e as { code?: string; reason?: string }; return `${err.code}:${err.reason}`; }
}

const target = (engine: BrainEngine, member: keyof BrainEngine & string) => remoteMemberPolicy(engine, member,
  function (this: BrainEngine, ...args: unknown[]) { return (this[member] as unknown as (...a: unknown[]) => Promise<unknown>).apply(this, args); } as never);

beforeAll(async () => {
  const engines: Array<{ name: string; engine: BrainEngine }> = [];
  const backends = testBackends();
  if (backends.includes('pglite')) {
    const engine = new PGLiteEngine();
    await engine.connect({ database_path: dataDir }); await engine.initSchema(); engines.push({ name: 'pglite', engine });
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engines.push({ name: 'postgres', engine: pg.engine }); closers.push(pg.close);
  }
  for (const { name, engine } of engines) {
    for (const id of ['alice-example', 'bob-example']) {
      await engine.executeRaw(`INSERT INTO access_members (id, email, kind) VALUES ($1, $2, 'person')`, [id, `${id}@example.test`]);
    }
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('bob-notes', 'bob-notes', '{}'::text::jsonb)`, []);
    await bindMemberSource(engine, 'bob-example', 'bob-notes');
    await engine.putPage('notes/open', { type: 'note', title: 'Open widget', compiled_truth: 'Open widget.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await engine.putPage('notes/diary', { type: 'note', title: 'Diary widget', compiled_truth: 'Diary widget.', timeline: '', frontmatter: {} }, { sourceId: 'bob-notes' });
    const idOf = async (slug: string, sourceId: string) => Number((await engine.getPage(slug, { sourceId }))!.id);
    const claim = memberClaimOf({ auth: { clientId: 'client-alice', principal: { kind: 'legacy_token', id: 'client-alice' }, allowedSources: ['default'] }, sourceId: 'default' });
    fixtures.push({ engine, name, openId: await idOf('notes/open', 'default'), diaryId: await idOf('notes/diary', 'bob-notes'), claim });
  }
}, 180_000);

afterAll(async () => {
  for (const { engine } of fixtures) await engine.disconnect().catch(() => undefined);
  for (const close of closers) await close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('a --as preview applies the member\'s own source floor to page-id reads and the scan step', () => {
  test('a personal source bound to another member is refused; the owner and the bound member keep it', async () => {
    for (const f of fixtures) {
      const read = (who: Who, id: number) => outcome(() => as(who, f.claim, () => target(f.engine, 'readPageDateFieldsByIds')([id])));
      const refused = 'permission_denied:read_out_of_scope';
      const table = {
        alicePreviewDiary: await read('alice-preview', f.diaryId),
        alicePreviewOpen: await read('alice-preview', f.openId),
        bobPreviewDiary: await read('bob-preview', f.diaryId),
        ownerPreviewDiary: await read('owner-preview', f.diaryId),
        localDiary: await read('local', f.diaryId),
        // The remote controls: the claim's grant decides, unchanged by the preview rule.
        remoteGrantedOpen: await read('remote', f.openId),
        remoteGrantedDiary: await read('remote', f.diaryId),
        remoteNoGrantOpen: await read('remote-no-grant', f.openId),
      };
      expect({ backend: f.name, ...table }).toEqual({ backend: f.name, alicePreviewDiary: refused, alicePreviewOpen: 'answered', bobPreviewDiary: 'answered',
        ownerPreviewDiary: 'answered', localDiary: 'answered', remoteGrantedOpen: 'answered', remoteGrantedDiary: refused, remoteNoGrantOpen: refused });
    }
  });

  test('the scan step steps past a personal source of another member for the preview only', async () => {
    for (const f of fixtures) {
      const step = async (who: Who, after: number) => ((await as(who, f.claim, () => target(f.engine, 'nextLivePageAfter')(after))) as { slug: string } | null)?.slug ?? null;
      const table = {
        alicePast: await step('alice-preview', f.openId), bobPast: await step('bob-preview', f.openId),
        ownerPast: await step('owner-preview', f.openId), localPast: await step('local', f.openId),
      };
      expect({ backend: f.name, ...table }).toEqual({ backend: f.name, alicePast: null, bobPast: 'notes/diary', ownerPast: 'notes/diary', localPast: 'notes/diary' });
    }
  });

  test('in multi-user mode a preview read runs in one rolled-back snapshot; the stamp never does and is not guarded', async () => {
    for (const f of fixtures) {
      let transactions = 0;
      const multi = Object.create(f.engine) as BrainEngine;
      Object.defineProperty(multi, 'multiuser', { value: true });
      Object.defineProperty(multi, 'transaction', { value: (...args: unknown[]) => { transactions++; return (f.engine.transaction as (...a: unknown[]) => Promise<unknown>).apply(f.engine, args); } });
      const count = async (who: Who, member: keyof BrainEngine & string, args: unknown[]) => {
        transactions = 0;
        const result = await outcome(() => as(who, f.claim, () => target(multi, member)(...args)));
        return `${result}/${transactions}`;
      };
      const table = {
        previewRead: await count('alice-preview', 'readPageDateFieldsByIds', [[f.openId]]),
        remoteRead: await count('remote', 'readPageDateFieldsByIds', [[f.openId]]),
        localRead: await count('local', 'readPageDateFieldsByIds', [[f.openId]]),
        previewStamp: await count('alice-preview', 'bumpPageRetrievals', [[f.diaryId]]),
      };
      expect({ backend: f.name, ...table }).toEqual({ backend: f.name, previewRead: 'answered/1', remoteRead: 'answered/1', localRead: 'answered/0', previewStamp: 'answered/0' });
    }
  });
});
