/**
 * get_page names a page's held newer file (`file_held`): the repo-relative path and the local fix argv go to trusted local callers
 * only; a remote reader gets the code, counts and a fix addressed to the brain host operator. A local `--as <member>` preview runs
 * with `remote` false, so the preview was handed the held file's path and the operator's local fix, which the member's own key never
 * gets. Under --as the held-file field now carries what the member's key carries.
 * Controls: the member's key, a no-grant remote caller (the source is out of its reach: not found) and the trusted local CLI (path kept).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import { makeGitFixture } from './helpers/git-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';
import { openMemberBrain, type MemberBrain } from './helpers/as-member-brain.ts';
import { payloadOf } from './helpers/as-payload.ts';
import { withEnv } from './helpers/with-env.ts';

const SOURCE = 'zq-held-src';
const NOTE = (title: string) => `---\ntitle: ${title}\n---\nA synthetic note about the quarterly widget roadmap and ${title}.\n`;
const BROKEN = '---\ntitle: alice-example first line\nalice-example second line\n---\nA synthetic note about the quarterly widget roadmap.\n';
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();

for (const kind of testBackends()) {
  describe(`--as get_page file_held path (${kind})`, () => {
    let brain: MemberBrain;
    beforeAll(async () => {
      brain = await openMemberBrain(kind, 'as-held-path');
      const root = join(brain.home, SOURCE);
      mkdirSync(join(root, 'notes'), { recursive: true });
      await makeGitFixture(root);
      const commit = (files: Record<string, string>) => { for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'fixture'); };
      await brain.engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await brain.engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{\"federated\":true}')", [SOURCE, root]);
      const sync = () => withEnv({ GBRAIN_HOME: brain.home, GBRAIN_SYNC_FAILURES_DIR: brain.home }, () =>
        performSync(brain.engine, { repoPath: root, sourceId: SOURCE, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 }));
      commit({ 'notes/a.md': NOTE('Alpha') });
      await sync();
      commit({ 'notes/a.md': BROKEN });
      await sync();
    }, 120_000);
    afterAll(async () => { await brain?.close(); });

    const fileHeld = (out: unknown) => (typeof out === 'object' && out !== null ? (out as { file_held?: Record<string, unknown> }).file_held : undefined);

    test('a --as preview gets the held file without its path and with the fix the member\'s key gets', async () => {
      const key = await brain.mint('as-held-path-key', { sources: [SOURCE] });
      const params = { slug: 'notes/a', source_id: SOURCE };
      const remote = fileHeld(payloadOf(await brain.rawRemote('get_page', params, key)));
      expect(remote).toMatchObject({ code: 'invalid_frontmatter', fix: { actor: 'host_admin' } });
      expect(remote!.path).toBeUndefined();
      const as = fileHeld(payloadOf(await brain.rawAs('get_page', params)));
      expect(as).toEqual(remote);
      const local = fileHeld(payloadOf(await brain.rawLocal('get_page', params)));
      expect(local).toMatchObject({ code: 'invalid_frontmatter', path: 'notes/a.md', fix: { actor: 'agent' } });
    }, 120_000);

    test('a remote key with no source grant does not reach the held page', async () => {
      const bare = await brain.mint('as-held-path-bare', { sources: [] });
      const out = await brain.remote('get_page', { slug: 'notes/a', source_id: SOURCE }, bare);
      expect(out).not.toContain('invalid_frontmatter');
      expect(out).not.toContain('notes/a.md');
    }, 120_000);
  });
}
