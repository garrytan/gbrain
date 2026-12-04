import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFile, importFromContent } from '../src/core/import-file.ts';

function mockEngine(): BrainEngine {
  const calls: { method: string; args: any[] }[] = [];
  const pages = new Map<string, { slug: string; content_hash: string; title: string; type: string; frontmatter: Record<string, unknown> }>();

  const engine = new Proxy({} as any, {
    get(_, prop: string) {
      if (prop === '_calls') return calls;
      if (prop === 'getTags') return () => Promise.resolve([]);
      if (prop === 'getPage') {
        return (slug: string) => Promise.resolve(pages.get(slug) ?? null);
      }
      if (prop === 'putPage') {
        return async (slug: string, page: { content_hash?: string; title?: string; type?: string; frontmatter?: Record<string, unknown> }) => {
          calls.push({ method: 'putPage', args: [slug, page] });
          pages.set(slug, {
            slug,
            content_hash: page.content_hash ?? '',
            title: page.title ?? '',
            type: page.type ?? '',
            frontmatter: page.frontmatter ?? {},
          });
        };
      }
      if (prop === 'transaction') return async (fn: (tx: BrainEngine) => Promise<any>) => fn(engine);
      return (...args: any[]) => {
        calls.push({ method: String(prop), args });
        // #6482: the strict mode reader needs one well-formed unmanaged row.
        if (prop === 'readManagedModeRows') return Promise.resolve([{ enabled: false }]);
        // The typed import-path reads answer like an empty brain, as executeRaw did before they were typed.
        if (prop === 'readTransactionSettings') return Promise.resolve((args[0] as readonly string[]).map(() => null));
        if (prop === 'executeRaw' && /FROM sources(?: s)? WHERE (?:s\.)?id=\$1/.test(String(args[0]))) {
          return Promise.resolve([{ incarnation: '00000000-0000-0000-0000-000000000001', local_path: null, enrolled: false }]);
        }
        // Like a real engine, executeRaw (and the typed config read) always resolves to a row array.
        return Promise.resolve(prop === 'executeRaw' || prop === 'getConfigValues' ? [] : null);
      };
    },
  });

  return engine as BrainEngine;
}

describe('import YAML frontmatter validation', () => {
  test('importFromContent rejects invalid YAML frontmatter instead of importing it as body', async () => {
    // #5988: an unquoted `Re: ...` value is read by quoting it (see the
    // recoverable test below); a value spilling onto an unquoted second line
    // can only be read by guessing, so it is still refused, by line, never
    // echoing the value.
    const content = `---
type: note
title: October booking
continued on a stray line
---

Body text.
`;

    const engine = mockEngine();
    const result = await importFromContent(engine, 'emails/reply-october-booking', content, { noEmbed: true });

    expect(result.status).toBe('error');
    expect(result.error).toContain('Invalid YAML frontmatter');
    expect(result.error).toContain('line 3');
    expect(result.error).not.toContain('stray line');
    expect((engine as any)._calls).toEqual([]);
  });

  test('importFile rejects invalid YAML before frontmatter inference can wrap it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-invalid-yaml-'));
    try {
      const filePath = join(dir, 'reply.md');
      writeFileSync(filePath, `---
type: note
title: October booking
continued on a stray line
---

Body text.
`);

      const engine = mockEngine();
      const result = await importFile(engine, filePath, 'emails/reply-october-booking.md', { noEmbed: true });

      expect(result.status).toBe('skipped');
      expect(result.error).toContain('Invalid YAML frontmatter');
      expect(result.error).toContain('line 3');
      expect(result.error).not.toContain('stray line');
      expect((engine as any)._calls).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an unquoted colon-space value imports with its exact text (#5988)', async () => {
    const content = `---
type: note
title: Re: October booking
---

Body text.
`;

    const engine = mockEngine();
    const result = await importFromContent(engine, 'emails/reply-october-booking', content, { noEmbed: true });

    expect(result.status).toBe('imported');
    const putCall = (engine as any)._calls.find((call: any) => call.method === 'putPage');
    expect(putCall.args[1].title).toBe('Re: October booking');
  });

  test('quoted frontmatter values with colon-space still import', async () => {
    const content = `---
type: note
title: "Re: October booking"
---

Body text.
`;

    const engine = mockEngine();
    const result = await importFromContent(engine, 'emails/reply-october-booking', content, { noEmbed: true });

    expect(result.status).toBe('imported');
    const putCall = (engine as any)._calls.find((call: any) => call.method === 'putPage');
    expect(putCall.args[1].title).toBe('Re: October booking');
    expect(putCall.args[1].compiled_truth).toBe('Body text.');
  });

  test('importFile preserves leading thematic-break epigraphs as body content', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-thematic-epigraph-'));
    try {
      const filePath = join(dir, 'epigraph.md');
      writeFileSync(filePath, `---
> Re: quoted epigraph, not YAML frontmatter
---

# Epigraph Note

Body text.
`);

      const engine = mockEngine();
      const result = await importFile(engine, filePath, 'notes/epigraph.md', { noEmbed: true });

      expect(result.status).toBe('imported');
      expect(result.error).toBeUndefined();
      const putCall = (engine as any)._calls.find((call: any) => call.method === 'putPage');
      expect(putCall.args[1].title).toBe('Epigraph Note');
      expect(putCall.args[1].compiled_truth).toContain('> Re: quoted epigraph, not YAML frontmatter');
      expect(putCall.args[1].compiled_truth).toContain('# Epigraph Note');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
