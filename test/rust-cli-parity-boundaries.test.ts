import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportTreeBytes, refusalForMcpReply } from './helpers/rust-cli-parity-boundaries.ts';

describe('Rust CLI parity boundaries', () => {
  test('does not parse successful MCP content as a refusal', () => {
    const text = JSON.stringify({ result: { isError: false, content: [{ type: 'text', text: 'saved [note]' }], code: 'note' } });
    expect(refusalForMcpReply({ isError: false, text })).toBeNull();
    expect(refusalForMcpReply({ isError: false, text: JSON.stringify({ code: 'engine_capability_missing', detail: 'member=get_page capability=access_control' }) })).toBeNull();
  });

  test('parses a refusal only after the MCP reply is an error', () => {
    const text = JSON.stringify({ code: 'engine_capability_missing', detail: 'member=get_page capability=access_control' });
    expect(refusalForMcpReply({ isError: true, text })).toEqual({ code: 'engine_capability_missing', member: 'get_page' });
  });

  test('rejects links before it can read their targets', () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-export-boundary-'));
    const outside = join(root, 'outside.txt');
    const exportDir = join(root, 'export');
    mkdirSync(exportDir);
    writeFileSync(outside, 'not an export file');
    symlinkSync(outside, join(exportDir, 'outside-link'));
    expect(() => exportTreeBytes(exportDir)).toThrow('symbolic link');
  });

  test('preserves regular export file bytes', () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-export-boundary-'));
    writeFileSync(join(root, 'page.md'), 'body\n');
    expect(exportTreeBytes(root)).toEqual(Buffer.from('== page.md (5 bytes)\nbody\n\n'));
  });

  test('keeps a markdown page body path raw for its caller to compare', () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-export-boundary-'));
    const pagePath = '/var/tmp/other-brain/private.db';
    writeFileSync(join(root, 'page.md'), `Path in content: ${pagePath}\n`);
    expect(exportTreeBytes(root).toString('utf8')).toContain(pagePath);
  });
});
