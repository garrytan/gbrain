/**
 * list_brain_skillpack names each pack skill by its manifest entry without the
 * `skills/` prefix ("Skill name, as get_skill takes it"), but get_skill with
 * source_id only took lowercase letters, digits and hyphens. A skill folder
 * with `_`, a capital letter, a nested folder or a manifest entry with a
 * trailing slash was listed and then refused as an invalid name.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { runInitBrainPack } from '../src/core/skillpack/init-brain-pack.ts';
import { getResidentSkillDetail, loadResidentPacksForServer } from '../src/core/skillpack/brain-resident-locate.ts';
import { OperationError, type OperationContext } from '../src/core/operations.ts';

let root: string;
let packDir: string;

const EXTRA = ['skills/meeting_notes', 'skills/Weekly-Review', 'skills/ops/standup', 'skills/term-sheet/'];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-brl-names-'));
  packDir = join(root, 'pack-source');
  runInitBrainPack({ targetDir: packDir, name: 'deal-brain', firstSkillSlug: 'diligence', schemaPack: 'gbrain-base' });
  for (const entry of EXTRA) {
    const folder = entry.replace(/\/$/, '');
    const label = folder.split('/').pop()!;
    mkdirSync(join(packDir, folder), { recursive: true });
    writeFileSync(join(packDir, folder, 'SKILL.md'), `---\nname: ${label}\ndescription: ${label} fixture\ntriggers: ["${label}"]\n---\n\nDo ${label}.\n`);
  }
  const manifest = JSON.parse(readFileSync(join(packDir, 'skillpack.json'), 'utf8'));
  manifest.skills.push(...EXTRA);
  writeFileSync(join(packDir, 'skillpack.json'), JSON.stringify(manifest, null, 2));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function ctx(): OperationContext {
  const engine = {
    executeRaw: async () => [{ id: 'default', name: 'default', local_path: packDir, last_commit: null, last_sync_at: null, config: {}, created_at: new Date(), archived: false }],
    getConfig: async () => null,
  } as unknown as OperationContext['engine'];
  return { engine, config: {}, logger: { info() {}, warn() {}, error() {}, debug() {} }, dryRun: false, remote: false } as unknown as OperationContext;
}

describe('get_skill with source_id takes every name list_brain_skillpack lists', () => {
  test('each listed skill is fetched, with its own SKILL.md', async () => {
    const { packs } = await loadResidentPacksForServer(ctx());
    const listed = packs[0]!.skills.map(s => s.name);
    expect(listed).toEqual(['diligence', 'meeting_notes', 'Weekly-Review', 'ops/standup', 'term-sheet/']);
    for (const name of listed.slice(1)) {
      const detail = await getResidentSkillDetail(ctx(), 'default', name);
      expect(detail.body).toContain(`Do ${name.replace(/\/$/, '').split('/').pop()}.`);
    }
  });

  test('names the pack does not list are still refused, traversal before any lookup', async () => {
    const refusal = async (name: string) => {
      const err = await getResidentSkillDetail(ctx(), 'default', name).then(() => null, e => e);
      return err instanceof OperationError ? err.code : 'served';
    };
    for (const name of ['notes', 'ops', 'skills/ops/standup', 'diligence/']) expect([name, await refusal(name)]).not.toEqual([name, 'served']);
    for (const name of ['../pack-source/skills/diligence', 'ops/../diligence', '/etc']) expect([name, await refusal(name)]).toEqual([name, 'invalid_params']);
  });
});
