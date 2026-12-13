/**
 * C1 carry: on a fresh `gbrain init --rust` brain, the normal MCP caller never reads with lineage, so its search, query
 * and recall never reach the lineage refusal of the Rust page reads (resolveAliases, searchKeyword, searchTitles).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a fresh brain has no members and no owner (access.owner_member unset), so remoteCallerAccess gives the
 *    stdio caller (no credential) and an HTTP credential an empty identity, and a read with an empty identity never
 *    takes the lineage form (CallerAccess.lineage needs a bound member that is the owner, or
 *    access.members_read_lineage). Every page read the three MCP tools make on that brain runs with lineage off.
 *  - Contrast, not a fresh brain: once an operator adds a member, names it the owner and binds the caller to it, the
 *    same reads run with lineage on. This case proves the recorder sees the flag, so the fresh-brain case is not
 *    vacuous; what such a read gets on Rust is pinned in test/engine-parity/c1-carry-caller-page-reads.test.ts.
 *  - Seam: the brain is made by the real CLI (`gbrain init --rust`) and opened as serve opens it (createEngine); the
 *    tools go through the shared MCP dispatch (dispatchToolCall) with the stdio and the HTTP transport markers. The
 *    HTTP credential is written with the store's typed token write, because `gbrain auth create` refuses on a Rust
 *    brain today (it needs raw SQL), and the HTTP transport's own verifier cannot front a Rust brain
 *    (test/rust-remote-mcp-access.test.ts).
 *  - The recorder wraps the page reads on the engine instance and reads the caller record each call runs under.
 *
 * Gated like test/rust-remote-mcp-access.test.ts: skips without the built addon; any addon-requiring flag with no addon
 * fails the run.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/operations.ts';
import { createEngine } from '../src/core/engine-factory.ts';
import { withEnv } from './helpers/with-env.ts';
import { dispatchToolCall, type ToolResult } from '../src/mcp/dispatch.ts';
import { currentCallerAccess, OWNER_MEMBER_KEY } from '../src/core/search/private-visibility.ts';
import { STDIO_MEMBER_KEY } from '../src/core/access/caller.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import type { RustEngine } from '../src/core/rust-engine.ts';

const TARGET = detectAddonTarget();
const BUILT = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON
  ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1'
  || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1'
  || process.env.GBRAIN_TEST_RUST_ARM === '1')) {
  throw new Error(`an addon-requiring arm was set (GBRAIN_TEST_REQUIRE_RUST_ADDON, GBRAIN_TEST_RUST_ADDON_REQUIRED or GBRAIN_TEST_RUST_ARM) but ${BUILT} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const CLI = resolve(import.meta.dir, '../src/cli.ts');
/** The page reads that refuse a lineage caller on Rust, plus the keyword reads that sit beside them. */
const RECORDED = ['resolveAliases', 'searchKeyword', 'searchTitles', 'searchKeywordChunks', 'searchKeywordPages'] as const;
const LINEAGE_REFUSING = new Set<string>(['resolveAliases', 'searchKeyword', 'searchTitles']);
/** The page-policy refusal's reason (store-members/private-provenance.ts storePageTextPolicy). */
const POLICY_REFUSAL = 'excludePrivate for a caller whose member pages, grants or lineage widen the policy';
const TOOLS: Array<[string, Record<string, unknown>]> = [
  ['search', { query: 'zephyr' }],
  ['query', { query: 'zephyr' }],
  ['recall', { query: 'zephyr' }],
];

interface Seen { member: string; lineage: boolean; owner: boolean; identity: string[] }

