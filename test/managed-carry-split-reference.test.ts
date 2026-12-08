/**
 * PGLite reference evidence for native managed-carry limits. SQL supports an
 * enabled publication state only while the active owner has a current protocol.
 * Rust has no matching SQL restore lease API; topology restore is covered by
 * restore-quarantine-topology-pglite.test.ts.
 */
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
let root: string;
let worktreeId: string;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-managed-carry-split-'));
  root = join(home, 'content');
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  for (const statement of SHARED_SKILLS_PERSISTENCE_SCHEMA_STATEMENTS) await engine.executeRaw(statement);
  await makeGitFixture(home);
  mkdirSync(root);
  await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['main', root]);
  await registerLocalWriter(engine, 'cli');
  worktreeId = (await claimWorktree(engine, 'main', root)).worktree_id;
  await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
}, 120_000);

afterAll(async () => {
  await engine?.disconnect();
  rmSync(home, { recursive: true, force: true });
});

test('PGLite permits enabled publication only for the current owner protocol', async () => {
  await expect(assertSharedSkillPersistence(engine, 'main')).resolves.toBeUndefined();

  const successor = randomUUID();
  await engine.executeRaw(`INSERT INTO persistence_host_bindings(worktree_id,host_id,local_path,coordination_path)
    VALUES($1::uuid,$2::uuid,$3,$4)`, [worktreeId, successor, root, root]);
  await engine.executeRaw(`UPDATE persistence_worktrees
    SET owner_host_id=$2::uuid,owner_epoch=owner_epoch+1 WHERE id=$1::uuid`, [worktreeId, successor]);
  await expect(assertSharedSkillPersistence(engine, 'main')).rejects.toMatchObject({ code: 'writer_not_quiesced' });
});
