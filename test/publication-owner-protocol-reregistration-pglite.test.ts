import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { assertSharedSkillPersistence } from '../src/core/persistence/protocol.ts';
import { activateSharedSkillPersistence } from '../src/core/persistence/skill-activation.ts';
import { makeGitFixture } from './helpers/git-fixture.ts';
import { SHARED_SKILLS_PERSISTENCE_SCHEMA_STATEMENTS } from '../src/core/shared-skills/persistence-schema.ts';

let engine: PGLiteEngine;
let home: string;
beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-publication-owner-reregistration-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  for (const statement of SHARED_SKILLS_PERSISTENCE_SCHEMA_STATEMENTS) await engine.executeRaw(statement);
}, 120_000);
afterAll(async () => {
  try { if (engine) await engine.disconnect(); }
  finally { if (home) rmSync(home, { recursive: true, force: true }); }
});

test('PGLite accepts the successor owner only after its own fresh protocol registration', async () => {
    const root = join(home, 'content');
    await makeGitFixture(home);
    mkdirSync(root);
    await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['main', root]);
    await registerLocalWriter(engine, 'cli');
    const binding = await claimWorktree(engine, 'main', root);
    await activateSharedSkillPersistence(engine, { confirmQuiesced: true });

    const successor = randomUUID();
    await engine.executeRaw(`INSERT INTO persistence_host_bindings(worktree_id,host_id,local_path,coordination_path)
      VALUES($1::uuid,$2::uuid,$3,$4)`, [binding.worktree_id, successor, root, root]);
    await engine.executeRaw(`UPDATE persistence_worktrees
      SET owner_host_id=$2::uuid,owner_epoch=owner_epoch+1 WHERE id=$1::uuid`, [binding.worktree_id, successor]);
    await expect(assertSharedSkillPersistence(engine, 'main')).rejects.toMatchObject({ code: 'writer_not_quiesced' });

    await engine.executeRaw(`INSERT INTO persistence_writer_protocols(worktree_id,host_id,owner_epoch,protocol_version)
      SELECT id,owner_host_id,owner_epoch,2 FROM persistence_worktrees WHERE id=$1::uuid`, [binding.worktree_id]);
    await expect(assertSharedSkillPersistence(engine, 'main')).resolves.toBeUndefined();
}, 120_000);
