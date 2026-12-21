/**
 * Tests for src/core/sources-load.ts (v0.40 D7).
 *
 * Validates the shared loader: ordering, filtering, config parsing, and
 * defensive fallback when legacy brains lack the `archived` column.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { gbrainPath } from '../src/core/config.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import {
  loadAllSources,
  fetchSource,
  parseSourceConfig,
  normalizeSourceConfig,
  isSourceFederated,
  sourceLocalPathSkipWarning,
} from '../src/core/sources-load.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 30000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
});

async function insertSource(id: string, opts: { federated?: boolean; archived?: boolean; config?: Record<string, unknown> } = {}): Promise<void> {
  const config = { ...opts.config, federated: opts.federated ?? false };
  await engine.executeRaw(
    `INSERT INTO sources (id, name, config, archived)
     VALUES ($1, $1, $2::jsonb, $3)
     ON CONFLICT (id) DO UPDATE SET config = EXCLUDED.config, archived = EXCLUDED.archived`,
    [id, JSON.stringify(config), opts.archived ?? false],
  );
}

describe('loadAllSources', () => {
  test('returns default source first, then alphabetical', async () => {
    await insertSource('zebra');
    await insertSource('alpha');
    const rows = await loadAllSources(engine);
    expect(rows.map((r) => r.id)).toEqual(['default', 'alpha', 'zebra']);
  });

  test('excludes archived rows by default', async () => {
    await insertSource('keep');
    await insertSource('archived-one', { archived: true });
    const rows = await loadAllSources(engine);
    expect(rows.map((r) => r.id).sort()).toEqual(['default', 'keep']);
  });

  test('includeArchived: true returns archived rows', async () => {
    await insertSource('keep');
    await insertSource('archived-one', { archived: true });
    const rows = await loadAllSources(engine, { includeArchived: true });
    expect(rows.map((r) => r.id).sort()).toEqual(['archived-one', 'default', 'keep']);
  });

  test('federatedOnly: filters to config.federated=true', async () => {
    await insertSource('iso', { federated: false });
    await insertSource('fed-a', { federated: true });
    await insertSource('fed-b', { federated: true });
    const rows = await loadAllSources(engine, { federatedOnly: true });
    // default source seeded by resetPgliteState has federated: true
    expect(rows.map((r) => r.id).sort()).toEqual(['default', 'fed-a', 'fed-b']);
  });

  test('rows have the full SourceRow projection (no surprise drift)', async () => {
    await insertSource('shapecheck', { federated: true, config: { tracked_branch: 'main' } });
    const rows = await loadAllSources(engine);
    const target = rows.find((r) => r.id === 'shapecheck');
    expect(target).toBeDefined();
    expect(target).toMatchObject({
      id: 'shapecheck',
      name: 'shapecheck',
      local_path: null,
      last_commit: null,
      last_sync_at: null,
    });
    expect(target!.config).toBeDefined();
    expect(target!.created_at).toBeDefined();
  });
});

describe('fetchSource', () => {
  test('returns row for known id', async () => {
    await insertSource('mybrain', { federated: true });
    const row = await fetchSource(engine, 'mybrain');
    expect(row?.id).toBe('mybrain');
    expect(isSourceFederated(row!.config)).toBe(true);
  });

  test('returns null for unknown id', async () => {
    const row = await fetchSource(engine, 'does-not-exist');
    expect(row).toBeNull();
  });
});

describe('parseSourceConfig', () => {
  test('passes through plain object', () => {
    expect(parseSourceConfig({ federated: true })).toEqual({ federated: true });
  });

  test('parses JSON string', () => {
    expect(parseSourceConfig('{"federated":true}')).toEqual({ federated: true });
  });

  test('returns empty object on null / undefined / non-object', () => {
    expect(parseSourceConfig(null)).toEqual({});
    expect(parseSourceConfig(undefined)).toEqual({});
    expect(parseSourceConfig(42)).toEqual({});
  });

  test('returns empty object on malformed JSON string', () => {
    expect(parseSourceConfig('{')).toEqual({});
  });

  test('#2829: unwraps an accidental multi-layer nested string (self-heal read path)', () => {
    const wrapped = JSON.stringify(JSON.stringify({ federated: true }));
    expect(parseSourceConfig(wrapped)).toEqual({ federated: true });
  });

  test('recovers ordered object fragments from a historical JSONB array', () => {
    expect(parseSourceConfig([
      '{"remote_url":"https://example.invalid/repo"}',
      { federated: true },
      { tracked_branch: 'main' },
    ])).toEqual({
      remote_url: 'https://example.invalid/repo',
      federated: true,
      tracked_branch: 'main',
    });
  });
});

describe('normalizeSourceConfig (#2829)', () => {
  test('passes a plain object through unchanged', () => {
    expect(normalizeSourceConfig({ federated: true, webhook_secret: 'x' })).toEqual({
      federated: true,
      webhook_secret: 'x',
    });
  });

  test('unwraps a single JSON-string layer', () => {
    expect(normalizeSourceConfig('{"federated":true}')).toEqual({ federated: true });
  });

  test('unwraps a 5-layer nested JSON string back to the object', () => {
    let v: unknown = { federated: true, tracked_branch: 'main' };
    for (let i = 0; i < 5; i++) v = JSON.stringify(v); // 5 stringify passes = 5 layers
    expect(normalizeSourceConfig(v)).toEqual({ federated: true, tracked_branch: 'main' });
  });

  test('non-object garbage resolves to {}', () => {
    expect(normalizeSourceConfig('not json')).toEqual({});
    expect(normalizeSourceConfig('42')).toEqual({}); // parses to a number
    expect(normalizeSourceConfig('"just a string"')).toEqual({});
    expect(normalizeSourceConfig(null)).toEqual({});
    expect(normalizeSourceConfig(undefined)).toEqual({});
    expect(normalizeSourceConfig(['a', 'b'])).toEqual({}); // array is not a plain object
    expect(normalizeSourceConfig(JSON.stringify(['a']))).toEqual({});
  });

  test('normalizes a historical config-fragment array without dropping valid keys', () => {
    expect(normalizeSourceConfig([
      JSON.stringify(JSON.stringify({ remote_url: 'https://example.invalid/repo' })),
      { federated: false },
    ])).toEqual({
      remote_url: 'https://example.invalid/repo',
      federated: false,
    });
  });

  test('respects the unwrap bound instead of spinning forever', () => {
    let v: unknown = { federated: true };
    for (let i = 0; i < 12; i++) v = JSON.stringify(v); // 12 layers, past the bound of 10
    expect(normalizeSourceConfig(v)).toEqual({}); // gives up to {} once the bound is hit
  });
});

describe('isSourceFederated', () => {
  test('strict-true requirement', () => {
    expect(isSourceFederated({ federated: true })).toBe(true);
    expect(isSourceFederated({ federated: false })).toBe(false);
    expect(isSourceFederated({ federated: 'true' })).toBe(false); // strict boolean
    expect(isSourceFederated({ federated: 1 })).toBe(false);
    expect(isSourceFederated({})).toBe(false);
    expect(isSourceFederated(null)).toBe(false);
    expect(isSourceFederated(['{"remote_url":"x"}', { federated: true }])).toBe(true);
  });
});

describe('sourceLocalPathSkipWarning', () => {
  test('keeps existing absolute checkouts dispatchable', () => {
    expect(sourceLocalPathSkipWarning('present', '/repos/brain', (p) => p === '/repos/brain')).toBeNull();
  });

  test('skips relative local_path rows before consulting the filesystem', () => {
    const asked: string[] = [];
    const warn = sourceLocalPathSkipWarning('legacy', 'notes/brain', (p) => {
      asked.push(p);
      return true;
    });
    expect(asked).toEqual([]);
    expect(warn).toContain("source 'legacy'");
    expect(warn).toContain('relative local_path');
    // /ship coverage audit (GBRA-207, #7630).
    // Value: protects=the skip names the fix that works (sources set-path <id> <absolute-directory>), never "run gbrain sync once to self-heal";
    //   fails_when=the advice reverts to the pre-#7630 sync self-heal, which now refuses sync_anchor_relative; why_new=no test read the advice
    //   (only "relative local_path" and "cannot be resolved from a daemon"); seam=none; no_claim=none beyond protects
    expect(warn).toContain("gbrain sources set-path legacy <absolute-directory>");
    expect(warn).not.toContain('self-heal');
  });

  test('skips absolute paths missing from this machine', () => {
    const warn = sourceLocalPathSkipWarning('foreign', '/missing/brain', () => false);
    expect(warn).toContain("source 'foreign'");
    expect(warn).toContain('/missing/brain');
    expect(warn).toContain('does not exist on this machine');
  });

  test('allows missing managed remote clones inside $GBRAIN_HOME/.gbrain/clones/ to reach sync recovery', () => {
    expect(
      sourceLocalPathSkipWarning(
        'managed',
        gbrainPath('clones', 'managed'),
        () => false,
        { remote_url: 'https://github.com/example/repo', managed_clone: true },
      ),
    ).toBeNull();
  });

  test('skips missing external paths even when stale managed_clone:true is set (#13013)', () => {
    const warn = sourceLocalPathSkipWarning(
      'stale-external',
      '/missing/user-dir',
      () => false,
      { remote_url: 'https://github.com/example/repo', managed_clone: true },
    );
    expect(warn).toContain("source 'stale-external'");
    expect(warn).toContain('does not exist on this machine');
  });

  test('still skips missing unowned remote-url paths', () => {
    const warn = sourceLocalPathSkipWarning(
      'foreign',
      '/Users/other/repo',
      () => false,
      { remote_url: 'https://github.com/example/repo' },
    );
    expect(warn).toContain("source 'foreign'");
    expect(warn).toContain('does not exist on this machine');
  });
});
