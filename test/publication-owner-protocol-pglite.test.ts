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

const home = mkdtempSync(join(tmpdir(), 'gbrain-publication-owner-'));

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  for (const statement of SHARED_SKILLS_PERSISTENCE_SCHEMA_STATEMENTS) await engine.executeRaw(statement);
});
afterAll(async () => {
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});

test('PGLite publication guard rejects a registration held by a previous owner', async () => {
  const root = join(home, 'content');
    await makeGitFixture(home);
    mkdirSync(root);
    await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['main', root]);
    await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', ['remote']);
    await registerLocalWriter(engine, 'cli');
    const binding = await claimWorktree(engine, 'main', root);
    await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
    await expect(assertSharedSkillPersistence(engine)).resolves.toBeUndefined();

    await engine.executeRaw(
      'UPDATE persistence_worktrees SET owner_host_id=$2::uuid, owner_epoch=owner_epoch+1 WHERE id=$1::uuid',
      [binding.worktree_id, randomUUID()],
    );
    await expect(assertSharedSkillPersistence(engine, 'main')).rejects.toMatchObject({
      code: 'writer_not_quiesced',
    });
    await expect(assertSharedSkillPersistence(engine, 'remote')).rejects.toMatchObject({
      code: 'writer_not_quiesced',
    });
});
