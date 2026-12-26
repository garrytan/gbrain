/** A managed import refuses one file holding a NUL byte, by name, instead of sending it to admission. */
import { describe, expect, test } from 'bun:test';
import { managedImportContent } from '../src/core/persistence/import-prepare.ts';

function outcome(path: string, text: string): { error?: { code?: string; message: string } } {
  try {
    managedImportContent(path, Buffer.from(text));
    return {};
  } catch (e) {
    return { error: e as { code?: string; message: string } };
  }
}

describe('managed import NUL byte refusal', () => {
  test('refuses a Markdown file with a NUL byte as content_null_bytes naming the file and line', () => {
    const result = outcome('notes/n150.md', 'first\nText from a PDF\u0000 with a stray byte.\n');
    expect(result.error?.code).toBe('content_null_bytes');
    expect(result.error?.message).toContain('notes/n150.md');
    expect(result.error?.message).toContain('line 2');
  });

  test('still accepts a clean Markdown file', () => {
    expect(outcome('notes/n001.md', 'Synthetic note 001.\n').error).toBeUndefined();
  });
});
