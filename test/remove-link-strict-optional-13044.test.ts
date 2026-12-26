/**
 * Regression suite for garrytan/gbrain#13044 (clean-room) & COO Ruling 260803843732901888 §1:
 * Optional selectors on destructive/mutating operations declared `strictOptional: true`
 * must never be coerced to `undefined` by `normalizeOptionalParams` (neither `""` nor `null`),
 * and a narrow deletion request must never silently widen into a broader deletion across
 * public MCP/CLI adapters, normalization, validation, handler, managed persistence, SQL
 * engines (PGLite + PostgreSQL 16), and the TS Rust NAPI bridge.
 *
 * Independent selector dimensions on `remove_link`:
 *  - Link type: omitted (all types), `""` (untyped edges only), or exact type; whitespace/null/non-string fail closed.
 *  - Provenance (`link_source`): omitted (any source) or exact source; `""`/whitespace/null/non-string fail closed.
 *  - Combined constraints (`link_type` + `link_source`), omitted values, empty values, invalid selectors,
 *    and preservation of unrelated edges, dated `link_transitions`, and managed `## Links` fence rows.
 * Sibling destructive selectors (`delete_page.source_id`, `entity_identity_unlink.source_id`,
 * `code_traversal_cache_clear.source_id`, `household_replace.{source_id,about,role}`,
 * `delete_skill.source_id`) reject explicit `""` and `null` instead of falling back to ambient defaults.
 * Read operations keep absent-idiom normalization for `""` and `null`.
 *
 * Runs against both PGLite and PostgreSQL 16 (`testBackends()`). Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  operations,
  operationsByName,
  type AuthInfo,
  type Operation,
  type OperationContext,
} from '../src/core/operations.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { findInvalidParam, normalizeOptionalParams, validateParams } from '../src/mcp/validate-params.ts';
import { linkEntityIdentity, listEntityIdentities } from '../src/core/entity-identity.ts';
import { getCachedTraversal, putCachedTraversal, type CacheKey } from '../src/core/code-intel/traversal-cache.ts';
import { readPageLinksFence } from '../src/core/links-fence.ts';
import { removeLink as rustStoreMemberRemoveLink } from '../src/core/rust-engine/store-members/links.ts';
import { prepareManualLinkMutation } from '../src/core/persistence/manual-links.ts';
import { addGroup, addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const CLI = join(import.meta.dir, '../src/cli.ts');

interface DispatchOutcome {
  isError: boolean;
  code: string | undefined;
  json: Record<string, unknown>;
}

function parseDispatch(res: { isError?: boolean; content: Array<{ text: string }> }): DispatchOutcome {
  const raw = res.content[0]?.text ?? '{}';
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    json = { raw };
  }
  const code = typeof json.code === 'string'
    ? json.code
    : typeof json.error === 'string'
      ? json.error
      : undefined;
  return { isError: res.isError === true, code, json };
}

async function catchCode(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (err) {
    const e = err as { code?: unknown };
    return typeof e?.code === 'string' ? e.code : 'error';
  }
}

describe('strictOptional ParamDef schema & validate-params unit contract', () => {
  test('strictOptional sits only on optional parameters of mutating operations, never on read ops', () => {
    const flagged = operations.flatMap((op) =>
      Object.entries(op.params)
        .filter(([, def]) => def.strictOptional === true)
        .map(([key, def]) => ({ op: op.name, key, mutating: op.mutating, required: def.required })),
    );
    const names = flagged.map((f) => `${f.op}.${f.key}`);
    expect(names).toEqual(expect.arrayContaining([
      'remove_link.link_type',
      'remove_link.link_source',
      'delete_page.source_id',
      'entity_identity_unlink.source_id',
      'code_traversal_cache_clear.source_id',
      'household_replace.source_id',
      'household_replace.about',
      'household_replace.role',
      'delete_skill.source_id',
    ]));
    const misplaced = flagged.filter((f) => f.mutating !== true || f.required === true);
    expect(misplaced).toEqual([]);
  });

  test('normalizeOptionalParams preserves "" and null on strictOptional selectors without mutating input', () => {
    const removeLink = operationsByName.remove_link!;
    for (const selector of [
      { link_type: '' },
      { link_type: '   ' },
      { link_type: null },
      { link_source: '' },
      { link_source: '   ' },
      { link_source: null },
      { link_type: '', link_source: null },
    ]) {
      const input = { from: 'people/alice-example', to: 'companies/acme-example', ...selector };
      const copy = { ...input };
      const normalized = normalizeOptionalParams(removeLink, input);
      expect(normalized).toEqual(copy);
      expect(input).toEqual(copy);
    }

    // Omitted selectors remain omitted.
    const omitted = normalizeOptionalParams(removeLink, { from: 'people/alice-example', to: 'companies/acme-example' });
    expect(omitted).toEqual({ from: 'people/alice-example', to: 'companies/acme-example' });
    expect('link_type' in omitted).toBe(false);
    expect('link_source' in omitted).toBe(false);
  });

  test('findInvalidParam / validateParams rejects null on strictOptional string, array, and object params', () => {
    const removeLink = operationsByName.remove_link!;
    expect(findInvalidParam(removeLink, { from: 'a', to: 'b', link_type: null })).toEqual({
      param: 'link_type',
      message: 'Parameter "link_type" must be a string',
    });
    expect(findInvalidParam(removeLink, { from: 'a', to: 'b', link_source: null })).toEqual({
      param: 'link_source',
      message: 'Parameter "link_source" must be a string',
    });
    // Empty/blank strings pass schema type check and reach handler requireNonemptySelector.
    expect(validateParams(removeLink, { from: 'a', to: 'b', link_type: '' })).toBeNull();
    expect(validateParams(removeLink, { from: 'a', to: 'b', link_source: '   ' })).toBeNull();
    expect(validateParams(removeLink, { from: 'a', to: 'b' })).toBeNull();

    // Array strictOptional (household_replace.about) rejects null.
    const householdReplace = operationsByName.household_replace!;
    expect(findInvalidParam(householdReplace, { about: null })).toEqual({
      param: 'about',
      message: 'Parameter "about" must be an array',
    });

    // Synthetic object strictOptional must also reject null (typeof null === 'object' guard).
    const syntheticObjOp = {
      name: 'synthetic_strict_obj',
      mutating: true,
      description: 'synthetic',
      params: {
        filter: { type: 'object', strictOptional: true, description: 'strict object' },
      },
      handler: async () => ({}),
    } as unknown as Operation;
    expect(normalizeOptionalParams(syntheticObjOp, { filter: null })).toEqual({ filter: null });
    expect(findInvalidParam(syntheticObjOp, { filter: null })).toEqual({
      param: 'filter',
      message: 'Parameter "filter" must be an object',
    });
  });

  test('read operations keep absent-idiom normalization for "" and null', () => {
    for (const [opName, base, key] of [
      ['get_links', { slug: 'people/alice-example' }, 'link_type'],
      ['get_backlinks', { slug: 'companies/acme-example' }, 'type'],
      ['traverse_graph', { slug: 'people/alice-example' }, 'link_type'],
      ['code_callers', { symbol: 'example' }, 'source_id'],
    ] as const) {
      const op = operationsByName[opName]!;
      expect(normalizeOptionalParams(op, { ...base, [key]: '' })).toEqual(base);
      expect(normalizeOptionalParams(op, { ...base, [key]: null })).toEqual(base);
    }
  });

  test('TS Rust NAPI bridge (store-members/links.ts) preserves independent (linkType, linkSource) dimensions from dispatchToolCall through brain.removeLink', async () => {
    const calls: Array<{ from: string; to: string; opts: Record<string, unknown> }> = [];
    const fakeBrain = {
      listConfigKeys: async () => [],
      getConfig: async () => null,
      removeLink: (from: string, to: string, opts: Record<string, unknown>) => {
        calls.push({ from, to, opts });
        return 1;
      },
    };
    const fakeEngine = {
      kind: 'rust',
      capabilities: new Set(['access_control']),
      getConfig: async () => null,
      getAllConfig: async () => ({}),
      getConfigValues: async () => ({}),
      listConfigKeys: async () => [],
      readFolderAccess: async () => ({ enabled: false, rules: [] }),
      readGuestSourceRow: async () => ({ hidden: false, source_id: null }),
      readManagedModeRows: async () => [{ enabled: false }],
      executeRaw: async () => [],
      removeLink: (from: string, to: string, linkType?: string, linkSource?: string, opts?: { fromSourceId?: string; toSourceId?: string }) =>
        rustStoreMemberRemoveLink(fakeBrain as never, from, to, linkType, linkSource, opts),
    } as unknown as BrainEngine;

    const cases: Array<{ args: Record<string, unknown>; expectedType: string | undefined; expectedSource: string | undefined }> = [
      { args: { link_type: '' }, expectedType: '', expectedSource: undefined },
      { args: { link_type: '', link_source: 'citation-graph' }, expectedType: '', expectedSource: 'citation-graph' },
      { args: { link_type: 'works_at' }, expectedType: 'works_at', expectedSource: undefined },
      { args: { link_type: 'works_at', link_source: 'manual' }, expectedType: 'works_at', expectedSource: 'manual' },
      { args: { link_source: 'citation-graph' }, expectedType: undefined, expectedSource: 'citation-graph' },
      { args: {}, expectedType: undefined, expectedSource: undefined },
    ];

    for (const c of cases) {
      calls.length = 0;
      const out = parseDispatch(await dispatchToolCall(
        fakeEngine,
        'remove_link',
        { from: 'people/alice-example', to: 'companies/acme-example', ...c.args },
        { remote: false, sourceId: 'default' },
      ));
      expect(out.isError, JSON.stringify({ c, out })).toBe(false);
      expect(calls.length).toBe(1);
      expect(calls[0]!.opts.linkType).toBe(c.expectedType);
      expect(calls[0]!.opts.linkSource).toBe(c.expectedSource);
    }

    // Invalid selectors fail closed BEFORE touching the Rust NAPI bridge.
    for (const bad of [
      { link_source: '' },
      { link_type: '', link_source: '' },
      { link_type: '   ' },
      { link_source: '   ' },
      { link_type: null },
      { link_source: null },
      { link_type: '', link_source: null },
    ]) {
      calls.length = 0;
      const out = parseDispatch(await dispatchToolCall(
        fakeEngine,
        'remove_link',
        { from: 'people/alice-example', to: 'companies/acme-example', ...bad },
        { remote: false, sourceId: 'default' },
      ));
      expect(out.isError, JSON.stringify(bad)).toBe(true);
      expect(out.code, JSON.stringify(bad)).toBe('invalid_params');
      expect(calls.length).toBe(0);
    }
  });
});

for (const backend of testBackends()) {
  describe(`#13044 remove_link & destructive strictOptional selectors (${backend})`, () => {
    let engine: BrainEngine;
    let closeEngine: () => Promise<void>;
    let remoteAuth: AuthInfo;

    beforeAll(async () => {
      if (backend === 'postgres') {
        const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = isolated.engine;
        closeEngine = isolated.close;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        closeEngine = async () => { await pglite.disconnect(); };
      }
      await engine.setConfig('sync.write_through', 'false');
      await engine.executeRaw(
        "INSERT INTO sources (id, name, local_path) VALUES ('beta', 'Beta Source', '/tmp/beta-13044') ON CONFLICT (id) DO NOTHING",
      );
      await engine.executeRaw(
        "INSERT INTO oauth_clients (client_id, client_name, scope, source_id) VALUES ('agent-13044', 'Synthetic Agent', 'read write', 'default') ON CONFLICT (client_id) DO NOTHING",
      );
      await engine.executeRaw(
        "INSERT INTO oauth_clients (client_id, client_name, scope, source_id) VALUES ('agent-13044-skill', 'Synthetic Skill Agent', 'read write skill_editor', 'default') ON CONFLICT (client_id) DO NOTHING",
      );
      remoteAuth = {
        token: 'synthetic',
        clientId: 'agent-13044',
        principal: { kind: 'oauth_client', id: 'agent-13044' },
        scopes: ['read', 'write'],
        sourceId: 'default',
        allowedSources: ['default'],
      };
    }, 120_000);

    afterAll(async () => {
      await closeEngine?.();
    });

    async function readLinkSnapshot(from: string, to: string) {
      const links = await engine.executeRaw<{ link_type: string; link_source: string }>(
        `SELECT l.link_type, l.link_source
           FROM links l
           JOIN pages f ON f.id = l.from_page_id
           JOIN pages t ON t.id = l.to_page_id
          WHERE f.source_id = 'default' AND t.source_id = 'default'
            AND f.slug = $1 AND t.slug = $2
          ORDER BY l.link_type, l.link_source`,
        [from, to],
      );
      const transitions = await engine.executeRaw<{ link_type: string; kind: string; occurred_on: string }>(
        `SELECT lt.link_type, lt.kind, lt.occurred_on::text AS occurred_on
           FROM link_transitions lt
           JOIN pages f ON f.id = lt.from_page_id
           JOIN pages t ON t.id = lt.to_page_id
          WHERE f.source_id = 'default' AND t.source_id = 'default'
            AND f.slug = $1 AND t.slug = $2
          ORDER BY lt.link_type, lt.kind, lt.occurred_on`,
        [from, to],
      );
      return { links, transitions };
    }

    async function seedLinkPair() {
      const suffix = randomUUID().slice(0, 8);
      const from = `people/alice-example-${suffix}`;
      const to = `companies/acme-example-${suffix}`;
      const otherTo = `companies/beta-example-${suffix}`;
      for (const [slug, type] of [[from, 'person'], [to, 'company'], [otherTo, 'company']] as const) {
        const res = parseDispatch(await dispatchToolCall(
          engine,
          'put_page',
          { slug, content: `---\ntitle: ${slug}\ntype: ${type}\n---\nSynthetic test page.\n`, request_id: randomUUID() },
          { remote: false, sourceId: 'default' },
        ));
        expect(res.isError, JSON.stringify(res.json)).toBe(false);
      }
      // 1. Untyped manual link (get_links reports link_type: "")
      expect(parseDispatch(await dispatchToolCall(
        engine, 'add_link', { from, to, request_id: randomUUID() }, { remote: false, sourceId: 'default' },
      )).isError).toBe(false);
      // 2. Untyped custom-provenance link (proves link_type="" and link_source are independent)
      expect(parseDispatch(await dispatchToolCall(
        engine, 'add_link', { from, to, link_source: 'crm-sync', request_id: randomUUID() }, { remote: false, sourceId: 'default' },
      )).isError).toBe(false);
      // 3. Typed dated manual link (creates both links row and link_transitions row)
      expect(parseDispatch(await dispatchToolCall(
        engine, 'add_link', { from, to, link_type: 'works_at', valid_from: '2026-01-01', request_id: randomUUID() },
        { remote: false, sourceId: 'default' },
      )).isError).toBe(false);
      // 4. Typed custom-provenance link of same type (proves works_at + crm-sync is independent of works_at + manual)
      expect(parseDispatch(await dispatchToolCall(
        engine, 'add_link', { from, to, link_type: 'works_at', link_source: 'crm-sync', request_id: randomUUID() },
        { remote: false, sourceId: 'default' },
      )).isError).toBe(false);
      // 5. Distinct typed manual link
      expect(parseDispatch(await dispatchToolCall(
        engine, 'add_link', { from, to, link_type: 'invested_in', request_id: randomUUID() },
        { remote: false, sourceId: 'default' },
      )).isError).toBe(false);
      // 6. Unrelated edge to a different target (must survive every (from, to) removal including wildcard)
      expect(parseDispatch(await dispatchToolCall(
        engine, 'add_link', { from, to: otherTo, link_type: 'works_at', request_id: randomUUID() },
        { remote: false, sourceId: 'default' },
      )).isError).toBe(false);

      // Confirm get_links indeed exposes untyped edges with link_type: "".
      const listed = parseDispatch(await dispatchToolCall(
        engine, 'get_links', { slug: from }, { remote: true, transport: 'http', sourceId: 'default', auth: remoteAuth },
      ));
      expect(listed.isError).toBe(false);
      const rows = (Array.isArray(listed.json) ? listed.json : (listed.json.links as Array<{ to_slug?: string; link_type: string }>)) as Array<{ to_slug?: string; link_type: string }>;
      expect(rows.filter((r) => r.to_slug === to).map((r) => r.link_type).sort()).toEqual(['', '', 'invested_in', 'works_at', 'works_at']);

      const expected = {
        links: [
          { link_type: '', link_source: 'crm-sync' },
          { link_type: '', link_source: 'manual' },
          { link_type: 'invested_in', link_source: 'manual' },
          { link_type: 'works_at', link_source: 'crm-sync' },
          { link_type: 'works_at', link_source: 'manual' },
        ],
        transitions: [
          { link_type: 'works_at', kind: 'start', occurred_on: '2026-01-01' },
        ],
      };
      const expectedUnrelated = {
        links: [{ link_type: 'works_at', link_source: 'manual' }],
        transitions: [],
      };
      expect(await readLinkSnapshot(from, to)).toEqual(expected);
      expect(await readLinkSnapshot(from, otherTo)).toEqual(expectedUnrelated);
      return { from, to, otherTo, expected, expectedUnrelated };
    }

    test('remove_link refuses invalid link_type/link_source (whitespace, null, empty link_source, both empty, wrong type) across all 5 surfaces with zero mutations', async () => {
      const { from, to, otherTo, expected, expectedUnrelated } = await seedLinkPair();
      const badSelectors: Array<Record<string, unknown>> = [
        { link_type: '   ' },
        { link_type: '\t\n' },
        { link_type: null },
        { link_type: 123 },
        { link_source: '' },
        { link_source: '   ' },
        { link_source: null },
        { link_source: 123 },
        { link_type: '', link_source: '' },
        { link_type: '', link_source: '   ' },
        { link_type: '', link_source: null },
        { link_type: 'works_at', link_source: '' },
        { link_type: 'works_at', link_source: null },
        { link_type: null, link_source: 'manual' },
        { link_type: '   ', dry_run: true },
        { link_type: null, dry_run: true },
        { link_source: '', dry_run: true },
        { link_source: null, dry_run: true },
      ];

      for (const bad of badSelectors) {
        // 1. Remote HTTP MCP
        const httpOut = parseDispatch(await dispatchToolCall(
          engine,
          'remove_link',
          { from, to, request_id: randomUUID(), ...bad },
          { remote: true, transport: 'http', sourceId: 'default', auth: remoteAuth },
        ));
        expect(httpOut.isError, `http ${JSON.stringify(bad)}`).toBe(true);
        expect(httpOut.code, `http ${JSON.stringify(bad)}`).toBe('invalid_params');

        // 2. Remote stdio MCP
        const stdioOut = parseDispatch(await dispatchToolCall(
          engine,
          'remove_link',
          { from, to, request_id: randomUUID(), ...bad },
          { remote: true, transport: 'stdio', sourceId: 'default' },
        ));
        expect(stdioOut.isError, `stdio ${JSON.stringify(bad)}`).toBe(true);
        expect(stdioOut.code, `stdio ${JSON.stringify(bad)}`).toBe('invalid_params');

        // 3. Local dispatch (remote: false)
        const localOut = parseDispatch(await dispatchToolCall(
          engine,
          'remove_link',
          { from, to, request_id: randomUUID(), ...bad },
          { remote: false, sourceId: 'default' },
        ));
        expect(localOut.isError, `local ${JSON.stringify(bad)}`).toBe(true);
        expect(localOut.code, `local ${JSON.stringify(bad)}`).toBe('invalid_params');

        // 4. handleToolCall (gbrain call path)
        const callCode = await catchCode(() => handleToolCall(
          engine,
          'remove_link',
          { from, to, request_id: randomUUID(), ...bad },
          { sourceId: 'default' },
        ));
        expect(callCode, `handleToolCall ${JSON.stringify(bad)}`).toBe('invalid_params');

        // 5. Direct handler call (bypassing validate-params)
        const directCtx = {
          engine,
          remote: false,
          sourceId: 'default',
          dryRun: bad.dry_run === true,
          config: {},
          logger: { info() {}, warn() {}, error() {} },
        } as unknown as OperationContext;
        const directCode = await catchCode(() => operationsByName.remove_link!.handler(directCtx, { from, to, ...bad }));
        expect(directCode, `direct ${JSON.stringify(bad)}`).toBe('invalid_params');

        // Every edge, dated transition, and unrelated edge stays untouched.
        expect(await readLinkSnapshot(from, to)).toEqual(expected);
        expect(await readLinkSnapshot(from, otherTo)).toEqual(expectedUnrelated);
      }
    }, 120_000);

    test('remove_link preserves independent (link_type, link_source) dimensions across all 5 surfaces without broadening narrow deletes', async () => {
      const { from, to, otherTo, expectedUnrelated } = await seedLinkPair();

      // 1. Combined (link_type: "", link_source: "crm-sync") over MCP HTTP: removes ONLY untyped crm-sync edge.
      const rmUntypedCrm = parseDispatch(await dispatchToolCall(
        engine,
        'remove_link',
        { from, to, link_type: '', link_source: 'crm-sync', request_id: randomUUID() },
        { remote: true, transport: 'http', sourceId: 'default', auth: remoteAuth },
      ));
      expect(rmUntypedCrm.isError, JSON.stringify(rmUntypedCrm.json)).toBe(false);
      expect(rmUntypedCrm.json.removed).toBe(1);
      expect(await readLinkSnapshot(from, to)).toEqual({
        links: [
          { link_type: '', link_source: 'manual' },
          { link_type: 'invested_in', link_source: 'manual' },
          { link_type: 'works_at', link_source: 'crm-sync' },
          { link_type: 'works_at', link_source: 'manual' },
        ],
        transitions: [{ link_type: 'works_at', kind: 'start', occurred_on: '2026-01-01' }],
      });

      // 2. Untyped-only (link_type: "", omitted link_source) across every surface: removes ONLY untyped edge(s),
      //    never typed works_at/invested_in or works_at's dated transition.
      const surfaces: Array<{ label: string; run: () => Promise<number> }> = [
        {
          label: 'mcp-http',
          run: async () => {
            const out = parseDispatch(await dispatchToolCall(
              engine, 'remove_link', { from, to, link_type: '', request_id: randomUUID() },
              { remote: true, transport: 'http', sourceId: 'default', auth: remoteAuth },
            ));
            expect(out.isError, JSON.stringify(out.json)).toBe(false);
            return Number(out.json.removed);
          },
        },
        {
          label: 'mcp-stdio',
          run: async () => {
            const out = parseDispatch(await dispatchToolCall(
              engine, 'remove_link', { from, to, link_type: '', request_id: randomUUID() },
              { remote: true, transport: 'stdio', sourceId: 'default' },
            ));
            expect(out.isError, JSON.stringify(out.json)).toBe(false);
            return Number(out.json.removed);
          },
        },
        {
          label: 'local-dispatch',
          run: async () => {
            const out = parseDispatch(await dispatchToolCall(
              engine, 'remove_link', { from, to, link_type: '', request_id: randomUUID() },
              { remote: false, sourceId: 'default' },
            ));
            expect(out.isError, JSON.stringify(out.json)).toBe(false);
            return Number(out.json.removed);
          },
        },
        {
          label: 'handleToolCall',
          run: async () => {
            const res = await handleToolCall(
              engine, 'remove_link', { from, to, link_type: '', request_id: randomUUID() }, { sourceId: 'default' },
            ) as { removed: number };
            return Number(res.removed);
          },
        },
        {
          label: 'direct-handler',
          run: async () => {
            const directCtx = {
              engine, remote: false, sourceId: 'default', dryRun: false, config: {},
              logger: { info() {}, warn() {}, error() {} },
            } as unknown as OperationContext;
            const res = await operationsByName.remove_link!.handler(directCtx, { from, to, link_type: '' }) as { removed: number };
            return Number(res.removed);
          },
        },
      ];
      for (const [idx, s] of surfaces.entries()) {
        if (idx > 0) {
          expect(parseDispatch(await dispatchToolCall(
            engine, 'add_link', { from, to, request_id: randomUUID() }, { remote: false, sourceId: 'default' },
          )).isError).toBe(false);
        }
        expect(await s.run(), `${s.label} first untyped remove`).toBe(1);
        expect(await s.run(), `${s.label} second untyped remove (idempotent 0)`).toBe(0);
        expect(await readLinkSnapshot(from, to), s.label).toEqual({
          links: [
            { link_type: 'invested_in', link_source: 'manual' },
            { link_type: 'works_at', link_source: 'crm-sync' },
            { link_type: 'works_at', link_source: 'manual' },
          ],
          transitions: [{ link_type: 'works_at', kind: 'start', occurred_on: '2026-01-01' }],
        });
      }

      // 3. Combined (link_type: "works_at", link_source: "crm-sync") over MCP stdio: keeps manual works_at + dated transition.
      const rmTypedSource = parseDispatch(await dispatchToolCall(
        engine,
        'remove_link',
        { from, to, link_type: 'works_at', link_source: 'crm-sync', request_id: randomUUID() },
        { remote: true, transport: 'stdio', sourceId: 'default' },
      ));
      expect(rmTypedSource.isError, JSON.stringify(rmTypedSource.json)).toBe(false);
      expect(rmTypedSource.json.removed).toBe(1);
      expect(await readLinkSnapshot(from, to)).toEqual({
        links: [
          { link_type: 'invested_in', link_source: 'manual' },
          { link_type: 'works_at', link_source: 'manual' },
        ],
        transitions: [{ link_type: 'works_at', kind: 'start', occurred_on: '2026-01-01' }],
      });

      // 4. Omitted link_type + exact link_source: removes all types of crm-sync (both untyped and typed), keeps all manual edges.
      expect(parseDispatch(await dispatchToolCall(
        engine, 'add_link', { from, to, link_source: 'crm-sync', request_id: randomUUID() }, { remote: false, sourceId: 'default' },
      )).isError).toBe(false);
      expect(parseDispatch(await dispatchToolCall(
        engine, 'add_link', { from, to, link_type: 'works_at', link_source: 'crm-sync', request_id: randomUUID() },
        { remote: false, sourceId: 'default' },
      )).isError).toBe(false);
      const rmSourceAllTypes = parseDispatch(await dispatchToolCall(
        engine,
        'remove_link',
        { from, to, link_source: 'crm-sync', request_id: randomUUID() },
        { remote: true, transport: 'http', sourceId: 'default', auth: remoteAuth },
      ));
      expect(rmSourceAllTypes.isError, JSON.stringify(rmSourceAllTypes.json)).toBe(false);
      expect(rmSourceAllTypes.json.removed).toBe(2);
      expect(await readLinkSnapshot(from, to)).toEqual({
        links: [
          { link_type: 'invested_in', link_source: 'manual' },
          { link_type: 'works_at', link_source: 'manual' },
        ],
        transitions: [{ link_type: 'works_at', kind: 'start', occurred_on: '2026-01-01' }],
      });

      // 5. Exact link_type + omitted link_source: removes works_at and its dated transition, keeps invested_in.
      const rmType = parseDispatch(await dispatchToolCall(
        engine,
        'remove_link',
        { from, to, link_type: 'works_at', request_id: randomUUID() },
        { remote: true, transport: 'http', sourceId: 'default', auth: remoteAuth },
      ));
      expect(rmType.isError, JSON.stringify(rmType.json)).toBe(false);
      expect(rmType.json.removed).toBe(1);
      expect(await readLinkSnapshot(from, to)).toEqual({
        links: [{ link_type: 'invested_in', link_source: 'manual' }],
        transitions: [],
      });

      // 6. Re-add untyped edge, then omit both selectors: documented wildcard removes remaining (from, to) edges,
      //    while unrelated (from, otherTo) edge survives intact.
      expect(parseDispatch(await dispatchToolCall(
        engine, 'add_link', { from, to, request_id: randomUUID() }, { remote: false, sourceId: 'default' },
      )).isError).toBe(false);
      const rmAll = parseDispatch(await dispatchToolCall(
        engine,
        'remove_link',
        { from, to, request_id: randomUUID() },
        { remote: true, transport: 'http', sourceId: 'default', auth: remoteAuth },
      ));
      expect(rmAll.isError, JSON.stringify(rmAll.json)).toBe(false);
      expect(rmAll.json.removed).toBe(2);
      expect(await readLinkSnapshot(from, to)).toEqual({ links: [], transitions: [] });
      expect(await readLinkSnapshot(from, otherTo)).toEqual(expectedUnrelated);
    }, 90_000);

    test('delete_page refuses explicit source_id "" / whitespace / null instead of falling back to ambient source', async () => {
      const slug = `notes/shared-del-${randomUUID().slice(0, 8)}`;
      for (const sourceId of ['default', 'beta']) {
        await engine.putPage(slug, { title: `Shared ${sourceId}`, type: 'note', compiled_truth: 'Keep intact.', timeline: '' }, { sourceId });
      }

      for (const badSource of ['', '   ', null]) {
        for (const purge of [false, true]) {
          // Local handleToolCall (gbrain call path)
          const callCode = await catchCode(() => handleToolCall(
            engine,
            'delete_page',
            { slug, source_id: badSource, force: true, ...(purge ? { purge: true } : {}), request_id: randomUUID() },
            { sourceId: 'default' },
          ));
          expect(callCode, `handleToolCall source_id=${JSON.stringify(badSource)} purge=${purge}`).toBe('invalid_params');

          // Remote MCP HTTP (soft delete)
          if (!purge) {
            const remoteOut = parseDispatch(await dispatchToolCall(
              engine,
              'delete_page',
              { slug, source_id: badSource, force: true, request_id: randomUUID() },
              { remote: true, transport: 'http', sourceId: 'default', auth: remoteAuth },
            ));
            expect(remoteOut.isError).toBe(true);
            expect(remoteOut.code).toBe('invalid_params');
          }

          // Direct handler call
          const directCtx = {
            engine,
            remote: false,
            sourceId: 'default',
            dryRun: false,
            config: {},
            logger: { info() {}, warn() {}, error() {} },
          } as unknown as OperationContext;
          const directCode = await catchCode(() => operationsByName.delete_page!.handler(
            directCtx,
            { slug, source_id: badSource, force: true, ...(purge ? { purge: true } : {}), request_id: randomUUID() },
          ));
          expect(directCode, `direct source_id=${JSON.stringify(badSource)} purge=${purge}`).toBe('invalid_params');
        }
      }

      // Both sources remain live and untouched.
      expect(await engine.getPage(slug, { sourceId: 'default' })).not.toBeNull();
      expect(await engine.getPage(slug, { sourceId: 'beta' })).not.toBeNull();

      // Omitted source_id still targets ctx.sourceId ('beta').
      const ok = await handleToolCall(
        engine,
        'delete_page',
        { slug, force: true, request_id: randomUUID() },
        { sourceId: 'beta' },
      ) as { status?: string; source_id?: string };
      expect(ok.status).toBe('soft_deleted');
      expect(await engine.getPage(slug, { sourceId: 'beta' })).toBeNull();
      expect(await engine.getPage(slug, { sourceId: 'default' })).not.toBeNull();
    }, 60_000);

    test('entity_identity_unlink refuses explicit source_id "" / whitespace / null instead of unlinking ambient source', async () => {
      const id = `alice-id-${randomUUID().slice(0, 8)}`;
      const slug = `people/alice-id-${randomUUID().slice(0, 8)}`;
      for (const sourceId of ['default', 'beta']) {
        await engine.putPage(slug, { title: `Alice ${sourceId}`, type: 'person', compiled_truth: 'Bio.', timeline: '' }, { sourceId });
        await linkEntityIdentity(engine, { entityId: id, slug, sourceId });
      }

      for (const badSource of ['', '   ', null]) {
        const callCode = await catchCode(() => handleToolCall(
          engine,
          'entity_identity_unlink',
          { entity_id: id, slug, source_id: badSource },
          { sourceId: 'default' },
        ));
        expect(callCode, `handleToolCall source_id=${JSON.stringify(badSource)}`).toBe('invalid_params');

        const localOut = parseDispatch(await dispatchToolCall(
          engine,
          'entity_identity_unlink',
          { entity_id: id, slug, source_id: badSource },
          { remote: false, transport: 'stdio', sourceId: 'default' },
        ));
        expect(localOut.isError).toBe(true);
        expect(localOut.code).toBe('invalid_params');

        const directCtx = {
          engine,
          remote: false,
          sourceId: 'default',
          dryRun: false,
          config: {},
          logger: { info() {}, warn() {}, error() {} },
        } as unknown as OperationContext;
        const directCode = await catchCode(() => operationsByName.entity_identity_unlink!.handler(
          directCtx,
          { entity_id: id, slug, source_id: badSource },
        ));
        expect(directCode, `direct source_id=${JSON.stringify(badSource)}`).toBe('invalid_params');
      }

      // Both identity rows stay intact.
      const before = await listEntityIdentities(engine, { entityId: id });
      expect(before.map((m) => m.source_id).sort()).toEqual(['beta', 'default']);

      // Omitted source_id still unlinks ctx.sourceId ('default') and leaves 'beta'.
      const unlinked = await handleToolCall(
        engine,
        'entity_identity_unlink',
        { entity_id: id, slug },
        { sourceId: 'default' },
      ) as { unlinked: boolean; source_id: string };
      expect(unlinked).toMatchObject({ unlinked: true, source_id: 'default' });
      const after = await listEntityIdentities(engine, { entityId: id });
      expect(after.map((m) => m.source_id)).toEqual(['beta']);
    }, 60_000);

    test('code_traversal_cache_clear refuses explicit source_id "" / null via handleToolCall and stdio dispatch', async () => {
      const sym = `src/mod-${randomUUID().slice(0, 8)}::fn`;
      const makeKey = (source_id: string): CacheKey => ({
        symbol_qualified: sym,
        depth: 3,
        source_id,
        cluster_generation: 0,
      });
      await putCachedTraversal(engine, makeKey('default'), { ok: 1 }, new Date().toISOString(), 0);
      await putCachedTraversal(engine, makeKey('beta'), { ok: 2 }, new Date().toISOString(), 0);

      for (const badSource of ['', '   ', null]) {
        const callCode = await catchCode(() => handleToolCall(
          engine,
          'code_traversal_cache_clear',
          { source_id: badSource },
          { sourceId: 'beta' },
        ));
        expect(callCode, `handleToolCall source_id=${JSON.stringify(badSource)}`).toBe('invalid_params');

        const stdioOut = parseDispatch(await dispatchToolCall(
          engine,
          'code_traversal_cache_clear',
          { source_id: badSource },
          {
            remote: true,
            transport: 'stdio',
            sourceId: 'beta',
            explicitReadBinding: { sourceId: 'beta', via: 'GBRAIN_SOURCE', sourceIds: ['beta'], optedOut: [] },
          },
        ));
        expect(stdioOut.isError).toBe(true);
        expect(stdioOut.code).toBe('invalid_params');
      }

      expect(await getCachedTraversal(engine, makeKey('default'))).not.toBeNull();
      expect(await getCachedTraversal(engine, makeKey('beta'))).not.toBeNull();
    }, 60_000);

    test('delete_skill refuses explicit source_id "" / null at validation instead of falling back to default', async () => {
      const skillEditorAuth: AuthInfo = {
        token: 'synthetic',
        clientId: 'agent-13044-skill',
        principal: { kind: 'oauth_client', id: 'agent-13044-skill' },
        scopes: ['read', 'write', 'skill_editor'],
        allowedOperations: ['delete_skill'],
        sourceId: 'default',
        allowedSources: ['default'],
      };
      for (const badSource of ['', null]) {
        const out = parseDispatch(await dispatchToolCall(
          engine,
          'delete_skill',
          {
            pack_id: 'pack-example',
            name: 'skill-example',
            request_id: randomUUID(),
            source_incarnation: randomUUID(),
            expected_revision: randomUUID(),
            source_id: badSource,
          },
          { remote: true, transport: 'http', sourceId: 'default', auth: skillEditorAuth },
        ));
        expect(out.isError).toBe(true);
        expect(out.code).toBe('invalid_params');
      }
    }, 60_000);

    describe('managed brain + real CLI gbrain call remove_link / gbrain unlink and household_replace null guards', () => {
      let home = '';
      let priorHome: string | undefined;
      let pgIsolated: Awaited<ReturnType<typeof isolatedPersistencePostgres>> | undefined;
      let activePglite: PGLiteEngine | undefined;
      let createLocalPglite: () => PGLiteEngine;

      const runCli = async (args: string[]) => {
        const child = Bun.spawn([process.execPath, '--no-env-file', CLI, ...args], {
          cwd: home,
          stdout: 'pipe',
          stderr: 'pipe',
          stdin: 'ignore',
          env: {
            PATH: process.env.PATH,
            HOME: home,
            GBRAIN_HOME: home,
            GBRAIN_DISABLE_UPDATE_CHECK: '1',
            GBRAIN_NO_BANNER: '1',
            GBRAIN_BACKUP_CHECK: '0',
          },
        });
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        return { stdout, stderr, code };
      };

      const withLocalEngine = async <T>(fn: (e: BrainEngine) => Promise<T>): Promise<T> => withEnv({ GBRAIN_HOME: home }, async () => {
        if (pgIsolated) return fn(pgIsolated.engine);
        const { database_path } = JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')) as { database_path: string };
        activePglite = createLocalPglite();
        await activePglite.connect({ database_path });
        try {
          return await fn(activePglite);
        } finally {
          await activePglite.disconnect();
          activePglite = undefined;
        }
      });

      beforeAll(async () => {
        home = mkdtempSync(join(tmpdir(), `gbrain-13044-cli-${backend}-`));
        priorHome = process.env.GBRAIN_HOME;
        // Hold GBRAIN_HOME at this brain's home for the whole test: a write the CLI child admits is queued in the
        // brain's shared queue, and this process may prepare it (host id comes from the process's current
        // GBRAIN_HOME), so the test process must never prepare it under another home.
        process.env.GBRAIN_HOME = home;
        createLocalPglite = () => new PGLiteEngine();
        if (backend === 'postgres') {
          pgIsolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
          const init = await runCli(['init', '--url', pgIsolated.databaseUrl, '--non-interactive', '--no-embedding']);
          expect(init.code, init.stderr).toBe(0);
          await pgIsolated.engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        } else {
          const init = await runCli(['init', '--pglite', '--no-embedding']);
          expect(init.code, init.stderr).toBe(0);
        }
      }, 120_000);

      afterAll(async () => {
        if (activePglite) await activePglite.disconnect();
        await pgIsolated?.close();
        if (home) rmSync(home, { recursive: true, force: true });
        if (home) {
          if (priorHome === undefined) delete process.env.GBRAIN_HOME;
          else process.env.GBRAIN_HOME = priorHome;
        }
      });

      test('preserves independent link_type and link_source selectors across managed fence, CLI, and household_replace', async () => {

        const from = 'people/alice-example';
        const to = 'companies/acme-example';
        const beta = 'companies/beta-example';
        const fenceKeys = async (e: BrainEngine) => {
          const page = await e.getPage(from, { sourceId: 'default' });
          expect(page).not.toBeNull();
          const fence = readPageLinksFence(page!);
          expect(fence.state).toBe('parsed');
          return fence.state === 'parsed'
            ? fence.rows.map((r) => `${r.to}|${r.type}|${r.source}`).sort()
            : [];
        };

        await withLocalEngine(async (e) => {
          await handleToolCall(e, 'put_page', { slug: from, content: '---\ntitle: Alice Example\ntype: person\n---\nBio.\n' });
          await handleToolCall(e, 'put_page', { slug: to, content: '---\ntitle: Acme Example\ntype: company\n---\nOrg.\n' });
          await handleToolCall(e, 'put_page', { slug: beta, content: '---\ntitle: Beta Example\ntype: company\n---\nOther Org.\n' });
          await handleToolCall(e, 'add_link', { from, to });
          await handleToolCall(e, 'add_link', { from, to, link_source: 'citation-graph' });
          await handleToolCall(e, 'add_link', { from, to, link_type: 'works_at', valid_from: '2026-01-01' });
          await handleToolCall(e, 'add_link', { from, to, link_type: 'invested_in' });
          await handleToolCall(e, 'add_link', { from, to: beta, link_type: 'works_at' });
        });

        const initialExpected = [
          `${to}||citation-graph`,
          `${to}||manual`,
          `${to}|invested_in|manual`,
          `${to}|works_at|manual`,
          `${beta}|works_at|manual`,
        ].sort();
        expect(await withLocalEngine(fenceKeys)).toEqual(initialExpected);

        // Invalid CLI gbrain call remove_link payloads fail with exit 2 and keep all 5 fence rows & dated transition.
        for (const payload of [
          JSON.stringify({ from, to, link_type: '   ' }),
          JSON.stringify({ from, to, link_type: null }),
          JSON.stringify({ from, to, link_source: '' }),
          JSON.stringify({ from, to, link_source: '   ' }),
          JSON.stringify({ from, to, link_source: null }),
          JSON.stringify({ from, to, link_type: '', link_source: '' }),
          JSON.stringify({ from, to, link_type: '', link_source: null }),
        ]) {
          const res = await runCli(['call', 'remove_link', payload]);
          expect(res.code, `call payload=${payload} stdout=${res.stdout} stderr=${res.stderr}`).toBe(2);
          const body = JSON.parse(res.stdout) as { code?: string; error?: string };
          expect(body.code ?? body.error).toBe('invalid_params');
        }

        // Invalid CLI gbrain unlink flags also fail closed.
        for (const argv of [
          ['unlink', from, to, '--link-type', '   ', '--json'],
          ['unlink', from, to, '--link-source', '', '--json'],
          ['unlink', from, to, '--link-source=', '--json'],
          ['unlink', from, to, '--link-type', '', '--link-source', '', '--json'],
        ]) {
          const res = await runCli(argv);
          expect(res.code, `unlink ${JSON.stringify(argv)} stdout=${res.stdout} stderr=${res.stderr}`).toBe(2);
          const body = JSON.parse(res.stdout) as { code?: string; error?: string };
          expect(body.code ?? body.error).toBe('invalid_params');
        }

        // Direct prepareManualLinkMutation defense-in-depth rejects invalid selectors too.
        await withLocalEngine(async (e) => {
          const page = await e.getPage(from, { sourceId: 'default' });
          for (const badIntent of [
            { slug: from, to, link_source: '' },
            { slug: from, to, link_source: null },
            { slug: from, to, link_type: '   ' },
            { slug: from, to, link_type: null },
          ]) {
            const code = await catchCode(() => prepareManualLinkMutation(
              e,
              {
                request_id: randomUUID(),
                operation: 'remove_link',
                source_id: 'default',
                slug: from,
                page_id: page!.id,
                intent: badIntent,
                authority: { remote: false },
              } as never,
              {} as never,
            ));
            expect(code, JSON.stringify(badIntent)).toBe('invalid_params');
          }
        });

        // Confirm all 5 fence rows and dated transitions survived intact.
        await withLocalEngine(async (e) => {
          expect(await fenceKeys(e)).toEqual(initialExpected);
          const dates = await e.executeRaw<{ link_type: string }>(
            `SELECT lt.link_type FROM link_transitions lt JOIN pages f ON f.id = lt.from_page_id WHERE f.slug = $1`,
            [from],
          );
          expect(dates.map((d) => d.link_type)).toEqual(['works_at']);
        });

        // Combined (link_type: "", link_source: "citation-graph") removes ONLY that single untyped fence row.
        const rmCombined = await runCli(['call', 'remove_link', JSON.stringify({ from, to, link_type: '', link_source: 'citation-graph' })]);
        expect(rmCombined.code, rmCombined.stderr).toBe(0);
        expect(JSON.parse(rmCombined.stdout)).toMatchObject({ status: 'ok', removed: 1 });
        expect(await withLocalEngine(fenceKeys)).toEqual([
          `${to}||manual`,
          `${to}|invested_in|manual`,
          `${to}|works_at|manual`,
          `${beta}|works_at|manual`,
        ].sort());

        // gbrain call remove_link with link_type: "" removes ONLY the remaining untyped manual row,
        // keeping works_at (+ its dated transition), invested_in, and unrelated beta!
        const rmUntypedCall = await runCli(['call', 'remove_link', JSON.stringify({ from, to, link_type: '' })]);
        expect(rmUntypedCall.code, rmUntypedCall.stderr).toBe(0);
        expect(JSON.parse(rmUntypedCall.stdout)).toMatchObject({ status: 'ok', removed: 1 });
        await withLocalEngine(async (e) => {
          expect(await fenceKeys(e)).toEqual([
            `${to}|invested_in|manual`,
            `${to}|works_at|manual`,
            `${beta}|works_at|manual`,
          ].sort());
          const dates = await e.executeRaw<{ link_type: string }>(
            `SELECT lt.link_type FROM link_transitions lt JOIN pages f ON f.id = lt.from_page_id WHERE f.slug = $1`,
            [from],
          );
          expect(dates.map((d) => d.link_type)).toEqual(['works_at']);
        });

        // Re-add untyped edge and verify gbrain unlink --link-type "" removes ONLY the untyped edge too.
        await withLocalEngine(async (e) => {
          await handleToolCall(e, 'add_link', { from, to });
        });
        const rmUntypedFlag = await runCli(['unlink', from, to, '--link-type', '', '--json']);
        expect(rmUntypedFlag.code, rmUntypedFlag.stderr).toBe(0);
        expect(JSON.parse(rmUntypedFlag.stdout)).toMatchObject({ status: 'ok', removed: 1 });
        await withLocalEngine(async (e) => {
          expect(await fenceKeys(e)).toEqual([
            `${to}|invested_in|manual`,
            `${to}|works_at|manual`,
            `${beta}|works_at|manual`,
          ].sort());
          const dates = await e.executeRaw<{ link_type: string }>(
            `SELECT lt.link_type FROM link_transitions lt JOIN pages f ON f.id = lt.from_page_id WHERE f.slug = $1`,
            [from],
          );
          expect(dates.map((d) => d.link_type)).toEqual(['works_at']);
        });

        // Legitimate explicit gbrain call remove_link removes only invested_in and keeps works_at + beta.
        const okCall = await runCli(['call', 'remove_link', JSON.stringify({ from, to, link_type: 'invested_in' })]);
        expect(okCall.code, okCall.stderr).toBe(0);
        expect(JSON.parse(okCall.stdout)).toMatchObject({ status: 'ok', removed: 1 });
        expect(await withLocalEngine(fenceKeys)).toEqual([
          `${to}|works_at|manual`,
          `${beta}|works_at|manual`,
        ].sort());

        // Absent-fence assertRemovalAttributable path: when ## Links is dropped while works_at has 2 sources
        // and a legacy sourceless transition, remove_link with link_type: "" removes ONLY the untyped orphan
        // without touching works_at or tripping link_dates_unattributed.
        await withLocalEngine(async (e) => {
          await handleToolCall(e, 'add_link', { from, to });
          await handleToolCall(e, 'add_link', { from, to, link_type: 'works_at', link_source: 'crm-sync' });
          await e.executeRaw(
            `UPDATE link_transitions SET link_source = NULL WHERE from_page_id = (SELECT id FROM pages WHERE slug = $1 AND source_id = 'default') AND link_type = 'works_at'`,
            [from],
          );
          const beforeDrop = await e.readPageSnapshot(from, { sourceId: 'default' });
          await handleToolCall(e, 'put_page', {
            slug: from,
            content: '---\ntitle: Alice Example\ntype: person\n---\nBio without links section.\n',
            expected_revision: beforeDrop!.revision,
          });
          const res = await handleToolCall(e, 'remove_link', { from, to, link_type: '' }) as { status: string; removed: number };
          expect(res).toEqual({ status: 'ok', removed: 1 });
          const remaining = await e.executeRaw<{ link_type: string; link_source: string }>(
            `SELECT l.link_type, l.link_source FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.slug = $1 AND t.slug = $2 ORDER BY l.link_type, l.link_source`,
            [from, to],
          );
          expect(remaining).toEqual([
            { link_type: 'works_at', link_source: 'crm-sync' },
            { link_type: 'works_at', link_source: 'manual' },
          ]);
        });

        // Also verify household_replace rejects explicit null selectors instead of whole-source replacement.
        await withLocalEngine(async (e) => {
          await e.setConfig('brain.timezone', 'America/Los_Angeles');
          await handleToolCall(e, 'household_add', {
            kind: 'supply',
            title: 'Alice tea',
            cadence: '30d',
            last_done: '2026-11-20',
            about: ['people/alice-example'],
            about_role: 'adult',
            handled_by: 'alice-example',
          });
          await addMember(e, 'alice-example', { remote: false });
          await addMember(e, 'bob-example', { remote: false });
          await addGroup(e, 'household-adults', ['alice-example', 'bob-example']);
          await addGroup(e, 'household-helpers', []);
          await addGroup(e, 'household-chats', []);
          await setOwner(e, 'alice-example');
          const minted = await mintLegacyToken(e, { name: 'hh-13044-owner', scopes: ['read', 'write'], takesHolders: ['world'] });
          await bindCredential(e, { kind: 'token', id: minted.id }, { member: 'alice-example' });
          __resetPrivateVisibilityCacheForTests();
          const provider = new GBrainOAuthProvider({
            sql: sqlQueryForEngine(e),
            transaction: (fn) => e.transaction((tx) => fn(sqlQueryForEngine(tx))),
          });
          expect(await provider.verifyAccessToken(minted.token)).toBeDefined();

          for (const bad of [{ about: null }, { source_id: null }, { role: null }]) {
            expect(await catchCode(() => handleToolCall(e, 'household_replace', bad))).toBe('invalid_params');
            const directCtx = {
              engine: e,
              remote: false,
              dryRun: false,
              sourceId: 'default',
              config: { engine: backend },
              logger: { info() {}, warn() {}, error() {} },
            } as unknown as OperationContext;
            expect(await catchCode(() => operationsByName.household_replace!.handler(directCtx, bad))).toBe('invalid_params');
          }
          const hhPage = await e.getPage('household/supplies/alice-tea', { sourceId: 'default' });
          expect((hhPage?.frontmatter as Record<string, unknown> | undefined)?.readable_by).toBeUndefined();
        });
      }, 180_000);
    });
  });
}
