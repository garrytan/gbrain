/**
 * `remember` lists content_origin after every other field, on every tool list.
 *
 * 1. Protects: a small model fills in `fact` and `provenance` by their real names. With content_origin before them it
 *    made up names such as `provenance_note`, and gbrain refused the save.
 * 2. Fails when: someone moves the field up, or adds a new one below it.
 * 3. Real seams: the lists the server builds for each surface, lenient and strict.
 */
import { expect, test } from 'bun:test';
import { MCP_SURFACES } from '../src/core/mcp-surface-names.ts';
import { operations } from '../src/core/operations.ts';
import { filterOpsForSurface } from '../src/mcp/surface.ts';
import { buildToolDefs } from '../src/mcp/tool-defs.ts';

for (const surface of MCP_SURFACES) for (const strictParams of [false, true]) {
  test(`${surface}${strictParams ? ', strict' : ''}: content_origin comes last`, () => {
    const remember = buildToolDefs(filterOpsForSurface(operations, surface), { strictParams }).find(tool => tool.name === 'remember')!;
    const own = new Set(Object.keys(operations.find(op => op.name === 'remember')!.params));
    const fields = Object.keys(remember.inputSchema.properties).filter(name => own.has(name));
    expect(fields).toContain('fact');
    expect(fields.at(-1)).toBe('content_origin');
  });
}
