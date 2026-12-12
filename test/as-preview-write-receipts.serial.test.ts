/**
 * A local `--as <member>` preview runs with `remote` false and the member's read policy. The write-receipt reads and
 * `whoami` decided what a reader gets on that bare flag, so the preview showed what the member's own key never gets:
 * the host paths and refresh commands of the saved summary files a forget left stale, the conflict audit's source
 * paths, request ids and conflicts for pages the member cannot read, receipts of a source outside the member's
 * default source, and the host's CLI readiness (the absolute gbrain binary and harness wiring). Each case runs one op
 * three ways (the member's remote key, the operator's `--as` preview composed as the CLI composes it, and the trusted
 * local caller): the preview must answer as the remote member does, and the trusted local caller keeps the whole view.
 *
 * Serial: it points GBRAIN_HOME at a scratch directory, which holds the local writer key and the compiled-views registry.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const WIKI = 'wiki-example';
const LIVE = 'notes/receipt-live-example';
const PRIVATE = 'notes/receipt-private-example';
const GONE = 'notes/receipt-gone-example';
const PRIVATE_SOURCE_PATH = 'inbox/receipt-private-example.md';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
type Arm = { backend: string; engine: BrainEngine; close: () => Promise<void>; write?: Caller; read?: Caller };
const arms: Arm[] = [];
const home = mkdtempSync(join(tmpdir(), 'gbrain-as-receipts-'));
const summaryFile = join(home, 'checkout-example', 'summary-example.md');
const priorHome = process.env.GBRAIN_HOME;

beforeAll(async () => {
  process.env.GBRAIN_HOME = home;
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  for (const backend of testBackends()) {
    if (backend === 'pglite') {
      const engine = new PGLiteEngine();
      await engine.connect({ engine: 'pglite' } as never);
      await engine.initSchema();
      arms.push({ backend, engine, close: () => engine.disconnect() });
    } else {
      arms.push({ backend, ...(await isolatedPersistencePostgres(process.env.DATABASE_URL!)) });
    }
  }
  for (const arm of arms) await seed(arm);
}, 180_000);

afterAll(async () => {
  if (priorHome === undefined) delete process.env.GBRAIN_HOME; else process.env.GBRAIN_HOME = priorHome;
  resetGateway();
  for (const arm of arms) await arm.close();
  rmSync(home, { recursive: true, force: true });
});

async function mint(engine: BrainEngine, name: string, scopes: string[]): Promise<Caller> {
  const minted = await mintLegacyToken(engine, { name, scopes, takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: name, principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', hasSourceGrant: false, scopes, readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
}

async function seed(arm: Arm): Promise<void> {
  const { engine } = arm;
  __resetPrivateVisibilityCacheForTests();
  await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": false}'::jsonb) ON CONFLICT (id) DO NOTHING`, [WIKI]);
  for (const m of [OWNER, MEMBER]) await addMember(engine, m);
  await setOwner(engine, OWNER);
  const put = (slug: string, title: string, frontmatter?: Record<string, unknown>) =>
    engine.putPage(slug, { type: 'note', title, compiled_truth: `${title} keeps a ledger.`, timeline: '', ...(frontmatter ? { frontmatter } : {}) } as never, { sourceId: 'default' });
  await put(LIVE, 'Receipt Live Example');
  await put(PRIVATE, 'Receipt Private Example', { visibility: 'private' });
  await engine.executeRaw(`UPDATE pages SET source_path = $1 WHERE slug = $2 AND source_id = 'default'`, [PRIVATE_SOURCE_PATH, PRIVATE]);
  arm.read = await mint(engine, 'receipts-read-token', ['read']);
  arm.write = await mint(engine, 'receipts-write-token', ['read', 'write']);
  // A source_changed conflict receipt for a page the member reads, a page kept private, and a page that no longer exists.
  for (const slug of [LIVE, PRIVATE, GONE]) {
    await engine.executeRaw(`INSERT INTO persistence_requests(principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,digest,intent,authority,intent_bytes,terminal_reservation,state,error_code,error_message)
      VALUES ('local_cli','receipts-example',gen_random_uuid(),'put_page','default',(SELECT incarnation FROM sources WHERE id='default'),$1,'d','{}'::jsonb,'{}'::jsonb,1,16384,'conflict','source_changed','The file changed.')`, [slug]);
  }
}

function remote(engine: BrainEngine, auth: Caller, op: string, params: Record<string, unknown> = {}): Promise<string> {
  return dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }).then(out => asText(out));
}
function local(engine: BrainEngine, op: string, params: Record<string, unknown> = {}): Promise<string> {
  return dispatchToolCall(engine, op, { ...params }, { remote: false, sourceId: 'default' }).then(out => asText(out));
}
const asBob = async (engine: BrainEngine, op: string, params: Record<string, unknown> = {}): Promise<string> => asText(await asCliCall(engine, MEMBER, op, params));
function json(text: string): Record<string, any> {
  const lines = text.split('\n');
  for (let n = lines.length; n > 0; n--) {
    try { return JSON.parse(lines.slice(0, n).join('\n')) as Record<string, any>; } catch { /* a shorter prefix */ }
  }
  throw new Error(`no JSON in reply: ${text.slice(0, 200)}`);
}

