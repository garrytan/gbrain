/**
 * #2844 + GST-6450: POST /mcp SDK v2 handler lifecycle & shutdown cleanup pin.
 *
 * Under MCP SDK v2 (`createMcpHandler` + `toNodeHandler`), the SDK owns
 * per-request stateless transport/server teardown internally, and the single
 * mounted handler exposes `mcpHandler.close()` to close active SSE
 * `subscriptions/listen` streams before the HTTP listener drains.
 *
 * This pin asserts:
 *   1. No manual per-request `new StreamableHTTPServerTransport(` leaks remain
 *      in the serve-http surface.
 *   2. Exactly one `createMcpHandler(` + `toNodeHandler(` pair is constructed
 *      in `src/commands/serve-http-mcp.ts`, with `maxRequestBodySize` passed
 *      to both.
 *   3. `mountMcp` returns a `close` hook wired to `mcpHandler.close()` and
 *      `serve-http.ts` passes `closeMcp` into `waitForHttpServerLifecycle` so
 *      open streams close before `server.close()`.
 */
import { describe, test, expect } from 'bun:test';
import { surfaceFileSource, surfaceSource } from './helpers/source-surface.ts';

describe('POST /mcp transport cleanup (#2844 / GST-6450)', () => {
  const mcpSrc = surfaceFileSource('serve-http', 'src/commands/serve-http-mcp.ts');
  const httpSrc = surfaceFileSource('serve-http', 'src/commands/serve-http.ts');

  test('no manual per-request StreamableHTTPServerTransport construction remains in serve-http', () => {
    expect(surfaceSource('serve-http')).not.toContain('new StreamableHTTPServerTransport(');
  });

  test('mountMcp builds one createMcpHandler + toNodeHandler pair with maxRequestBodySize on both', () => {
    const handlerIdx = mcpSrc.indexOf('createMcpHandler(');
    expect(handlerIdx).toBeGreaterThan(-1);
    expect(mcpSrc.indexOf('createMcpHandler(', handlerIdx + 1)).toBe(-1);

    const nodeIdx = mcpSrc.indexOf('toNodeHandler(', handlerIdx);
    expect(nodeIdx).toBeGreaterThan(handlerIdx);
    expect(mcpSrc.indexOf('toNodeHandler(', nodeIdx + 1)).toBe(-1);

    expect(mcpSrc.slice(handlerIdx, nodeIdx)).toContain('maxRequestBodySize');
    expect(mcpSrc.slice(nodeIdx, nodeIdx + 200)).toContain('maxRequestBodySize');
  });

  test('mountMcp exposes mcpHandler.close() and serve-http wires closeMcp before listener close', () => {
    expect(mcpSrc).toContain('mcpHandler.close()');
    expect(httpSrc).toContain('const { close: closeMcp } = mountMcp(app, ctx);');
    expect(httpSrc).toContain('waitForHttpServerLifecycle(httpServer, { closeMcp })');
  });
});
