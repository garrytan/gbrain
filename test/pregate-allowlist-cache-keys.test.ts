/**
 * .gstack/pregate.json allowlists gstack's `env.kv` secrets finding on the PGLite snapshot cache-key lines of the
 * workflow files, on the generated operation-loader lines (an operation named like a secret, such as reveal_secret),
 * and on a few exact code and fixture lines that read like keys, each scoped to one file. gstack (lib/pregate/allowlist.ts) tests an entry's pattern anchored at the
 * finding's column in the added line, as `^(?:pattern)(?![\w-])`; for `env.kv` that column is the value after
 * `key: `. This file applies the same anchoring to every cache-key line in .github/workflows (each must be covered)
 * and to secret-shaped values (none may be).
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const policy = JSON.parse(readFileSync(join(ROOT, '.gstack/pregate.json'), 'utf8')) as { allowlist: Array<{ finding: string; paths?: string[]; pattern?: string; reason: string }> };
const ORIGINAL = 3; // the phone-metadata entry and two env.kv ones
const entries = policy.allowlist.slice(0, ORIGINAL).filter(e => e.finding === 'env.kv');
const LOADERS = 'src/core/operation-loaders.generated.ts';
const entryFor = (path: string) => entries.find(e => e.paths?.includes(path));
const anchored = (pattern: string | undefined, value: string) => new RegExp(`^(?:${pattern})(?![\\w-])`).test(value);
const covers = (value: string) => anchored(entryFor('.github/workflows/*.yml')?.pattern, value);
const coversLoader = (value: string) => anchored(entryFor(LOADERS)?.pattern, value);

const WORKFLOWS = join(ROOT, '.github/workflows');
const cacheKeyValues = readdirSync(WORKFLOWS).filter(f => f.endsWith('.yml')).flatMap(f =>
  readFileSync(join(WORKFLOWS, f), 'utf8').split('\n').flatMap(line => {
    const at = line.indexOf('key: pglite-snapshot');
    return at < 0 ? [] : [line.slice(at + 'key: '.length)];
  }));

describe('pregate allowlist: workflow cache keys', () => {
  test('two env.kv entries: this one, scoped to workflow files and a pattern, and the operation-loader one', () => {
    expect(entries).toHaveLength(2);
    expect(entries[0]!.paths).toEqual(['.github/workflows/*.yml']);
    expect(typeof entries[0]!.pattern).toBe('string');
    expect(entries[1]).toEqual({ finding: 'env.kv', paths: [LOADERS], pattern: '\\[load_[a-z0-9_]+, "(?:[a-z][A-Za-z]*Operations|[a-z]+(?:_[a-z]+)+)"\\],?$', reason: expect.any(String) });
  });

  test('every pglite-snapshot cache key in the workflows is covered', () => {
    expect(cacheKeyValues.length).toBeGreaterThan(0);
    for (const value of cacheKeyValues) expect({ value, covered: covers(value) }).toEqual({ value, covered: true });
  });

  test('a secret-shaped value on a key: line is still flagged', () => {
    const hex = ['9f8a7b6c5d4e', '3f2a1b0c9d8e', '7f6a5b4c3d2e1f0a'].join('');
    const pat = ['gh', 'p_', 'Zx9Qw8Lk2Mn4', 'Bv6Cx1Za3Sd5', 'Fg7Hj9Kl0Pq2Wr4'].join('');
    for (const value of [
      `pglite-snapshot-${hex}`,
      'pglite-snapshot-${{ runner.os }}-Zx9Qw8Lk2Mn4Bv6Cx1Za3Sd5Fg7Hj9Kl0Pq2Wr4',
      "pglite-snapshot-${{ runner.os }}-${{ hashFiles('src/*.ts') }}-Zx9Qw8Lk2Mn4Bv6Cx1Za3Sd5Fg7",
      "pglite-snapshot-${{ runner.os }}-${{ hashFiles('src/*.ts', '" + pat.slice(0, -2) + "\\'') }}",
      pat,
      "pglite-snapshot-${{ runner.os }}-${{ hashFiles('" + pat + "') }}",
      "pglite-snapshot-${{ runner.os }}-${{ hashFiles('src/*.ts', '" + pat + "') }}",
      "pglite-snapshot-${{ runner.os }}-${{ hashFiles('src/*.ts', './" + hex + "') }}",
      "pglite-snapshot-${{ runner.os }}-${{ hashFiles('src/*.ts', 'src/" + hex + ".ts') }}",
      "pglite-snapshot-${{ runner.os }}-${{ hashFiles('src/*.ts', 'src/Zx9Qw8Lk2Mn4Bv6Cx1Za3Sd5Fg7Hj9Kl0Pq2Wr4.ts') }}",
    ]) expect({ value, covered: covers(value) }).toEqual({ value, covered: false });
  });

  test('a long ** chain in a hashFiles argument is rejected without backtracking', () => {
    const value = "pglite-snapshot-${{ runner.os }}-${{ hashFiles('src" + '/**'.repeat(26) + "X') }}";
    const started = performance.now();
    expect(covers(value)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('pregate allowlist: generated operation loaders', () => {
  // test-reads-source-ok[generated-artifact]: the allowlist must cover every line the checked-in generated loader table holds.
  const generated = readFileSync(join(ROOT, LOADERS), 'utf8').split('\n').flatMap(line => {
    const at = line.indexOf('[load_');
    return at < 0 ? [] : [line.slice(at)];
  });

  test('every loader line in the generated table is covered, a secret-named operation included', () => {
    expect(generated.length).toBeGreaterThan(0);
    for (const value of generated) expect({ value, covered: coversLoader(value) }).toEqual({ value, covered: true });
    expect(coversLoader('[load_secrets, "secretsOperations"],')).toBe(true);
  });

  test('a credential-shaped value in that file is still flagged', () => {
    const key = ['sk', 'proj', 'Zx9Qw8Lk2Mn4Bv6Cx1Za3Sd5Fg7Hj9Kl0Pq2Wr4'].join('-');
    for (const value of [
      `"${key}"`,
      `[load_secrets, "${key}"],`,
      `[load_secrets, "secretsOperations", "${key}"],`,
      `[load_secrets, "secretsOperations"], "${key}"`,
      `[${key}, "secretsOperations"],`,
      `[load_secrets, "${['AKIA', 'EXAMPLENOTREAL00'].join('')}"],`,
      `[load_secrets, "${['f8a7b6c5d4', 'e3f2a1b0c9'].join('')}"],`,
    ]) expect({ value, covered: coversLoader(value) }).toEqual({ value, covered: false });
  });
});

describe('pregate allowlist: the persistence journal claim statement', () => {
  // `CLAIM_STAMP_SQL` in src/core/engine-sql/persistence-journal.ts has a line `execution_token=$2::uuid,claim_expires_at=...`:
  // the secrets check reads the column assignment as a secret-named key with a random-looking value. The one entry is
  // for that file and that line's text from the flagged column (the value after `execution_token=`) to the line end.
  const FILE = 'src/core/engine-sql/persistence-journal.ts';
  const TAIL = "$2::uuid,claim_expires_at=now()+($3::double precision*interval '1 millisecond'),";
  const secret = ['sk-live-', '0123456789abcdef', '0123456789abcdef'].join('');
  const pemBody = ['-----BEGIN ', 'RSA ', 'PRIVATE KEY-----', ' probe body that is not a key'].join('');
  const rows = policy.allowlist.filter(e => e.paths?.includes(FILE));
  const entry = rows[0]!;

  test('exactly one entry for the file, env.kv, one exact path, no glob, anchored at both ends, and the original journal entry position', () => {
    expect(policy.allowlist).toHaveLength(ORIGINAL + 1 + 6 + 4 + 1);
    expect(policy.allowlist[ORIGINAL]).toBe(entry);
    expect(rows).toHaveLength(1);
    expect(entry.finding).toBe('env.kv');
    expect(entry.paths).toEqual([FILE]);
    expect(entry.pattern!.startsWith('^') && entry.pattern!.endsWith('$')).toBe(true);
    expect(entry.reason.length).toBeGreaterThan(20);
  });

  test('covers the flagged value of the claim line and nothing a credential could ride on', () => {
    expect({ tail: TAIL, covered: anchored(entry.pattern, TAIL) }).toEqual({ tail: TAIL, covered: true });
    for (const probe of [
      `${TAIL} x`, `x${TAIL}`, `${TAIL}${secret}`, `"${secret}", ${TAIL}`, `"${secret}", // ${TAIL}`, `${TAIL} // "${secret}"`,
      `$2::uuid,claim_expires_at=now(),`, `"${secret}",`, pemBody, `'${secret}'`,
    ]) expect({ probe, covered: anchored(entry.pattern, probe) }).toEqual({ probe, covered: false });
    expect(new RegExp(entry.pattern!).test(`execution_token="${secret}",claim_expires_at=now(),`)).toBe(false);

    // Six exact code and fixture entries cover ten findings.
    const CASES = [
      {
        "path": "src/core/engine-sql/persistence-claims.ts",
        "finding": "env.kv",
        "value": "$2::uuid,claim_expires_at=now()+($3::double precision*interval '1 millisecond'),",
        "occurrences": 1
      },
      {
        "path": "test/engine-parity/wake-forget-direct.test.ts",
        "finding": "env.kv.js",
        "value": "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0';",
        "occurrences": 1
      },
      {
        "path": "test/fixtures/goldens/exports/types.json",
        "finding": "env.kv",
        "value": "(nowEpochSeconds: number) => Promise<number>\",",
        "occurrences": 4
      },
      {
        "path": "test/fixtures/goldens/sql-text/_classification.json",
        "finding": "env.kv",
        "value": "out-of-scope:part5 ../engine-sql/access-credentials (typed engine member family; facade extraction preserves the existing call boundary and this census entry)\",",
        "occurrences": 2
      },
      {
        "path": "test/fixtures/goldens/sql-text/_classification.json",
        "finding": "env.kv",
        "value": "out-of-scope:part5 ../engine-sql/access-tokens (typed engine member family; facade extraction preserves the existing call boundary and this census entry)\",",
        "occurrences": 1
      },
      {
        "path": "test/helpers/postgres-engine-sql-cases.ts",
        "finding": "env.kv",
        "value": "out-of-scope:part5 ../engine-sql/access-credentials (typed engine member family; facade extraction preserves the existing call boundary and this census entry)',",
        "occurrences": 1
      }
    ];

    for (const [index, item] of CASES.entries()) {
        const entry = policy.allowlist[ORIGINAL + 1 + index]!;
        expect(entry.finding).toBe(item.finding);
        expect(entry.paths).toEqual([item.path]);
        expect(entry.pattern!.startsWith('^') && entry.pattern!.endsWith('$')).toBe(true);
        expect(entry.reason.startsWith(`${item.occurrences} occurrence`)).toBe(true);
        expect(entry.reason.length).toBeGreaterThan(20);
        expect(anchored(entry.pattern, item.value)).toBe(true);
        for (const value of [
          `x${item.value}`, `${item.value} x`, `${item.value}${secret}`,
          `"${secret}", ${item.value}`, `"${secret}",`, secret,
          item.value.slice(0, -1),
        ]) expect({ value, covered: anchored(entry.pattern, value) }).toEqual({ value, covered: false });
    }
  });

  const CONTINUATION = [
    {
      "path": "src/core/engine-sql/jobs.ts",
      "finding": "env.kv",
      "value": "claim_generation + 1,"
    },
    {
      "path": "src/core/persistence/sync-holds.ts",
      "finding": "env.kv",
      "value": "fence_repair' | 'content_repair', value: object): Promise<boolean> {"
    },
    {
      "path": "test/engine-parity/attest-rights.test.ts",
      "finding": "env.kv",
      "value": "shown(await engine.readAccessTokenAttest(live), 'revoked_at'),"
    },
    {
      "path": "test/engine-parity/link-reads.test.ts",
      "finding": "env.kv",
      "value": "note:false');"
    }
  ];
  test.each(CONTINUATION.map((item, index) => ({ ...item, index })))(
    'covers exact continuation suffix $index in $path and rejects credential extensions',
    ({ index, ...item }) => {
      const entry = policy.allowlist[ORIGINAL + 1 + 6 + index]!;
      expect(entry).toBeDefined();
      if (!entry) return;
      expect(entry.finding).toBe(item.finding);
      expect(entry.paths).toEqual([item.path]);
      expect(entry.pattern).toBe(`^${item.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
      expect(entry.reason.length).toBeGreaterThan(20);
      expect(anchored(entry.pattern, item.value)).toBe(true);
      for (const value of [
        `x${item.value}`, `${item.value} x`, `${item.value}${secret}`,
        `"${secret}", ${item.value}`, `"${secret}", // ${item.value}`, secret,
        item.value.slice(0, -1),
      ]) expect({ value, covered: anchored(entry.pattern, value) }).toEqual({ value, covered: false });
    },
  );

});

describe('pregate allowlist: the shared-skill membership census line (Part 8)', () => {
  // The SQL census in test/fixtures/goldens/sql-text/_classification.json names, for `expireAllOauthCredentials`, the
  // engine-sql family that holds its SQL. The secrets check reads the secret-named key and its prose value as a
  // credential. Like the part5 access-credentials and access-tokens entries, this one pins that exact value text.
  const FILE = 'test/fixtures/goldens/sql-text/_classification.json';
  const VALUE = 'out-of-scope:part8-87 ../engine-sql/shared-skill-members (typed engine member family of the 8.7 shared-skill membership cut)",';
  const secret = ['sk-live-', '0123456789abcdef', '0123456789abcdef'].join('');
  const entry = policy.allowlist[ORIGINAL + 1 + 6 + 4]!;

  test('one env.kv entry for that exact file, after the continuation entries, anchored at both ends, with no character class or repetition', () => {
    expect(entry).toBeDefined();
    expect(entry.finding).toBe('env.kv');
    expect(entry.paths).toEqual([FILE]);
    expect(entry.pattern!.startsWith('^out-of-scope:part8-87 ') && entry.pattern!.endsWith('$')).toBe(true);
    expect(entry.pattern!.length).toBeLessThan(256);
    expect(entry.pattern!).not.toMatch(/(?<!\\)[[*+?{|]/);
    expect(entry.reason.startsWith('1 occurrence')).toBe(true);
  });

  test('covers the census value and nothing a credential could ride on', () => {
    expect(anchored(entry.pattern, VALUE)).toBe(true);
    for (const value of [
      `x${VALUE}`, `${VALUE} x`, `${VALUE}${secret}`, `"${secret}", ${VALUE}`, `"${secret}",`, secret,
      VALUE.slice(0, -1),
      VALUE.replace('part8-87', 'part8-88'),
      VALUE.replace('shared-skill-members (', `${secret} (`),
      VALUE.replace('8.7', '8x7'),
      VALUE.replace('cut)', `cut ${secret})`),
    ]) expect({ value, covered: anchored(entry.pattern, value) }).toEqual({ value, covered: false });
  });
});
