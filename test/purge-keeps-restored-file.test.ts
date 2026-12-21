// On a managed brain the purge of a soft-deleted page removes the page's rows and, when the delete left the page's file
// behind, that file. A page an agent deleted (`delete_page`) or the cycle's phantom redirect retired had its file removed
// at the delete. When the user then puts the file back from Git history and has not committed it yet, the purge must
// leave it: it is the user's restore, not the removal the purge owes. Synthetic data.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { operationsByName } from '../src/core/operations.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { purgeDeletedPagesForCycle } from '../src/core/persistence/purge-deleted.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { withEnv } from './helpers/with-env.ts';

let audit: string;
beforeAll(() => { audit = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-purge-restored-audit-'))); });
afterAll(() => { rmSync(audit, { recursive: true, force: true }); });

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commitAll = (root: string, message: string) => { git(root, 'add', '-A'); if (git(root, 'status', '--porcelain')) git(root, 'commit', '-qm', message); };

const PERSON = '---\ntitle: Dmitri Example\ntype: person\n---\n# Dmitri Example\n\nRuns procurement at Acme Example.\n';
const CASES = {
  agent: { rel: 'notes/offsite-plan.md', bytes: '---\ntitle: Offsite plan\ntype: note\n---\n# Offsite plan\n\nVenue, budget and agenda for the Acme Example offsite.\n' },
  cycle: { rel: 'dmitri.md', bytes: '---\ntitle: Dmitri\ntype: person\n---\n# Dmitri\n' },
} as const;

for (const how of ['agent', 'cycle'] as const) {
  test(`the purge keeps a file the user restored after the ${how === 'agent' ? "agent's delete" : "phantom redirect's retirement"}, not committed yet`, () => managedBrain(async ({ engine, ctx, root }) => {
    const { rel, bytes } = CASES[how];
    const slug = rel.replace(/\.md$/, '');
    const sync = () => performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true });
    mkdirSync(join(root, 'people'), { recursive: true }); mkdirSync(join(root, 'notes'), { recursive: true });
    writeFileSync(join(root, 'people', 'dmitri-example.md'), PERSON);
    writeFileSync(join(root, rel), bytes);
    commitAll(root, 'pages'); await sync();
    if (how === 'agent') {
      const snap = await engine.readPageSnapshot(slug, { sourceId: 'default' });
      await operationsByName.delete_page!.handler(ctx as never, { slug, request_id: randomUUID(), expected_revision: snap!.revision, wait_ms: 30_000 });
    } else {
      await withEnv({ GBRAIN_AUDIT_DIR: audit }, () => runExtractFacts(engine, { sourceId: 'default', brainDir: root }));
    }
    await settleManagedGitEffects(engine);
    commitAll(root, 'page gone'); await sync();
    expect(existsSync(join(root, rel))).toBe(false);

    // The user puts the note back from the commit before its deletion, and has not committed it yet.
    const deleting = git(root, 'rev-list', '-n', '1', 'HEAD', '--', rel);
    git(root, 'checkout', `${deleting}^`, '--', rel);
    await purgeDeletedPagesForCycle(engine, 0);

    expect(existsSync(join(root, rel)) ? readFileSync(join(root, rel), 'utf8') : null).toBe(bytes);
  }, { setup: ({ root }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); } }), 240_000);
}
