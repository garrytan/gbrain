/**
 * #12103: DB connection drops during link target metadata reads (basename index,
 * live keyword lookup, batch metadata preload) must rethrow instead of being
 * swallowed into an empty basename index cache or null target. Swallowing them
 * made runLinksEffect treat valid wikilinks as obsolete, call deleteOwnedLinks,
 * and commit success — silently deleting valid links.
 *
 * Dual-backend: PGLite always; Postgres when DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { makeResolver } from '../src/core/link-extraction.ts';
import { createLinkTargetMetadataLoader, rethrowInterruptedLinkRead } from '../src/core/link-target-metadata.ts';
import { prepareAutomaticLinks } from '../src/core/persistence/links-preparation.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { due, passes } from './pathological/effects-fixture.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const TARGET = 'notes/deep/harbor-ledger';
const PAGE = 'notes/m-1';
const note = (slug: string, body: string, fm = '') =>
  `---\ntype: note\ntitle: ${slug}${fm ? `\n${fm}` : ''}\n---\n\n${body}\n`;

const coded = (code: string, message = `write ${code} 192.0.2.1:5432`, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(message), { code, ...extra });

const CONNECTION_DROP_CASES: Array<[string, () => Error]> = [
  ['CONNECTION_CLOSED', () => coded('CONNECTION_CLOSED')],
  ['CONNECTION_ENDED', () => coded('CONNECTION_ENDED')],
  ['ECONNRESET', () => coded('ECONNRESET')],
  ['57P01 admin_shutdown', () => coded('57P01', 'terminating connection due to administrator command')],
  ['08006 connection_failure', () => coded('08006', 'connection_failure')],
  ['53300 pool exhaustion', () => coded('53300', 'too many clients already')],
  ['EMAXCONNSESSION pooler cap', () => new Error('(EMAXCONNSESSION) max clients in session mode reached')],
  ['EAI_AGAIN code', () => coded('EAI_AGAIN', 'getaddrinfo EAI_AGAIN db.example.test')],
  ['EAI_AGAIN message-only', () => new Error('getaddrinfo EAI_AGAIN db.example.test')],
  ['ENOTFOUND without syscall', () => coded('ENOTFOUND', 'getaddrinfo ENOTFOUND db.example.test')],
  ['ENETUNREACH without syscall', () => coded('ENETUNREACH', 'connect ENETUNREACH 2600:1f16::1:5432')],
  ['EHOSTUNREACH without syscall', () => coded('EHOSTUNREACH', 'connect EHOSTUNREACH 192.0.2.1:5432')],
  ['ECONNREFUSED without syscall', () => coded('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:5432')],
  ['ECONNREFUSED connect', () => coded('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:5432', { syscall: 'connect' })],
  ['vanished Unix socket ENOENT', () => coded('ENOENT', 'connect ENOENT /tmp/.s.PGSQL.5432', { syscall: 'connect' })],
  ['CONNECT_TIMEOUT', () => coded('CONNECT_TIMEOUT', 'write CONNECT_TIMEOUT db.example.test:5432')],
  ['55P03 lock_timeout', () => coded('55P03', 'canceling statement due to lock timeout')],
  ['40P01 deadlock_detected', () => coded('40P01', 'deadlock detected')],
  ['40001 serialization_failure', () => coded('40001', 'could not serialize access')],
  ['25P02 in_failed_sql_transaction', () => coded('25P02', 'current transaction is aborted')],
  ['53200 out_of_memory', () => coded('53200', 'out of memory')],
  ['58030 io_error', () => coded('58030', 'could not read block')],
  ['XX000 internal_error', () => coded('XX000', 'internal error')],
  ['writer_pool_capacity', () => coded('writer_pool_capacity', 'No pool capacity')],
  ['0A000 stale cached plan (RevalidateCachedQuery)', () => coded('0A000', 'plan invalidation', { routine: 'RevalidateCachedQuery' })],
  ['0A000 stale cached plan (message)', () => coded('0A000', 'cached plan must not change result type')],
  ['owner_unavailable (RustEngine IPC)', () => coded('owner_unavailable', 'owner IPC disconnected')],
  ['owner_busy (RustEngine IPC)', () => coded('owner_busy', 'owner IPC backpressure')],
  ['timeout (RustEngine IPC)', () => coded('timeout', 'owner IPC call timed out')],
  ['cancelled (RustEngine IPC)', () => coded('cancelled', 'owner IPC call cancelled')],
  ['response_too_large (RustEngine IPC)', () => coded('response_too_large', 'owner IPC response frame exceeded maxFrameBytes')],
  ['owner_ipc_protocol (RustEngine IPC)', () => coded('owner_ipc_protocol', 'owner IPC framing error')],
  ['owner_ipc_peer_refused (RustEngine IPC)', () => coded('owner_ipc_peer_refused', 'owner IPC peer refused')],
  ['internal_error (RustEngine)', () => coded('internal_error', 'nested transaction rollback failed')],
  ['engine_closed (RustEngine)', () => coded('engine_closed', 'The Rust engine store is closed')],
  ['rust_store_locked (RustEngine)', () => coded('rust_store_locked', 'Another gbrain process has this brain open')],
  ['rust_store_unreadable (RustEngine)', () => coded('rust_store_unreadable', 'store_io error')],
  ['RustEngine aborted transaction (invalid_state)', () => coded('invalid_state', 'the transaction is aborted: prior failure')],
  ['pglite_busy (PGLite)', () => coded('pglite_busy', 'PGLite is busy')],
  ['pglite_closing (PgliteClosingError)', () => coded('pglite_closing', 'PGLite is closing', { name: 'PgliteClosingError' })],
  ['PGLite not connected', () => new Error('PGLite not connected. Call connect() first.')],
  ['statement_deadline (StatementDeadlineError)', () => coded('statement_deadline', 'statement deadline exceeded', { name: 'StatementDeadlineError' })],
  ['closed PGLite', () => new Error('PGlite is closed')],
  ['wrapped cause connection loss', () => new Error('query failed', { cause: coded('57P01', 'terminating connection due to administrator command') })],
  ['mixed-code AggregateError (Happy Eyeballs)', () => new AggregateError([
    coded('ENETUNREACH', 'connect ENETUNREACH 2600::1:5432', { syscall: 'connect' }),
    coded('ETIMEDOUT', 'connect ETIMEDOUT 192.0.2.1:5432', { syscall: 'connect' }),
  ], '')],
];

const NON_CONNECTION_CASES: Array<[string, () => Error]> = [
  ['plain unavailable error', () => new Error('index unavailable')],
  ['SQLSTATE 22P02 data error', () => coded('22P02', 'invalid input syntax for type uuid')],
  ['SQLSTATE 22P02 mentioning EAI_AGAIN', () => coded('22P02', 'invalid value EAI_AGAIN')],
  ['SQLSTATE 0A000 feature_not_supported (not stale plan)', () => coded('0A000', 'feature not supported')],
  ['RustEngine non-aborted invalid_state', () => coded('invalid_state', 'cannot call before connect')],
  ['filesystem ENOENT on open', () => coded('ENOENT', "ENOENT: no such file, open 'notes/a.md'", { syscall: 'open', path: 'notes/a.md' })],
  ['error quoting a file path with connection text', () => new Error("failed reading notes/connection closed.md")],
  ['error quoting a file path with EAI_AGAIN', () => new Error("failed reading notes/EAI_AGAIN.md")],
];

describe('rethrowInterruptedLinkRead & resolver connection-drop guards (#12103)', () => {
  for (const [label, makeErr] of CONNECTION_DROP_CASES) {
    test(`rethrowInterruptedLinkRead rethrows ${label}`, () => {
      const err = makeErr();
      expect(() => rethrowInterruptedLinkRead(err)).toThrow(err);
    });
  }

  for (const [label, makeErr] of NON_CONNECTION_CASES) {
    test(`rethrowInterruptedLinkRead does not rethrow ${label}`, () => {
      expect(() => rethrowInterruptedLinkRead(makeErr())).not.toThrow();
    });
  }

  test('basename index drop rethrows and does NOT cache an empty basename index on the resolver', async () => {
    let calls = 0;
    const drop = coded('EAI_AGAIN', 'getaddrinfo EAI_AGAIN db.example.test');
    const resolver = makeResolver(
      {
        getPage: async (slug: string) =>
          slug === TARGET ? { slug: TARGET, source_id: 'default', title: 'harbor-ledger', type: 'note', frontmatter: {} } : null,
      } as unknown as BrainEngine,
      {
        mode: 'live',
        sourceId: 'default',
        basenameIndex: async () => {
          calls++;
          if (calls === 1) throw drop;
          return new Map([['harbor-ledger', [TARGET]]]);
        },
      },
    );

    await expect(resolver.resolveBasenameMatches!('harbor-ledger')).rejects.toBe(drop);
    // Same resolver instance must retry and resolve once DB recovers (empty index was not cached).
    expect(await resolver.resolveBasenameMatches!('harbor-ledger')).toEqual([TARGET]);
    expect(calls).toBe(2);
  });

  test('live keyword lookup drop rethrows and does NOT cache null on the resolver', async () => {
    let calls = 0;
    const drop = coded('57P01', 'terminating connection due to administrator command');
    const resolver = makeResolver(
      {
        getPage: async (slug: string) =>
          slug === TARGET ? { slug: TARGET, source_id: 'default', title: 'Maritime Dispatch', type: 'note', frontmatter: {} } : null,
        findByTitleFuzzy: async () => null,
        searchKeyword: async () => {
          calls++;
          if (calls === 1) throw drop;
          return [{ slug: TARGET, title: 'Maritime Dispatch', type: 'note', score: 0.95 }];
        },
      } as unknown as BrainEngine,
      { mode: 'live', sourceId: 'default' },
    );

    await expect(resolver.resolve('harbor beacon')).rejects.toBe(drop);
    // Same resolver instance must retry and resolve once DB recovers (null was not cached).
    expect(await resolver.resolve('harbor beacon')).toBe(TARGET);
    expect(calls).toBe(2);
  });

  test('batch metadata loader preload rethrows connection drop instead of disabling batching', async () => {
    let calls = 0;
    const drop = coded('CONNECTION_CLOSED');
    const loader = createLinkTargetMetadataLoader({
      readReflexPages: async () => {
        calls++;
        if (calls === 1) throw drop;
        return [{ slug: TARGET, source_id: 'default', title: 'harbor-ledger', type: 'note', frontmatter: {} }];
      },
      readSiblingGroupRows: async () => [],
      getPage: async () => {
        throw new Error('should not fall back to getPage when batching stays enabled');
      },
    } as unknown as BrainEngine);

    await expect(loader.preload('default', [TARGET])).rejects.toBe(drop);
    await loader.preload('default', [TARGET]);
    expect(await loader.get(TARGET, 'default')).toMatchObject({ slug: TARGET });
    expect(calls).toBe(2);
  });

  test('non-connection failures in basename index and keyword lookup still resolve as empty / null', async () => {
    const resolver = makeResolver(
      {
        findByTitleFuzzy: async () => null,
        searchKeyword: async () => { throw new Error('search unavailable'); },
      } as unknown as BrainEngine,
      {
        mode: 'live',
        sourceId: 'default',
        basenameIndex: async () => { throw new Error('index unavailable'); },
      },
    );

    expect(await resolver.resolveBasenameMatches!('harbor-ledger')).toEqual([]);
    expect(await resolver.resolve('harbor beacon')).toBeNull();
  });

  test('57014 statement_timeout is rethrown in ensureBasenameIndex (never caches empty index) while Step 4 searchKeyword keeps early-57014 fallback', async () => {
    const stmtTimeout = coded('57014', 'canceling statement due to statement timeout');
    let basenameCalls = 0;
    const basenameResolver = makeResolver(
      {
        getPage: async (slug: string) =>
          slug === TARGET ? { slug: TARGET, source_id: 'default', title: 'harbor-ledger', type: 'note', frontmatter: {} } : null,
      } as unknown as BrainEngine,
      {
        mode: 'live',
        sourceId: 'default',
        basenameIndex: async () => {
          basenameCalls++;
          if (basenameCalls === 1) throw stmtTimeout;
          return new Map([['harbor-ledger', [TARGET]]]);
        },
      },
    );
    await expect(basenameResolver.resolveBasenameMatches!('harbor-ledger')).rejects.toBe(stmtTimeout);
    expect(await basenameResolver.resolveBasenameMatches!('harbor-ledger')).toEqual([TARGET]);
    expect(basenameCalls).toBe(2);

    const kwResolver = makeResolver(
      {
        findByTitleFuzzy: async () => null,
        searchKeyword: async () => { throw stmtTimeout; },
      } as unknown as BrainEngine,
      { mode: 'live', sourceId: 'default' },
    );
    expect(await kwResolver.resolve('harbor beacon')).toBeNull();
  });
});

const E2E_DROPS: Array<[string, () => Error]> = [
  ['CONNECTION_CLOSED', () => coded('CONNECTION_CLOSED')],
  ['57P01', () => coded('57P01', 'terminating connection due to administrator command')],
  ['53300', () => coded('53300', 'too many clients already')],
  ['EAI_AGAIN', () => coded('EAI_AGAIN', 'getaddrinfo EAI_AGAIN db.example.test')],
];

for (const backend of testBackends()) {
  describe(`[${backend}] links effect preserves valid wikilinks on DB connection drop (#12103)`, () => {
    const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

    for (const [name, makeErr] of E2E_DROPS) {
      test(`${name} during basename-index read: owned wikilink survives and effect retries cleanly`, () =>
        managedBrain(async ({ engine, ctx }) => {
          await engine.setConfig('link_resolution.global_basename', 'true');
          const remote = {
            remote: true as const,
            transport: 'http' as const,
            config: ctx.config,
            sourceId: 'default',
            logger: ctx.logger,
            auth: { token: 'fixture', clientId: 'fixture-client', scopes: ['read', 'write'], sourceId: 'default' },
          };
          const call = async (op: string, args: Record<string, unknown>) => {
            const response = await dispatchToolCall(engine, op, args, remote as never);
            return JSON.parse((response.content[0] as { text: string }).text) as { state?: string; revision?: string };
          };
          const put = async (slug: string, body: string) => {
            const { revision } = await call('get_page', { slug });
            const res = await call('put_page', {
              request_id: randomUUID(),
              slug,
              content: note(slug, body),
              ...(revision ? { expected_revision: revision } : {}),
            });
            expect(res.state).toBe('committed');
            await disposePersistenceConsumer(engine);
          };
          const edges = async () =>
            (await engine.executeRaw<{ slug: string }>(
              `SELECT t.slug FROM links l JOIN pages f ON f.id=l.from_page_id JOIN pages t ON t.id=l.to_page_id
               WHERE f.slug=$1 AND l.link_source='mcp-remote-mention' ORDER BY t.slug`,
              [PAGE],
            )).map(row => row.slug);
          const latestLinksEffect = async () =>
            (await engine.executeRaw<{ state: string; removed: number | null }>(
              `SELECT state, (outcome->>'removed')::int AS removed
               FROM persistence_effects WHERE kind='links' AND data->>'slug'=$1 ORDER BY id DESC LIMIT 1`,
              [PAGE],
            ))[0];

          await put(TARGET, 'Target body.');
          await put(PAGE, 'See [[harbor-ledger]].');
          await due(engine);
          await passes(engine, ctx.config, 3);
          expect(await edges()).toEqual([TARGET]);

          // Edit the page while keeping the same valid wikilink.
          await put(PAGE, 'See [[harbor-ledger]]. Additional note.');

          // Inject a one-shot connection drop on the basename index query.
          const realExecuteRaw = engine.executeRaw;
          let drops = 0;
          (engine as { executeRaw: unknown }).executeRaw = function (this: BrainEngine, sql: string, ...rest: unknown[]) {
            if (!drops && /array_agg\(slug\)/.test(sql)) {
              drops++;
              return Promise.reject(makeErr());
            }
            return (realExecuteRaw as (...args: unknown[]) => Promise<unknown>).call(this, sql, ...rest);
          };
          try {
            await due(engine);
            await passes(engine, ctx.config, 1);
          } finally {
            engine.executeRaw = realExecuteRaw;
          }

          expect(drops).toBe(1);
          // Valid link MUST NOT be silently deleted and effect MUST NOT commit with removed=1.
          expect(await edges()).toEqual([TARGET]);
          expect(await latestLinksEffect()).toMatchObject({ state: 'queued', removed: null });

          // Once the DB recovers, the retried effect commits with removed=0 and preserves the link.
          await due(engine);
          await passes(engine, ctx.config, 2);
          expect(await edges()).toEqual([TARGET]);
          expect(await latestLinksEffect()).toMatchObject({ state: 'committed', removed: 0 });
        }, { databaseUrl }),
      120_000);
    }

    test('default config (global_basename off): DB drop during live keyword lookup in prepareAutomaticLinks rethrows instead of dropping edge', () =>
      managedBrain(async ({ engine, ctx }) => {
        const remote = {
          remote: true as const,
          transport: 'http' as const,
          config: ctx.config,
          sourceId: 'default',
          logger: ctx.logger,
          auth: { token: 'fixture', clientId: 'fixture-client', scopes: ['read', 'write'], sourceId: 'default' },
        };
        const put = async (slug: string, content: string) => {
          const response = await dispatchToolCall(engine, 'put_page', { request_id: randomUUID(), slug, content }, remote as never);
          expect(JSON.parse((response.content[0] as { text: string }).text).state).toBe('committed');
          await disposePersistenceConsumer(engine);
        };
        await put(TARGET, '---\ntype: concept\ntitle: Maritime Dispatch\n---\n\nHarbor Beacon reference document.\n');
        await put(PAGE, '---\ntype: note\ntitle: Note\nrelated:\n  - Harbor Beacon\n---\n\nNotes on shipping.\n');

        const snapshot = (await engine.readPageSnapshot(PAGE, { sourceId: 'default' }))!;
        const realSearchKeyword = engine.searchKeyword.bind(engine);
        const drop = coded('ECONNRESET', 'read ECONNRESET');
        let calls = 0;
        engine.searchKeyword = async (...args) => {
          calls++;
          if (calls === 1) throw drop;
          return realSearchKeyword(...args);
        };
        try {
          await expect(
            prepareAutomaticLinks(engine, PAGE, { ...snapshot.page, frontmatter: snapshot.page.frontmatter ?? {} }, 'default'),
          ).rejects.toBe(drop);
          expect(calls).toBe(1);
        } finally {
          engine.searchKeyword = realSearchKeyword;
        }
      }, { databaseUrl }),
    120_000);
  });
}
