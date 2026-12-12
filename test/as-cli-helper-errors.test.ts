/**
 * The `--as` test helper (test/helpers/as-cli.ts) answers a refusal as `{ error: <code>, message }` so a case can compare it
 * with the member's remote reply. It must not turn an unexpected failure into that shape: a handler that throws a TypeError,
 * or an `internal_error`, before doing its work leaves "the field is absent" and "the link is still there" both true, so a
 * negative assertion would pass on a call that never ran. Such a failure propagates; only a refusal comes back as a value.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { operationsByName } from '../src/core/operations.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { asCliCall } from './helpers/as-cli.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const OP = 'get_stats';
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  for (const m of [OWNER, MEMBER]) await addMember(engine, m);
  await setOwner(engine, OWNER);
}, 120_000);

afterAll(() => engine.disconnect());

async function withHandler<T>(handler: () => Promise<unknown>, run: () => Promise<T>): Promise<T> {
  const op = operationsByName[OP]!;
  const real = op.handler;
  op.handler = handler as never;
  try { return await run(); } finally { op.handler = real; }
}

describe('asCliCall answers a refusal as a value and lets an unexpected failure through', () => {
  test('control: the real handler answers as a successful result', async () => {
    const out = await asCliCall(engine, MEMBER, OP, {});
    expect(out).toBeDefined();
    expect((out as { error?: unknown }).error).toBeUndefined();
  });

  test('a refusal comes back as { error, message }', async () => {
    const out = await withHandler(async () => { throw new OperationError('permission_denied', 'no'); }, () => asCliCall(engine, MEMBER, OP, {}));
    expect(out).toEqual({ error: 'permission_denied', message: 'no' });
  });

  test('an unexpected TypeError propagates', async () => {
    await expect(withHandler(async () => { throw new TypeError('x is undefined'); }, () => asCliCall(engine, MEMBER, OP, {}))).rejects.toThrow('x is undefined');
  });

  test('an internal_error propagates', async () => {
    await expect(withHandler(async () => { throw new OperationError('internal_error', 'boom'); }, () => asCliCall(engine, MEMBER, OP, {}))).rejects.toThrow('boom');
  });

  test('a case that names its refusal codes gets those and no other', async () => {
    const throwing = async () => { throw new OperationError('permission_denied', 'no'); };
    expect(await withHandler(throwing, () => asCliCall(engine, MEMBER, OP, {}, ['permission_denied']))).toEqual({ error: 'permission_denied', message: 'no' });
    await expect(withHandler(throwing, () => asCliCall(engine, MEMBER, OP, {}, ['not_found']))).rejects.toThrow('no');
  });
});
