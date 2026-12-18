/**
 * A skill's `tools:` may name a brain operation as `mcp:<op>`: skill-drift and
 * check:skill-health read it that way and require <op> to be a real operation.
 * list_skills / get_skill looked the entry up verbatim, so every such
 * operation came back in unavailable_tools ("not callable by you on this
 * server"), and the shared catalog stored it as requirement `tool:mcp:<op>`,
 * which no caller ever has, so the skill listed as usable: false.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operations } from '../src/core/operations.ts';
import { buildSkillCatalog, getSkillDetail } from '../src/core/skill-catalog.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { activateSharedSkillPersistence } from '../src/core/persistence/skill-activation.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { submitSharedSkillMutation } from '../src/core/shared-skills/publication.ts';
import { getSharedSkill, listSharedSkills } from '../src/core/shared-skills/catalog.ts';
import { listLegacySharedSkills } from '../src/core/shared-skills/compatibility.ts';
import { withEnv } from './helpers/with-env.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';

const local = { remote: false, config: {} } as OperationContext;
const remoteReader = {
  remote: true,
  auth: { token: 't', clientId: 'c', scopes: ['read'] },
  config: {},
  sourceId: 'default',
} as unknown as OperationContext;

const SKILL = [
  '---',
  'name: demo',
  'description: fixture skill',
  'tools:',
  '  - search',
  '  - mcp:get_page',
  '  - mcp:put_page',
  '  - mcp:not_an_operation',
  '  - gbrain stats',
  '---',
  '',
  'Look the page up.',
  '',
].join('\n');

function skillsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-mcp-tools-'));
  mkdirSync(join(dir, 'demo'));
  writeFileSync(join(dir, 'demo', 'SKILL.md'), SKILL);
  return dir;
}

describe('host catalog (list_skills / get_skill)', () => {
  test('mcp:<op> is the operation: usable when the caller may call it, under its operation name', () => {
    const dir = skillsDir();
    try {
      for (const [ctx, usable, unavailable] of [
        [local, ['search', 'get_page', 'put_page'], ['mcp:not_an_operation', 'gbrain stats']],
        [remoteReader, ['search', 'get_page'], ['mcp:put_page', 'mcp:not_an_operation', 'gbrain stats']],
      ] as const) {
        const detail = getSkillDetail(ctx, dir, 'demo', { gateDisabled: new Set() });
        expect({ usable: detail.usable_tools, unavailable: detail.unavailable_tools }).toEqual({ usable: [...usable], unavailable: [...unavailable] });
        const listed = buildSkillCatalog(ctx, dir, 'config', { gateDisabled: new Set() }).skills.find(s => s.name === 'demo')!;
        expect({ usable: listed.usable_tools, unavailable: listed.unavailable_tools }).toEqual({ usable: [...usable], unavailable: [...unavailable] });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('bundled skills: every mcp:<op> they declare is usable for the local owner', () => {
    const ops = new Set(operations.map(o => o.name));
    const catalog = buildSkillCatalog(local, join(import.meta.dir, '..', 'skills'), 'config');
    const missing = catalog.skills.flatMap(s => s.tools
      .filter(t => t.startsWith('mcp:') && ops.has(t.slice(4)) && !s.usable_tools.includes(t.slice(4)))
      .map(t => `${s.name}: ${t}`));
    expect(missing).toEqual([]);
  });
});

async function sharedFixture(run: (ctx: OperationContext) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-mcp-tools-shared-'));
  await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined }, async () => {
    const isolated = await isolatedSharedSkillsEngine();
    const engine = isolated.engine;
    try {
      const root = join(dir, 'default'); mkdirSync(root);
      await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [root, 'default']);
      await claimWorktree(engine, 'default', root);
      await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
      await engine.setConfig('mcp.publish_skills', 'true');
      await run({ engine, config: { engine: 'pglite' }, remote: false, sourceId: 'default', dryRun: false, logger: { info() {}, warn() {}, error() {} } } as OperationContext);
    } finally { await disposePersistenceConsumer(engine); await isolated.close(); }
  });
  rmSync(dir, { recursive: true, force: true });
}

test('shared catalog: a skill published with tools [mcp:search] requires tool:search and is usable', () => sharedFixture(async ctx => {
  const [source] = await ctx.engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', ['default']);
  await submitSharedSkillMutation(ctx, 'put_skill', { request_id: randomUUID(), expected_revision: null, source_id: 'default',
    source_incarnation: source.incarnation, pack_id: 'example-pack', name: 'prefixed',
    files: [{ path: 'skills/prefixed/SKILL.md', content: '---\nname: prefixed\ndescription: fixture\ntools: [mcp:search]\n---\n\nUse search.\n', file_class: 'prose' }] });
  const listed = (await listSharedSkills(ctx, { limit: 100 })).skills.find(s => s.name === 'prefixed')!;
  expect({ usable: listed.usable, usable_tools: listed.usable_tools, unavailable_requirements: listed.unavailable_requirements })
    .toEqual({ usable: true, usable_tools: ['search'], unavailable_requirements: [] });
  const detail = await getSharedSkill(ctx, { name: 'prefixed' });
  expect({ usable: detail.usable, usable_tools: detail.usable_tools }).toEqual({ usable: true, usable_tools: ['search'] });
  const legacy = (await listLegacySharedSkills(ctx)).skills.find(s => s.name === 'prefixed')!;
  expect(legacy.usable_tools).toEqual(['search']);
}), 120_000);
