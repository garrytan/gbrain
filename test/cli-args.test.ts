import { spawnSync } from 'child_process';
import { mkdtempSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, test } from 'bun:test';
import { applyThinClientSourceScope, findUnknownOpFlag, parseOpArgs } from '../src/cli/main.ts';
import { operations, operationsByName } from '../src/core/operations.ts';

describe('parseOpArgs', () => {
  test('--no-<boolean> maps to false without consuming the next flag', () => {
    const params = parseOpArgs(operationsByName.query, [
      'freshEmbedSourceScope code source',
      '--limit',
      '8',
      '--no-expand',
      '--source-id',
      'gstack-code-repo-0e4763c9',
    ]);

    expect(params).toEqual({
      query: 'freshEmbedSourceScope code source',
      limit: 8,
      expand: false,
      source_id: 'gstack-code-repo-0e4763c9',
    });
  });
});

// #4602 — `--flag false` on a boolean param used to set the flag TRUE (silent
// intent inversion, exit 0, nothing on stderr) and leave the literal 'false'
// to bind to the next unfilled positional slot (data corruption on
// multi-positional ops: `link a --json false` bound to:"false"). A literal
// true/false following a boolean flag is now consumed as that flag's value,
// exactly like the `--flag=false` inline form that already worked.
describe('#4602 — boolean flags consume a literal true/false value token', () => {
  test('the headline case: query --expand false means expand OFF', () => {
    const params = parseOpArgs(operationsByName.query, ['probe text here', '--expand', 'false']);
    expect(params).toEqual({ query: 'probe text here', expand: false });
  });

  test('--expand true is honored too, and following flags still parse', () => {
    const params = parseOpArgs(operationsByName.query, [
      'probe text here', '--expand', 'false', '--limit', '5',
    ]);
    expect(params).toEqual({ query: 'probe text here', expand: false, limit: 5 });
  });

  test('table-driven: every boolean param on every op consumes a literal false (and true)', () => {
    for (const op of operations) {
      for (const [key, def] of Object.entries(op.params)) {
        if (def.type !== 'boolean') continue;
        const flag = `--${key.replace(/_/g, '-')}`;
        for (const literal of ['false', 'true'] as const) {
          const params = parseOpArgs(op, [flag, literal]);
          expect(params[key]).toBe(literal === 'true');
          // The literal must never leak into a positional slot.
          for (const [k, v] of Object.entries(params)) {
            if (k === key) continue;
            expect(v).not.toBe(literal);
          }
          // The validator considers the consumed form clean.
          expect(findUnknownOpFlag(op, [flag, literal])).toBeNull();
        }
      }
    }
  });

  test('table-driven: --json/--dry-run + literal false never binds to a positional on any op', () => {
    for (const op of operations) {
      for (const flag of ['--json', '--dry-run'] as const) {
        const key = flag === '--json' ? 'json' : 'dry_run';
        const params = parseOpArgs(op, [flag, 'false']);
        expect(params[key]).toBe(false);
        for (const [k, v] of Object.entries(params)) {
          if (k === key) continue;
          expect(v).not.toBe('false');
        }
        expect(findUnknownOpFlag(op, [flag, 'false'])).toBeNull();
      }
    }
  });

  test('validator arm: --dry-run true is a consumed value token, not an unknown flag or a positional', () => {
    // The parser and the validator share ONE isBooleanLiteral definition; the
    // `true` literal is the arm the table-driven --dry-run case above does not
    // exercise. Pinned on a multi-positional op so a leak would be visible.
    expect(findUnknownOpFlag(operationsByName.add_link, ['page-a', '--dry-run', 'true', 'page-b'])).toBeNull();
    const params = parseOpArgs(operationsByName.add_link, ['page-a', '--dry-run', 'true', 'page-b']);
    expect(params).toEqual({ from: 'page-a', dry_run: true, to: 'page-b' });
    // Inline spelling stays consumed too, and never eats the next token.
    expect(findUnknownOpFlag(operationsByName.add_link, ['page-a', '--dry-run=true', 'page-b'])).toBeNull();
  });

  test('multi-positional op: link a --json false no longer binds to:"false"', () => {
    const params = parseOpArgs(operationsByName.add_link, ['page-a', '--json', 'false']);
    expect(params).toEqual({ from: 'page-a', json: false });
  });

  test('multi-positional write op: entity-identity-link --canonical false no longer binds slug:"false"', () => {
    const params = parseOpArgs(operationsByName.entity_identity_link, ['ent-1', '--canonical', 'false']);
    expect(params).toEqual({ entity_id: 'ent-1', canonical: false });
  });

  test('a non-true/false token after a boolean flag still binds positionally (unchanged)', () => {
    const params = parseOpArgs(operationsByName.add_link, ['page-a', '--json', 'page-b']);
    expect(params).toEqual({ from: 'page-a', json: true, to: 'page-b' });
  });

  test('bare boolean flag at end of argv still means true (unchanged)', () => {
    const params = parseOpArgs(operationsByName.query, ['probe text here', '--expand']);
    expect(params).toEqual({ query: 'probe text here', expand: true });
    const trailing = parseOpArgs(operationsByName.add_link, ['page-a', 'page-b', '--dry-run']);
    expect(trailing).toEqual({ from: 'page-a', to: 'page-b', dry_run: true });
  });

  test('--json=false inline form keeps its existing semantics (unchanged)', () => {
    const params = parseOpArgs(operationsByName.add_link, ['page-a', 'page-b', '--json=false']);
    expect(params).toEqual({ from: 'page-a', to: 'page-b', json: false });
  });

  test('delete <slug> --purge derives from the contract (boolean param → flag, no cli.ts special case)', () => {
    expect(findUnknownOpFlag(operationsByName.delete_page, ['people/alice-example', '--purge'])).toBeNull();
    expect(parseOpArgs(operationsByName.delete_page, ['people/alice-example', '--purge']))
      .toEqual({ slug: 'people/alice-example', purge: true });
    expect(parseOpArgs(operationsByName.delete_page, ['people/alice-example', '--purge=false']))
      .toEqual({ slug: 'people/alice-example', purge: false });
  });
});

