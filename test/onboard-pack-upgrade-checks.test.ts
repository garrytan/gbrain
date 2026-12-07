// v0.42 Type Unification (T31) — 3 new onboard checks.
//
// Coverage: pack_upgrade_available fires on gbrain-base brain;
// type_proliferation pack-aware ratio (D16); dangling_aliases source-scoped
// JOIN (F12); manual_only RemediationStep flag round-trips through render.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';
import {
  checkPackUpgradeAvailable,
  checkTypeProliferation,
  checkDanglingAliases,
} from '../src/core/onboard/checks.ts';
import { toOnboardRecommendation } from '../src/core/onboard/render.ts';
import { _resetPackCacheForTests } from '../src/core/schema-pack/registry.ts';
import { _resetPackLocatorForTests } from '../src/core/schema-pack/load-active.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  _resetPackCacheForTests();
  // Defensive reset: sibling test files in the same shard process
  // (test/schema-pack-sync.test.ts) call __setPackLocatorForTests to
  // stub the disk-loader. The mutation persists module-level across
  // files; without this reset, the stubbed locator returns null for
  // gbrain-base / gbrain-base-v2 and findPackSuccessors silently returns
  // []. Repros only when sync.test.ts runs first in the same shard, so
  // local single-file runs pass but CI shard 6 fails.
  _resetPackLocatorForTests();
});

async function seedPages(types: string[]) {
  for (let i = 0; i < types.length; i++) {
    await engine.putPage(`p${i}`, {
      title: `p${i}`,
      type: types[i] as never,
      compiled_truth: 'body that is long enough to pass any minimum-length guards in the codebase',
      timeline: '', frontmatter: {}, source_path: `p${i}.md`,
    });
  }
}

describe('checkPackUpgradeAvailable', () => {
  it('fires on gbrain-base brain with gbrain-base-v2 available', async () => {
    // Default active pack is gbrain-base; gbrain-base-v2 declares
    // migration_from: {pack: gbrain-base, version: "1.x"}.
    // Sandbox GBRAIN_HOME: the check reads file-plane config, so a dev
    // machine whose real ~/.gbrain/config.json sets schema_pack would
    // flip this assertion.
    await withEnv({ GBRAIN_HOME: emptyHome(), GBRAIN_SCHEMA_PACK: undefined }, async () => {
      const result = await checkPackUpgradeAvailable(engine);
      expect(result.check.name).toBe('pack_upgrade_available');
      expect(result.check.status).toBe('warn');
      expect(result.check.message).toContain('gbrain-base-v2');
      expect(result.remediations.length).toBe(1);
      expect(result.remediations[0].job).toBe('unify-types');
      expect(result.remediations[0].protected).toBe(true);
      expect(result.remediations[0].params.target_pack).toBe('gbrain-base-v2');
    });
  });

  it('#6196: a managed brain gets an honest info row and no apply remediation it cannot run', async () => {
    await withEnv({ GBRAIN_HOME: emptyHome(), GBRAIN_SCHEMA_PACK: undefined }, async () => {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      try {
        const result = await checkPackUpgradeAvailable(engine);
        expect(result.check.status).toBe('ok');
        expect(result.check.severity).toBe('info');
        expect(result.check.message).toContain('gbrain-base-v2');
        expect(result.check.message).toContain('managed brain');
        expect(result.remediations).toEqual([]);
        expect(result.check.fix?.argv).toEqual(['gbrain', 'onboard', '--check', '--explain']);
      } finally {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      }
    });
  });

  it('honors file-plane schema_pack when DB config is unset', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-pack-upgrade-'));
    const configDir = join(home, '.gbrain');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({ schema_pack: 'gbrain-base-v2' }, null, 2),
    );

    await withEnv({ GBRAIN_HOME: home, GBRAIN_SCHEMA_PACK: undefined }, async () => {
      _resetPackCacheForTests();
      const result = await checkPackUpgradeAvailable(engine);
      expect(result.check.name).toBe('pack_upgrade_available');
      expect(result.check.status).toBe('ok');
      expect(result.check.message).toContain('gbrain-base-v2');
      expect(result.remediations).toEqual([]);
    });
  });

  it('manual_only routing via render.ts allowlist (D17)', async () => {
    await withEnv({ GBRAIN_HOME: emptyHome(), GBRAIN_SCHEMA_PACK: undefined }, async () => {
      const result = await checkPackUpgradeAvailable(engine);
      const step = result.remediations[0];
      const rec = toOnboardRecommendation(step);
      expect(rec.apply_policy).toBe('manual_only');
    });
  });
});

