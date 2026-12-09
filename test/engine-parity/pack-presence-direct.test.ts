/** Contract: pack presence matches both source and incarnation and does not invent packs. */
import { expect } from 'bun:test';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const incarnation = '11111111-2222-4333-8444-555555555555';
parityTest('shared skill pack presence matches the stored source and incarnation', {
  methods: ['hasSharedSkillPack'],
}, async (engine, backend) => {
  const revision = '22222222-2222-4333-8444-555555555555';
  await createSource(engine, backend, 'fixture-root', {}, '/var/tmp/fixture-pack-root');
  if (backend === 'rust') {
    expect(await (engine as RustEngine).openStore('hasSharedSkillPack').brain.activateSharedSkillPublication(false)).toMatchObject({ activated:true });
    await (engine as RustEngine).openStore('hasSharedSkillPack').brain.writeSharedSkillPack({ sourceId:'default', incarnation, packId:'fixture-pack', revision, manifest:{}, manifestHash:'fixture-hash' });
  } else {
    await engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true),set_config('gbrain.writer_quiesced','true',true),set_config('gbrain.topology_change','on',true),set_config('gbrain.write_sources','[\"default\"]',true)");
    await tx.executeRaw('UPDATE persistence_brain SET enabled=true,skill_bundles_enabled=true,writer_protocol_floor=2 WHERE singleton=1');
    await tx.executeRaw("INSERT INTO shared_skill_packs(source_id,source_incarnation,pack_id,revision,manifest,manifest_hash) VALUES ($1,$2::uuid,$3,$4::uuid,'{}'::jsonb,$5)", ['default',incarnation,'fixture-pack',revision,'fixture-hash']);
    });
  }
  expect(await engine.hasSharedSkillPack('default',incarnation)).toBe(true);
  expect(await engine.hasSharedSkillPack('other',incarnation)).toBe(false);
  expect(await engine.hasSharedSkillPack('default',revision)).toBe(false);
  return true;
});
parityTest('shared skill pack presence reports no pack for an empty store', {
  methods: ['hasSharedSkillPack'],
}, async engine => {
  expect(await engine.hasSharedSkillPack('default',incarnation)).toBe(false);
  expect(await engine.hasSharedSkillPack('missing',incarnation)).toBe(false);
  return false;
});