describe('missing and empty op flag values fail closed across parseOpArgs', () => {
  test('inline --source=<id> parses on ops without a source param; empty --source/--source-id refuse', () => {
    expect(parseOpArgs(operationsByName.put_page, ['notes/a', '--content', '# hi', '--source=second-example']))
      .toEqual({ slug: 'notes/a', content: '# hi', source: 'second-example' });
    expect(parseOpArgs(operationsByName.search, ['needle', '--source=wiki']))
      .toEqual({ query: 'needle', source: 'wiki' });
    for (const args of [
      ['notes/a', '--content', '# hi', '--source='],
      ['notes/a', '--content', '# hi', '--source', ''],
      ['notes/a', '--content', '# hi', '--source-id='],
      ['notes/a', '--content', '# hi', '--source-id', ''],
    ]) {
      expect(() => parseOpArgs(operationsByName.put_page, args)).toThrow(/requires a value/);
    }
    expect(() => applyThinClientSourceScope(operationsByName.put_page, { slug: 'notes/a', source: '' }, '/')).toThrow(/--source requires a value/);
    expect(() => applyThinClientSourceScope(operationsByName.put_page, { slug: 'notes/a', source_id: '' }, '/')).toThrow(/--source-id requires a value/);
  });

  test('trailing non-boolean non-stdin value flags refuse across ops while stdin and boolean flags keep working', () => {
    for (const [op, args] of [
      [operationsByName.put_page, ['notes/a', '--content', '# x', '--content-origin']],
      [operationsByName.put_page, ['notes/a', '--content', '# x', '--request-id']],
      [operationsByName.delete_page, ['notes/a', '--source-id']],
      [operationsByName.delete_page, ['notes/a', '--source']],
      [operationsByName.edit_page, ['notes/a', '--source-id']],
      [operationsByName.search, ['q', '--min-trust']],
      [operationsByName.search, ['q', '--source-ids']],
      [operationsByName.add_tag, ['notes/a', 'tag', '--expected-revision']],
    ] as const) {
      expect(() => parseOpArgs(op, [...args])).toThrow(/requires a value/);
    }
    expect(parseOpArgs(operationsByName.put_page, ['notes/a', '--source', 'default', '--content']))
      .toEqual({ slug: 'notes/a', source: 'default' });
    expect(parseOpArgs(operationsByName.storage_register, ['--card'])).toEqual({});
    expect(parseOpArgs(operationsByName.volunteer_context, ['--window'])).toEqual({});
    expect(parseOpArgs(operationsByName.search, ['q', '--explain'])).toEqual({ explain: true, query: 'q' });
  });
});


