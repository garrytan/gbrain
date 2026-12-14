import { describe, expect, mock, test } from 'bun:test';
import { loadOperation } from '../src/core/operation-load.ts';
import { backlinkTypeFilter, readBacklinkPage } from '../src/core/ops/backlinks-paged.ts';
import { resolveCodeIntelScope, routeCodeIntelScope } from '../src/core/ops/context.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { findInvalidParam, normalizeOptionalParams } from '../src/mcp/validate-params.ts';

function stubCtx(overrides: Partial<OperationContext> = {}) {
  const access = mock(() => { throw new Error('unexpected engine access'); });
  const ctx = {
    remote: false,
    sourceId: 'default',
    engine: new Proxy({}, { get: access }),
    ...overrides,
  } as OperationContext;
  return { ctx, access };
}

const codeOps = [
  { name: 'code_callers', args: { symbol: 'example' } },
  { name: 'code_callees', args: { symbol: 'example' } },
  { name: 'code_blast', args: { symbol: 'example' } },
  { name: 'code_flow', args: { entry_point: 'example' } },
] as const;

const backlinkModes = [
  { label: 'edge mode', args: { slug: 'notes/example' }, valid: 'note' },
  { label: 'page mode', args: { slug: 'notes/example', group: 'page' }, valid: 'untyped' },
] as const;

describe('code intelligence blank source_id validation', () => {
  for (const { name, args } of codeOps) {
    describe(name, () => {
      for (const value of ['', ' \t ']) {
        test(`resolveCodeIntelScope and routeCodeIntelScope reject ${JSON.stringify(value)} with invalid_params`, async () => {
          const { ctx, access } = stubCtx({ localFederatedSourceIds: ['default', 'secondary'] });
          expect(() => resolveCodeIntelScope(ctx, value, false, name)).toThrow(expect.objectContaining({ code: 'invalid_params' }));
          await expect(routeCodeIntelScope(ctx, value, false, name)).rejects.toMatchObject({ code: 'invalid_params' });
          expect(access).not.toHaveBeenCalled();
        });

        test(`handler rejects ${JSON.stringify(value)} before touching the engine`, async () => {
          const op = (await loadOperation(name))!;
          const { ctx, access } = stubCtx();
          await expect(op.handler(ctx, { ...args, source_id: value })).rejects.toMatchObject({ code: 'invalid_params' });
          expect(access).not.toHaveBeenCalled();
        });
      }

      test('omitted, valid, and __all__ source_id keep their existing scope behavior', async () => {
        const { ctx } = stubCtx();
        expect(resolveCodeIntelScope(ctx, undefined, false, name)).toEqual({ allSources: false, sourceId: 'default' });
        expect(resolveCodeIntelScope(ctx, 'default', false, name)).toEqual({ allSources: false, sourceId: 'default' });
        expect(resolveCodeIntelScope(ctx, '__all__', false, name)).toEqual({ allSources: true, sourceId: undefined });
        expect(await routeCodeIntelScope(ctx, 'default', false, name)).toEqual({ allSources: false, sourceId: 'default' });
      });

      test('whitespace-only source_id survives MCP normalization and is rejected by the handler', async () => {
        const op = (await loadOperation(name))!;
        const normalized = normalizeOptionalParams(op, { ...args, source_id: ' \t ' });
        expect(normalized).toEqual({ ...args, source_id: ' \t ' });
        expect(findInvalidParam(op, normalized)).toBeNull();
        const { ctx, access } = stubCtx();
        await expect(op.handler(ctx, normalized)).rejects.toMatchObject({ code: 'invalid_params' });
        expect(access).not.toHaveBeenCalled();
      });

      test('MCP optional absent-idiom normalization stays intact for "" and null', async () => {
        const op = (await loadOperation(name))!;
        expect(normalizeOptionalParams(op, { ...args, source_id: '' })).toEqual(args);
        expect(normalizeOptionalParams(op, { ...args, source_id: null })).toEqual(args);
        expect(normalizeOptionalParams(op, { ...args, source_id: 'default' })).toEqual({ ...args, source_id: 'default' });
      });
    });
  }
});

describe('get_backlinks blank referrer type validation', () => {
  for (const value of ['', ' \t ']) {
    test(`backlinkTypeFilter and readBacklinkPage reject ${JSON.stringify(value)} before touching the engine`, async () => {
      const { ctx, access } = stubCtx();
      const policy = { sourceId: 'default' };
      await expect(backlinkTypeFilter(ctx, { slug: 'notes/example', type: value }, policy)).rejects.toMatchObject({ code: 'invalid_params' });
      await expect(readBacklinkPage(ctx, { slug: 'notes/example', group: 'page', type: value }, policy)).rejects.toMatchObject({ code: 'invalid_params' });
      expect(access).not.toHaveBeenCalled();
    });
  }

  test('backlinkTypeFilter keeps omission and null unchanged without touching the engine', async () => {
    const { ctx, access } = stubCtx();
    const policy = { sourceId: 'default' };
    expect(await backlinkTypeFilter(ctx, { slug: 'notes/example' }, policy)).toBeUndefined();
    expect(await backlinkTypeFilter(ctx, { slug: 'notes/example', type: null }, policy)).toBeUndefined();
    expect(access).not.toHaveBeenCalled();
  });

  for (const { label, args, valid } of backlinkModes) {
    describe(label, () => {
      for (const value of ['', ' \t ']) {
        test(`handler rejects ${JSON.stringify(value)} before touching the engine`, async () => {
          const op = (await loadOperation('get_backlinks'))!;
          const { ctx, access } = stubCtx();
          await expect(op.handler(ctx, { ...args, type: value })).rejects.toMatchObject({ code: 'invalid_params' });
          expect(access).not.toHaveBeenCalled();
        });
      }

      test('whitespace-only type survives MCP normalization and is rejected by the handler', async () => {
        const op = (await loadOperation('get_backlinks'))!;
        const normalized = normalizeOptionalParams(op, { ...args, type: ' \t ' });
        expect(normalized).toEqual({ ...args, type: ' \t ' });
        expect(findInvalidParam(op, normalized)).toBeNull();
        const { ctx, access } = stubCtx();
        await expect(op.handler(ctx, normalized)).rejects.toMatchObject({ code: 'invalid_params' });
        expect(access).not.toHaveBeenCalled();
      });

      test('MCP optional absent-idiom normalization stays intact for "" and null', async () => {
        const op = (await loadOperation('get_backlinks'))!;
        expect(normalizeOptionalParams(op, { ...args, type: '' })).toEqual(args);
        expect(normalizeOptionalParams(op, { ...args, type: null })).toEqual(args);
        expect(normalizeOptionalParams(op, { ...args, type: valid })).toEqual({ ...args, type: valid });
      });
    });
  }
});