describe('checkTypeProliferation (D16 pack-aware ratio)', () => {
  it('returns ok when distinct types under declared+5 threshold', async () => {
    await seedPages(['note', 'meeting', 'slack']);
    await withEnv({ GBRAIN_HOME: emptyHome(), GBRAIN_SCHEMA_PACK: undefined }, async () => {
      const result = await checkTypeProliferation(engine);
      expect(result.check.status).toBe('ok');
    });
  });

  it('warns when distinct types exceed declared+5', async () => {
    // Threshold-relative (v0.42.56.0): compute `declared` from the active pack
    // the same way checkTypeProliferation does, then seed declared+6 so the
    // test keeps passing when the base pack grows (e.g. #2390 added
    // event + diary and silently moved the fixed threshold).
    await withEnv({ GBRAIN_HOME: emptyHome(), GBRAIN_SCHEMA_PACK: undefined }, async () => {
      const { loadActivePack } = await import('../src/core/schema-pack/load-active.ts');
      const dbConfig = (await engine.getConfig('schema_pack')) ?? undefined;
      const active = await loadActivePack({ cfg: null, remote: false, dbConfig }).catch(() => null);
      const declared = active ? active.manifest.page_types.length : 15;
      const seedCount = declared + 6; // one past the warn threshold (declared+5)
      const types: string[] = [];
      for (let i = 0; i < seedCount; i++) types.push(`custom-type-${i}`);
      await seedPages(types);
      const result = await checkTypeProliferation(engine);
      expect(result.check.status).toBe('warn');
      expect(result.check.message).toMatch(new RegExp(`${seedCount} distinct`));
    });
  });
});

describe('checkTypeProliferation per-source packs (#6289)', () => {
  async function seedSource(sourceId: string, types: string[]) {
    await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING', [sourceId]);
    for (const [i, type] of types.entries()) {
      await engine.putPage(`${sourceId}-p${i}`, { title: `${sourceId}-p${i}`, type: type as never, compiled_truth: 'body', timeline: '', frontmatter: {} }, { sourceId });
    }
  }
  const env = { GBRAIN_HOME: emptyHome(), GBRAIN_SCHEMA_PACK: undefined };

  it('grades each source against its own pack', async () => {
    await engine.setConfig('schema_pack', 'gbrain-base-v2');
    await engine.setConfig('schema_pack.source.side-example', 'gbrain-everything');
    await withEnv(env, async () => {
      const { loadActivePack } = await import('../src/core/schema-pack/load-active.ts');
      const everything = await loadActivePack({ cfg: null, remote: false, dbConfig: 'gbrain-everything' });
      await seedPages(['note']);
      await seedSource('side-example', everything.manifest.page_types.map(t => t.name));
      const result = await checkTypeProliferation(engine);
      expect(result.check.status).toBe('ok');
    });
  });

  it('a source over its pack threshold warns naming the source, pack and undeclared labels', async () => {
    await engine.setConfig('schema_pack', 'gbrain-base-v2');
    await withEnv(env, async () => {
      const { loadActivePack } = await import('../src/core/schema-pack/load-active.ts');
      const declared = (await loadActivePack({ cfg: null, remote: false, dbConfig: 'gbrain-base-v2' })).manifest.page_types.length;
      await seedSource('side-example', Array.from({ length: declared + 6 }, (_, i) => `custom-type-${String(i).padStart(2, '0')}`));
      const result = await checkTypeProliferation(engine);
      expect(result.check.status).toBe('warn');
      expect(result.check.message).toContain('source side-example');
      expect(result.check.message).toContain('pack gbrain-base-v2');
      expect(result.check.message).toContain('undeclared: custom-type-00');
    });
  });

  it('a source whose pack does not resolve warns "not verified", never ok', async () => {
    await engine.setConfig('schema_pack.source.side-example', 'no-such-pack-example');
    await withEnv(env, async () => {
      await seedSource('side-example', ['note']);
      const result = await checkTypeProliferation(engine);
      expect(result.check.status).toBe('warn');
      expect(result.check.message).toContain('Not verified');
      expect(result.check.message).toContain('side-example');
    });
  });
});