// An op command given more words than its declared positional slots used to
// drop the extra words and exit 0: `gbrain remember My wife is called Alice`
// stored the fact "My", `whois Alice Example` looked up "Alice", `search body
// zebra` searched "body" and `tag notes/a t1 t2` added only t1. Over MCP the
// whole string arrives, so CLI and MCP disagreed. An extra word is now refused
// before the op runs, as `gbrain forget` already does for extra ids (#9738).
describe('an extra positional word is refused, not dropped', () => {
  const byCli = (name: string) => {
    const op = operations.find(o => (o.cliHints?.name ?? o.name) === name);
    if (!op) throw new Error(`no op for ${name}`);
    return op;
  };
  const refusal = (fn: () => unknown) => {
    try {
      fn();
    } catch (err) {
      return err as { code?: string; message?: string; suggestion?: string };
    }
    throw new Error('expected parseOpArgs to throw');
  };

  test('remember with an unquoted sentence names the first extra word and the fix', () => {
    const err = refusal(() => parseOpArgs(byCli('remember'), ['My', 'wife', 'is', 'called', 'Alice', '--content-origin', 'user_said']));
    expect(err.code).toBe('invalid_params');
    expect(err.message).toBe("unexpected extra argument 'wife': gbrain remember takes 1 positional argument (<fact>); nothing ran.");
    expect(err.suggestion).toBe('Quote an argument that contains spaces, e.g. gbrain remember "<fact>" (see `gbrain remember --help`).');
  });

  test.each([
    ['whois', ['Alice', 'Example']],
    ['search', ['body', 'zebra']],
    ['query', ['what', 'is', 'acme-example']],
    ['tag', ['notes/a', 't1', 't2']],
    ['put', ['notes/a', 'notes/b']],
  ])('%s with one word too many is refused', (name, argv) => {
    expect(() => parseOpArgs(byCli(name), argv)).toThrow(expect.objectContaining({ code: 'invalid_params' }));
  });

  test('the message lists every declared slot', () => {
    expect(refusal(() => parseOpArgs(byCli('tag'), ['notes/a', 't1', 't2'])).message)
      .toBe("unexpected extra argument 't2': gbrain tag takes 2 positional arguments (<slug> <tag>); nothing ran.");
  });

  test('a command with no positional slot says so', () => {
    const op = operations.find(o => !o.cliHints?.positional?.length && Object.keys(o.params).length > 0)!;
    const name = op.cliHints?.name ?? op.name;
    expect(refusal(() => parseOpArgs(op, ['stray'])).message)
      .toBe(`unexpected extra argument 'stray': gbrain ${name} takes no positional arguments; nothing ran.`);
  });

  test('a word after a bare -- is still positional, so an extra one is refused', () => {
    expect(() => parseOpArgs(byCli('remember'), ['first', '--', 'second'])).toThrow(expect.objectContaining({ code: 'invalid_params' }));
  });

  test('the extra word is quoted as inert one-line text, cut when long', () => {
    const err = refusal(() => parseOpArgs(byCli('whois'), ['Alice', `line1\nline2 ${'x'.repeat(80)}`]));
    expect(err.message).not.toContain('\n');
    expect(err.message).toStartWith("unexpected extra argument 'line1 line2 xxx");
    expect(err.message).toContain("…': gbrain whois takes 1 positional argument");
  });

  test('the nominal forms are unchanged', () => {
    expect(parseOpArgs(byCli('remember'), ['My wife is called Alice', '--content-origin', 'user_said']))
      .toEqual({ fact: 'My wife is called Alice', content_origin: 'user_said' });
    expect(parseOpArgs(byCli('tag'), ['notes/a', 't1'])).toEqual({ slug: 'notes/a', tag: 't1' });
    expect(parseOpArgs(byCli('search'), ['--limit', '3', 'body zebra'])).toEqual({ query: 'body zebra', limit: 3 });
    expect(parseOpArgs(byCli('put'), ['notes/a', '--content'])).toEqual({ slug: 'notes/a' });
    expect(parseOpArgs(byCli('remember'), ['--', '--looks-like-a-flag'])).toEqual({ fact: '--looks-like-a-flag' });
  });
});

describe('extra positional words, subprocess: the real command stops before writing', () => {
  test('gbrain remember with an unquoted sentence exits 2 and creates nothing', () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-extra-positional-'));
    try {
      const r = spawnSync('bun', ['src/cli.ts', 'remember', 'My', 'wife', 'is', 'called', 'Alice', '--content-origin', 'user_said'], {
        encoding: 'utf-8',
        timeout: 60_000,
        env: { ...process.env, GBRAIN_HOME: home, GBRAIN_SKIP_STARTUP_HOOKS: '1', DATABASE_URL: '', GBRAIN_DATABASE_URL: '' },
      });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("unexpected extra argument 'wife': gbrain remember takes 1 positional argument (<fact>); nothing ran.");
      expect(r.stdout).not.toContain('inserted');
      expect(readdirSync(home)).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});
