/**
 * Contract: the shared skill catalog store answers exact revisions, pins and policy history, and nothing deleted, archived or out of the named sources.
 * Rows are written with raw SQL under the publication guard's own settings; the Rust arm refuses with raw_sql.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const rev = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const NONE = rev(9);
const file = { path: 'skills/example/SKILL.md', file_class: 'prose', audience: ['readers'], media_type: 'text/markdown', size: 4, sha256: 'a'.repeat(64), depends_on: [], content: 'Ym9keQ==' };
const { content: _content, ...listed } = file;
const policy = (enabled: boolean) => ({ version: 1, enabled, classes: ['prose'], audiences: ['readers'], requirements: [], allow_follow: false });

parityTest('shared skill catalog store reads exact revisions, pins and policy history', {
  methods: ['sharedSkillCatalogStore', 'transaction'], requires: 'raw_sql',
}, async engine => {
  await engine.executeRaw('INSERT INTO persistence_brain(singleton) VALUES(1) ON CONFLICT DO NOTHING');
  return engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('gbrain.writer_quiesced','true',true),set_config('gbrain.persistence_protocol','2',true),set_config('gbrain.topology_change','on',true),set_config('gbrain.write_sources','[\"default\"]',true)");
    await tx.executeRaw('UPDATE persistence_brain SET enabled=true,skill_bundles_enabled=true,writer_protocol_floor=2 WHERE singleton=1');
    const store = await tx.sharedSkillCatalogStore();
    const incarnation = (await store.readLiveSourceIncarnation('default'))!;
    expect(incarnation).toMatch(/^[0-9a-f-]{36}$/);
    const insert = (name: string, revision: string, deleted: boolean) => tx.executeRaw(
      `INSERT INTO shared_skill_revisions(source_id,source_incarnation,pack_id,name,revision,metadata,files,deleted,policy_epoch,request_id)
       VALUES('default',$1::uuid,'pack',$2,$3::uuid,$4::text::jsonb,$5::text::jsonb,$6,'e',$3::uuid)`,
      [incarnation, name, revision, JSON.stringify({ description: name }), JSON.stringify([file]), deleted]);
    await insert('example', rev(1), false);
    await insert('gone', rev(2), true);
    await tx.executeRaw(`INSERT INTO shared_skill_heads(source_id,source_incarnation,pack_id,name,revision,metadata,deleted,policy_epoch)
      VALUES('default',$1::uuid,'pack','gone',$2::uuid,'{}'::jsonb,true,'e')`, [incarnation, rev(2)]);
    for (const [n, enabled] of [[1, true], [2, false]] as const) {
      await tx.executeRaw(`INSERT INTO shared_skill_policy_audit(source_id,source_incarnation,principal_kind,principal_id,previous_epoch,epoch,policy,created_at)
        VALUES('default',$1::uuid,'local','fixture',$2,$3::uuid,$4::text::jsonb,now()+($5::int*interval '1 second'))`,
      [incarnation, `before-${n}`, rev(n), JSON.stringify(policy(enabled)), n]);
    }
    const key = { source_id: 'default', source_incarnation: incarnation, pack_id: 'pack', name: 'example', revision: rev(1) };

    expect((await store.listRevisionFiles([rev(1), NONE])).map(r => ({ name: r.name, revision: r.revision, files: r.files as unknown }))).toEqual([{ name: 'example', revision: rev(1), files: [listed] }]);
    expect(await store.listRevisionFiles([])).toEqual([]);
    expect(await store.readRevision(key)).toMatchObject({ name: 'example', deleted: false, files: [file] });
    expect(await store.listRevisionManifests([rev(1), rev(2), NONE]) as unknown).toEqual([{ ...key, metadata: { description: 'example' }, files: [listed] }]);
    expect(await store.listRevisionManifests([])).toEqual([]);
    for (const miss of [{ ...key, name: 'gone', revision: rev(2) }, { ...key, name: 'other' }, { ...key, revision: NONE }, { ...key, source_incarnation: NONE }]) {
      expect(await store.readRevision(miss as never)).toBeNull();
    }

    const pinned = await store.findPinnedRevision(rev(1), ['default'], {});
    expect(pinned).toMatchObject({ source_id: 'default', source_incarnation: incarnation, current_incarnation: incarnation, head_deleted: null });
    const deleted = await store.findPinnedRevision(rev(2), ['default'], { source_id: 'default', pack_id: 'pack', name: 'gone' });
    expect(deleted!.head_deleted).toBe(true);
    expect(await store.findPinnedRevision(rev(1), ['other'], {})).toBeNull();
    expect(await store.findPinnedRevision(rev(1), [], {})).toBeNull();
    expect(await store.findPinnedRevision(rev(1), ['default'], { name: 'gone' })).toBeNull();
    expect(await store.findPinnedRevision(rev(1), ['default'], { source_incarnation: NONE })).toBeNull();

    const audit = await store.listPolicyAudit('default', incarnation);
    expect(audit).toEqual([{ policy: policy(false), previous_epoch: 'before-2' }, { policy: policy(true), previous_epoch: 'before-1' }] as never);
    expect(await store.listPolicyAudit('default', NONE)).toEqual([]);

    await tx.executeRaw("UPDATE sources SET archived=true WHERE id='default'");
    expect(await store.readLiveSourceIncarnation('default')).toBeNull();
    expect(await store.readLiveSourceIncarnation('missing')).toBeNull();
    expect(await store.findPinnedRevision(rev(1), ['default'], {})).toBeNull();
    return { audit, head_deleted: [pinned!.head_deleted, deleted!.head_deleted] };
  });
});