describe('C1 carry: a fresh Rust brain\'s MCP caller never reads with lineage', () => {
  let home: string;
  let engine: RustEngine;
  let seen: Seen[] = [];
  let tokenId = '';

  const httpAuth = (): AuthInfo =>
    ({ token: 'test-token-text', clientId: tokenId, principal: { kind: 'legacy_token', id: tokenId },
      scopes: ['read', 'write', 'admin'], sourceId: 'default', allowedSources: ['default'] }) as unknown as AuthInfo;

  const call = (tool: string, params: Record<string, unknown>, transport: 'stdio' | 'http'): Promise<ToolResult> =>
    dispatchToolCall(engine as BrainEngine, tool, params, {
      remote: true, sourceId: 'default', transport, ...(transport === 'http' ? { auth: httpAuth() } : {}),
    } as Parameters<typeof dispatchToolCall>[3]);

  /** Runs every tool on one transport and returns what the recorded page reads saw and the answer text, per tool. */
  async function run(transport: 'stdio' | 'http'): Promise<Record<string, { calls: Seen[]; text: string; result: ToolResult }>> {
    const out: Record<string, { calls: Seen[]; text: string; result: ToolResult }> = {};
    for (const [tool, params] of TOOLS) {
      seen = [];
      const result = await call(tool, params, transport);
      out[tool] = { calls: seen, text: result.content.map(c => c.text).join('\n'), result };
    }
    return out;
  }

  beforeAll(async () => {
    if (!HAVE_ADDON) return;
    home = mkdtempSync(join(tmpdir(), 'gbrain-c1-fresh-lineage-'));
    const child = Bun.spawn(['bun', '--no-env-file', CLI, 'init', '--rust', '--no-embedding', '--non-interactive', '--json'], {
      cwd: home, env: { PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: '', TMPDIR: '/var/tmp',
        GBRAIN_RUST_ENGINE_ADDON: BUILT, GBRAIN_INIT_SKIP_FIRST_RUN: '1', GBRAIN_NO_ONBOARD_NUDGE: '1' },
      stdout: 'pipe', stderr: 'pipe',
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, err: code === 0 ? '' : err }).toEqual({ code: 0, err: '' });
    expect(JSON.parse(out)).toMatchObject({ status: 'success', engine: 'rust', pages: 0 });
    const config = JSON.parse(readFileSync(join(home, '.gbrain/config.json'), 'utf8'));
    engine = await withEnv({ GBRAIN_RUST_ENGINE_ADDON: BUILT }, () => createEngine(config)) as RustEngine;
    await engine.connect(config);

    for (const slug of ['notes/zephyr-one', 'notes/zephyr-two']) {
      await engine.putPage(slug, { type: 'note', title: `Zephyr ${slug}`, compiled_truth: `zephyr body of ${slug}`, timeline: '', frontmatter: {} } as never);
    }
    await engine.setPageAliases('notes/zephyr-one', 'default', ['zephyr']);
    const minted = await engine.insertAccessToken({
      name: 'c1-http', token_hash: Buffer.from('c1-fresh-lineage:http').toString('hex').padEnd(64, '0').slice(0, 64),
      scopes: ['read', 'write', 'admin'], permissions: {}, source_grant: 'default', source_id: 'default',
      federated_read: ['default'], allowed_operations: null, takes_holders: ['world'], revoked_at: null, created_at: new Date(),
    } as never);
    tokenId = String((minted as { id: unknown }).id);

    const target = engine as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const member of RECORDED) {
      const original = target[member];
      if (typeof original !== 'function') continue;
      target[member] = function (this: unknown, ...args: unknown[]) {
        const access = currentCallerAccess();
        seen.push({ member, lineage: access.lineage, owner: access.owner, identity: [...access.identity] });
        return original.apply(this, args);
      };
    }
  }, 120_000);

  afterAll(async () => {
    if (!HAVE_ADDON) return;
    await engine?.disconnect().catch(() => undefined);
    rmSync(home, { recursive: true, force: true });
  });

  withAddon('a fresh brain has no owner and no stdio member', async () => {
    expect({ owner: await engine.getConfig(OWNER_MEMBER_KEY), stdio: await engine.getConfig(STDIO_MEMBER_KEY) })
      .toEqual({ owner: null, stdio: null });
  });

  for (const transport of ['stdio', 'http'] as const) {
    withAddon(`search, query and recall over ${transport} read every page with lineage off`, async () => {
      const byTool = await run(transport);
      // Pin the next stop on the real init --rust brain, not only on the import fixture.
      expect(byTool.search!.result).toEqual({
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({
          error: 'engine_capability_missing',
          code: 'engine_capability_missing',
          message: "This brain's engine does not support readPageTrustRows yet (it needs the pages capability), so nothing ran.",
          suggestion: 'Run it on a pglite or postgres brain, or wait for a gbrain release whose Rust engine supports it.',
          docs: 'https://github.com/garrytan/gbrain/blob/master/docs/ENGINES.md#the-rust-engine-shell',
          detail: 'member=readPageTrustRows capability=pages outcome=none written=nothing',
          reason: 'pages',
          docs_cmd: ['gbrain', 'errors', 'engine_capability_missing'],
          class: 'caller', retryable: false, contract_version: 1,
        }, null, 2) }],
      });
      for (const [tool] of TOOLS) {
        const { calls, text } = byTool[tool]!;
        // Not vacuous: each tool reaches at least one of the page reads that refuse a lineage caller.
        expect({ tool, reached: calls.some(c => LINEAGE_REFUSING.has(c.member)) }).toEqual({ tool, reached: true });
        for (const c of calls) {
          expect({ tool, ...c }).toEqual({ tool, member: c.member, lineage: false, owner: false, identity: [] });
        }
        // And no answer ends on the page-policy refusal those reads give a caller they cannot judge.
        expect({ tool, policyRefusal: text.includes(POLICY_REFUSAL) }).toEqual({ tool, policyRefusal: false });
      }
    });
  }

  // The contrast (not a fresh brain): an owner the operator named and bound reads with lineage, on both transports.
  withAddon('after the operator names a bound owner, the same reads run with lineage on', async () => {
    await engine.insertAccessMember({ id: 'alice-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null } as never);
    await engine.setConfig(OWNER_MEMBER_KEY, 'alice-example');
    await engine.setConfig(STDIO_MEMBER_KEY, 'alice-example');
    try {
      const byTool = await run('stdio');
      const lineageReads = Object.values(byTool).flatMap(t => t.calls).filter(c => LINEAGE_REFUSING.has(c.member));
      expect(lineageReads.length).toBeGreaterThan(0);
      expect(lineageReads.every(c => c.lineage && c.owner)).toBe(true);
      // That owner's search then ends on the named limit (the lineage form is not modelled on Rust).
      expect(byTool.search!.text).toContain(`searchKeyword (${POLICY_REFUSAL})`);
    } finally {
      await engine.setConfig(OWNER_MEMBER_KEY, '');
      await engine.setConfig(STDIO_MEMBER_KEY, '');
    }
  });
});
