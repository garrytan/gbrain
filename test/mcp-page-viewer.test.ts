import { describe, expect, test } from 'bun:test';
import { operations } from '../src/core/operations.ts';
import { buildToolDefs } from '../src/mcp/tool-defs.ts';
import { PAGE_VIEWER_HTML, PAGE_VIEWER_RESOURCE, PAGE_VIEWER_URI, pageViewerToolResult } from '../src/mcp/page-viewer.ts';
import { installCapabilitiesResource } from '../src/mcp/capabilities.ts';
import { ListResourcesRequestSchema, ReadResourceRequestSchema } from '@modelcontextprotocol/sdk/types.js';

describe('MCP page viewer', () => {
  test('links get_page and put_page to a standard MCP App resource', () => {
    const defs = new Map(buildToolDefs(operations).map(def => [def.name, def]));
    for (const name of ['get_page', 'put_page']) {
      const def = defs.get(name)!;
      expect(def._meta?.ui?.resourceUri).toBe(PAGE_VIEWER_URI);
    }
    expect(defs.get('search')?._meta).toBeUndefined();
  });

  test('registers a self-contained HTML MCP App resource', () => {
    expect(PAGE_VIEWER_RESOURCE).toMatchObject({
      uri: PAGE_VIEWER_URI,
      mimeType: 'text/html;profile=mcp-app',
    });
    expect(PAGE_VIEWER_HTML).toContain('ui/notifications/tool-result');
    expect(PAGE_VIEWER_HTML).toContain('tools/call');
    expect(PAGE_VIEWER_HTML).toContain("page.state === 'committed'");
    expect(PAGE_VIEWER_HTML).toContain('The page write has not been confirmed as committed.');
    expect(PAGE_VIEWER_HTML).not.toContain('/admin/api/page-viewer');
  });

  test('serves the viewer through the standard resource list and read handlers', async () => {
    const handlers = new Map<unknown, (request?: any) => Promise<any>>();
    installCapabilitiesResource({ setRequestHandler: (schema: unknown, handler: (request?: any) => Promise<any>) => handlers.set(schema, handler) } as any, () => ({}));
    const listed = await handlers.get(ListResourcesRequestSchema)!();
    expect(listed.resources.some((resource: { uri: string }) => resource.uri === PAGE_VIEWER_URI)).toBe(true);
    const read = await handlers.get(ReadResourceRequestSchema)!({ params: { uri: PAGE_VIEWER_URI } });
    expect(read.contents[0]).toMatchObject({ uri: PAGE_VIEWER_URI, mimeType: 'text/html;profile=mcp-app' });
    expect(read.contents[0].text).toBe(PAGE_VIEWER_HTML);
  });

  test('returns successful page objects as structuredContent without changing text', () => {
    const result = { content: [{ type: 'text' as const, text: '{"slug":"notes/example"}' }] };
    expect(pageViewerToolResult('get_page', result)).toEqual({
      ...result,
      structuredContent: { slug: 'notes/example' },
    });
    expect(pageViewerToolResult('put_page', result).structuredContent).toEqual({ slug: 'notes/example' });
    expect(pageViewerToolResult('search', result)).toEqual(result);
    expect(pageViewerToolResult('get_page', { ...result, isError: true })).toEqual({ ...result, isError: true });
  });
});
