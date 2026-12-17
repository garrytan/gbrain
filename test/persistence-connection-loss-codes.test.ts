/**
 * An accepted managed write whose publication lost its database connection is given back and published by a later
 * claim. That held only for ECONNRESET, CONNECTION_CLOSED and CONNECTION_ENDED: the same loss reported as a socket the
 * peer aborted, a pool the driver destroyed, a connect that timed out or a name lookup that failed for now (Docker's
 * resolver, while the database container restarts) ended the write `failed`/`storage_error`, and it was never applied.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { submissionAuthority } from '../src/core/persistence/authority.ts';
import { publishMutation } from '../src/core/persistence/coordinator.ts';
import { localHostId, registerLocalWriter } from '../src/core/persistence/identity.ts';
import { admitWrite, claimNextWrite, getWriteRequestById } from '../src/core/persistence/journal.ts';
import { transientDatabaseFailure } from '../src/core/persistence/transient-retry.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

/** postgres.js's own shape for a connection error: the code, repeated in the message with the address it was for. */
const driver = (code: string) => Object.assign(new Error(`write ${code} 192.0.2.1:5432`), { code, errno: code, address: '192.0.2.1', port: 5432 });

const lost: Array<[string, () => Error]> = [
  ['ECONNABORTED', () => driver('ECONNABORTED')],
  ['EPIPE', () => driver('EPIPE')],
  ['CONNECTION_DESTROYED', () => driver('CONNECTION_DESTROYED')],
  ['CONNECT_TIMEOUT', () => driver('CONNECT_TIMEOUT')],
  ['EAI_AGAIN', () => Object.assign(new Error('getaddrinfo EAI_AGAIN db.example.invalid'), { code: 'EAI_AGAIN', syscall: 'getaddrinfo' })],
];

describe('transientDatabaseFailure', () => {
  for (const [code, make] of lost) test(`${code} is a lost connection`, () => expect(transientDatabaseFailure(make())).toBe(true));
  test('an EPIPE with no database address is a child process\'s, not a lost connection', () => {
    expect(transientDatabaseFailure(Object.assign(new Error('write EPIPE'), { code: 'EPIPE', syscall: 'write' }))).toBe(false);
  });
  test('ENOTFOUND, a name that does not resolve, is a configuration error', () => {
    expect(transientDatabaseFailure(Object.assign(new Error('getaddrinfo ENOTFOUND db.example.invalid'), { code: 'ENOTFOUND', syscall: 'getaddrinfo' }))).toBe(false);
  });
});

for (const kind of testBackends()) describe(`a write whose publication loses its connection [${kind}]`, () => {
  let engine: BrainEngine;
  let scratch: string;
  let close: (() => Promise<void>) | undefined;
  let incarnation: string;
  const sourceId = 'connection-loss-codes';
  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'gbrain-connection-loss-codes-'));
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      engine = new PGLiteEngine();
      await engine.connect({ database_path: join(scratch, 'brain') }); await engine.initSchema();
    }
    await withEnv({ GBRAIN_HOME: scratch }, () => registerLocalWriter(engine, 'cli'));
    [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>('INSERT INTO sources(id,name) VALUES($1,$1) RETURNING incarnation', [sourceId]);
  }, 120_000);
  afterAll(async () => {
    await engine?.disconnect();
    if (close) await close();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  for (const [code, make] of lost) test(`${code}: the write is queued again and the next claim publishes it`, () => withEnv({ GBRAIN_HOME: scratch }, async () => {
    const slug = `notes/${code.toLowerCase().replace(/_/g, '-')}`;
    const ctx: OperationContext = { engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId, logger: { info() {}, warn() {}, error() {} } };
    const authority = await submissionAuthority(ctx, 'put_page', sourceId, incarnation, slug);
    const admitted = await admitWrite(engine, { principal: authority.principal, authority, operation: 'put_page', sourceId,
      sourceIncarnation: incarnation, slug, requestId: randomUUID(), callerIntent: {}, intent: {} });

    const first = (await claimNextWrite(engine, localHostId()))!;
    expect(first.id).toBe(admitted.id);
    await publishMutation(engine, first, { observedRevision: null, apply: async () => { throw make(); } }, localHostId());
    expect(await getWriteRequestById(engine, admitted.id)).toMatchObject({ state: 'queued', blocked_reason: 'database_contention', error_code: null });

    const second = (await claimNextWrite(engine, localHostId()))!;
    expect(second.id).toBe(admitted.id);
    await publishMutation(engine, second, { observedRevision: null, apply: async tx => {
      await tx.putPage(slug, { type: 'note', title: 'Example', compiled_truth: `kept after ${code}`, timeline: '', frontmatter: {} }, { sourceId });
      return {};
    } }, localHostId());
    expect((await getWriteRequestById(engine, admitted.id))!.state).toBe('committed');
    expect((await engine.getPage(slug, { sourceId }))!.compiled_truth).toBe(`kept after ${code}`);
  }), 120_000);
});
