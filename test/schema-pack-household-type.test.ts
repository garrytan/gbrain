/**
 * #11128: the stock base pack (gbrain-base-v2, the init default) and packs extending it
 * (company-brain) declare `household`, matching `gbrain-base.yaml`.
 *
 * Protects: `household add` on a default brain emits no `page_type_undeclared` warning,
 * keeps doctor `schema_pack_consistency` ok, and is left untouched by `unify-types`'s
 * catch-all `*unknown* -> note` retype rule.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { checkSchemaPackConsistency } from '../src/commands/doctor/schema-pack-checks.ts';
import { classifyStoredType } from '../src/core/schema-pack/type-usage.ts';
import { bundledPackPath } from '../src/core/schema-pack/bundled-assets.ts';
import { loadPackFromFile } from '../src/core/schema-pack/loader.ts';
import { mergeInheritedManifest } from '../src/core/schema-pack/merge.ts';
import { extractableTypesFromPack } from '../src/core/schema-pack/extractable.ts';
import { runUnifyTypes } from '../src/core/schema-pack/unify-types-handler.ts';
import { _resetPackCacheForTests } from '../src/core/schema-pack/registry.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { HOUSEHOLD_TYPE } from '../src/core/household/record.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let tmpHome: string;

beforeAll(async () => {
  tmpHome = mkdtempSync(join(tmpdir(), 'gbrain-household-pack-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('schema_pack', 'gbrain-base-v2');
}, 120_000);

afterAll(async () => {
  await disposePersistenceConsumer(engine);
  await engine?.disconnect();
  rmSync(tmpHome, { recursive: true, force: true });
  _resetPackCacheForTests();
}, 60_000);

describe('#11128 household page type in gbrain-base-v2', () => {
  test('gbrain-base-v2 declares household as a non-extractable annotation matching gbrain-base, and company-brain inherits it', () => {
    const v1 = loadPackFromFile(bundledPackPath('gbrain-base')!);
    const v2 = loadPackFromFile(bundledPackPath('gbrain-base-v2')!);
    const v1Decl = v1.page_types.find(t => t.name === HOUSEHOLD_TYPE);
    const v2Decl = v2.page_types.find(t => t.name === HOUSEHOLD_TYPE);
    expect(v1Decl).toBeDefined();
    expect(v2Decl).toEqual(v1Decl);
    expect(v2Decl).toMatchObject({
      primitive: 'annotation',
      path_prefixes: [],
      aliases: [],
      extractable: false,
      expert_routing: false,
    });
    expect(classifyStoredType(HOUSEHOLD_TYPE, v2)).toEqual({ kind: 'canonical' });
    expect(extractableTypesFromPack(v2).has(HOUSEHOLD_TYPE)).toBe(false);
    const company = mergeInheritedManifest([v2], loadPackFromFile(bundledPackPath('company-brain')!), { page_types: [], link_types: [] });
    expect(classifyStoredType(HOUSEHOLD_TYPE, company)).toEqual({ kind: 'canonical' });
  });

  test('household_add emits no page_type_undeclared notice, keeps doctor consistency ok, and survives unify-types catch-all retype', async () => {
    const warnings: string[] = [];
    const notices: Array<{ code?: string }> = [];
    const ctx = {
      engine,
      config: { engine: engine.kind, embedding_disabled: true },
      logger: { info() {}, warn(msg: string) { warnings.push(msg); }, error() {} },
      dryRun: false,
      remote: false,
      sourceId: 'default',
      emitNotice(n: { code?: string }) { notices.push(n); },
    } as unknown as OperationContext;

    const added = await operationsByName.household_add!.handler(ctx, {
      kind: 'bill',
      title: 'Water utility bill',
      due: '2026-12-20',
      recurs: 'monthly',
    }) as { slug: string; notices?: Array<{ code?: string }> };

    expect(warnings.some(w => w.includes('page_type_undeclared'))).toBe(false);
    expect(notices.some(n => n.code === 'page_type_undeclared')).toBe(false);
    expect((added.notices ?? []).some(n => n.code === 'page_type_undeclared')).toBe(false);

    const page = await engine.getPage(added.slug, { sourceId: 'default' });
    expect(page?.type).toBe(HOUSEHOLD_TYPE);

    const check = await checkSchemaPackConsistency(engine, { sourceIds: ['default'] });
    expect({ status: check.status, message: check.message }).toEqual({
      status: 'ok',
      message: 'All pages match the active schema pack across every source.',
    });

    const unified = await withEnv({ GBRAIN_HOME: tmpHome }, () =>
      runUnifyTypes(ctx, { target_pack: 'gbrain-base-v2', apply: true }),
    );
    expect(unified.per_phase.retype_catch_all.applied).toBe(0);
    expect((await engine.getPage(added.slug, { sourceId: 'default' }))?.type).toBe(HOUSEHOLD_TYPE);
  }, 60_000);
});