describe('write receipts and whoami under a --as preview', () => {
  for (const backend of testBackends()) {
    const ctx = () => { const arm = arms.find(a => a.backend === backend)!; return { engine: arm.engine, write: arm.write!, read: arm.read! }; };

    test(`get_write_request: a --as member is not told which saved summary files a forget left stale, as its own key is not (${backend})`, async () => {
      const { engine, write } = ctx();
      const ids = { own: '5c1a7f0e-0000-4000-8000-0000000000c2', cli: '5c1a7f0e-0000-4000-8000-0000000000c3' };
      const entry = (summary: string) => ({ slug: LIVE, date: '2026-01-02', summary });
      await remote(engine, write, 'add_timeline_entry', { ...entry('zqOwnForget'), request_id: ids.own });
      await local(engine, 'add_timeline_entry', { ...entry('zqCliForget'), request_id: ids.cli });
      const outcome = { _affected_withdrawal: { subject: '*', visibility: 'world', pages: [LIVE], pages_truncated: false } };
      for (const id of [ids.own, ids.cli]) {
        await engine.executeRaw(`UPDATE persistence_requests SET operation = 'forget', outcome = $1::text::jsonb WHERE request_id = $2::uuid`, [JSON.stringify(outcome), id]);
      }
      mkdirSync(join(home, 'checkout-example'), { recursive: true });
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(summaryFile, 'summary example\n');
      writeFileSync(join(home, '.gbrain', 'compiled-core.json'), JSON.stringify({ files: [{ path: summaryFile, target: 'claude-code', source_id: 'default', command: 'gbrain compile-context --target claude-code --include-core',
        revision: null, cwd: join(home, 'checkout-example'), compiled_at: '2026-01-01T00:00:00.000Z' }] }));
      const staleNotice = (t: string) => ({ path: t.includes(summaryFile), command: t.includes('compile-context'), views: t.includes('stale_compiled_views') });
      const seen = {
        remote: staleNotice(await remote(engine, write, 'get_write_request', { request_id: ids.own })),
        as: staleNotice(await asBob(engine, 'get_write_request', { request_id: ids.cli })),
        local: staleNotice(await local(engine, 'get_write_request', { request_id: ids.cli })),
      };
      expect(seen).toEqual({ remote: { path: false, command: false, views: false }, as: { path: false, command: false, views: false }, local: { path: true, command: true, views: true } });
    });

    test(`list_write_conflicts: a --as member sees the conflicts of pages it reads, with no source path or request id, as its own key does (${backend})`, async () => {
      const { engine, read } = ctx();
      const view = (t: string) => {
        const report = json(t);
        const rows = (report.conflicts ?? []) as Array<Record<string, any>>;
        return { slugs: rows.map(r => r.slug as string), sourcePath: rows.some(r => 'source_path' in r), requestId: rows.some(r => r.last_committed?.request_id !== undefined || 'last_conflict_request_id' in r),
          reason: rows.map(r => r.still_present?.reason as string)[0] };
      };
      const seen = { remote: view(await remote(engine, read, 'list_write_conflicts', {})), as: view(await asBob(engine, 'list_write_conflicts', {})), local: view(await local(engine, 'list_write_conflicts', {})) };
      expect(seen.remote).toEqual({ slugs: [LIVE], sourcePath: false, requestId: false, reason: 'remote_caller' });
      expect(seen.as).toEqual(seen.remote);
      expect(seen.local.slugs).toEqual([GONE, LIVE, PRIVATE]);
      expect(seen.local.requestId).toBe(true);
    });

    test(`list_write_requests: a --as member lists the receipts of its own source and none of another source, as its own key does (${backend})`, async () => {
      const { engine, write } = ctx();
      // The operator's own write to a page of a source the member's key does not write or read.
      await engine.putPage('notes/wiki-receipt-example', { type: 'note', title: 'Wiki Receipt Example', compiled_truth: 'A wiki page.', timeline: '' } as never, { sourceId: WIKI });
      await dispatchToolCall(engine, 'add_timeline_entry', { slug: 'notes/wiki-receipt-example', date: '2026-01-02', summary: 'zqWikiReceipt' }, { remote: false, sourceId: WIKI });
      const listed = (t: string) => { const r = json(t); return (r.requests as unknown[] | undefined)?.length ?? `${r.error ?? 'none'} ${String(r.message ?? '').slice(0, 80)}`; };
      const seen = { remote: listed(await remote(engine, write, 'list_write_requests', { source_id: WIKI })), as: listed(await asBob(engine, 'list_write_requests', { source_id: WIKI })),
        local: listed(await local(engine, 'list_write_requests', { source_id: WIKI })) };
      expect(seen.remote).toBe(0);
      expect(seen.as).toBe(0);
      expect(seen.local).toBeGreaterThan(0);
    });

    test(`whoami: a --as member is shown the readiness its own key is shown, not the host's CLI wiring (${backend})`, async () => {
      const { engine, read } = ctx();
      const readiness = (t: string) => JSON.stringify(json(t).readiness);
      const seen = { remote: readiness(await remote(engine, read, 'whoami')), as: readiness(await asBob(engine, 'whoami')), local: readiness(await local(engine, 'whoami')) };
      expect(seen.as).toEqual(seen.remote);
      expect(seen.local).not.toEqual(seen.remote);
      expect(seen.local).toContain('harness_wiring');
      expect(seen.as).not.toContain('harness_wiring');
      const access = json(await asBob(engine, 'whoami')).access as Record<string, unknown>;
      expect(JSON.stringify(access)).toContain(MEMBER);
    });
  }
});