describe('checkDanglingAliases (F12 source-scoped JOIN)', () => {
  it('returns ok when no aliases exist', async () => {
    const result = await checkDanglingAliases(engine);
    expect(result.check.status).toBe('ok');
  });

  it('returns ok when alias points at active canonical', async () => {
    await seedPages(['note']);  // creates p0
    await engine.executeRaw(
      `INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'old-name', 'p0')`,
    );
    const result = await checkDanglingAliases(engine);
    expect(result.check.status).toBe('ok');
  });

  it('warns when alias points at missing canonical', async () => {
    await engine.executeRaw(
      `INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'old-name', 'wiki/concepts/deleted')`,
    );
    const result = await checkDanglingAliases(engine);
    expect(result.check.status).toBe('warn');
    expect(result.check.message).toContain('1 alias rows');
    expect(result.check.message).toContain('1 slug redirects');
    expect(result.check.message).toContain('0 free-text page aliases');
  });

  it('warns when a free-text alias points at a missing page', async () => {
    await engine.executeRaw(
      `INSERT INTO page_aliases (source_id, alias_norm, slug)
       VALUES ('default', 'alice example', 'people/alice-example')`,
    );
    const result = await checkDanglingAliases(engine);
    expect(result.check.status).toBe('warn');
    expect(result.check.message).toContain('1 alias rows');
    expect(result.check.message).toContain('0 slug redirects');
    expect(result.check.message).toContain('1 free-text page aliases');
  });

  it('returns ok when a free-text alias points at an active page', async () => {
    await seedPages(['note']);
    await engine.executeRaw(
      `INSERT INTO page_aliases (source_id, alias_norm, slug)
       VALUES ('default', 'page zero', 'p0')`,
    );
    const result = await checkDanglingAliases(engine);
    expect(result.check.status).toBe('ok');
  });

  it('reports ok/info with no repair fix when a free-text alias points only at a soft-deleted page', async () => {
    await seedPages(['note']);
    await engine.executeRaw(
      `INSERT INTO page_aliases (source_id, alias_norm, slug)
       VALUES ('default', 'old page', 'p0')`,
    );
    await engine.softDeletePage('p0', { sourceId: 'default' });
    const result = await checkDanglingAliases(engine);
    expect(result.check.status).toBe('ok');
    expect(result.check.severity).toBe('info');
    expect(result.check.fix).toBeUndefined();
    expect(result.check.message).toContain('1 free-text page aliases');
    expect(result.check.message).toContain('soft-deleted');
  });

  it('does not let another source satisfy a free-text alias target', async () => {
    await engine.executeRaw(
      `INSERT INTO sources (id, name) VALUES ('alt', 'alt') ON CONFLICT DO NOTHING`,
    );
    await engine.putPage('shared-page', {
      title: 'shared', type: 'note' as never,
      compiled_truth: 'body that is long enough to pass any min-length guards in the codebase',
      timeline: '', frontmatter: {}, source_path: 'shared-page.md',
    }, { sourceId: 'alt' });
    await engine.executeRaw(
      `INSERT INTO page_aliases (source_id, alias_norm, slug)
       VALUES ('default', 'shared', 'shared-page')`,
    );
    const result = await checkDanglingAliases(engine);
    expect(result.check.status).toBe('warn');
    expect(result.check.message).toContain('1 free-text page aliases');
  });

  it('does NOT false-positive across sources (F12 regression)', async () => {
    // Insert a canonical page in source A
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('alt', 'alt') ON CONFLICT DO NOTHING`);
    await engine.putPage('shared-slug', {
      title: 'shared', type: 'note' as never,
      compiled_truth: 'body that is long enough to pass any min-length guards in the codebase',
      timeline: '', frontmatter: {}, source_path: 'shared-slug.md',
    }, { sourceId: 'alt' });
    // Insert an alias in source 'default' that points at the same slug —
    // which exists ONLY in source 'alt'. The source-scoped JOIN MUST flag
    // this as dangling (not satisfied by the alt-source canonical).
    await engine.executeRaw(
      `INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'old', 'shared-slug')`,
    );
    const result = await checkDanglingAliases(engine);
    expect(result.check.status).toBe('warn');
    expect(result.check.message).toContain('1 alias rows');
  });
});
