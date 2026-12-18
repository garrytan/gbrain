/**
 * A date in frontmatter `tags` (`tags: [meeting, 2024-01-05]`) is a YAML timestamp, which the parser builds as a
 * Date. The tag reads as the date written, as `title: 2024-01-05` does. Before, it was the Date's toString(): the tag
 * `Fri Jan 05 2024 00:00:00 GMT+0000 (Coordinated Universal Time)`, a different day west of UTC, which no tag query
 * for the date finds; and a managed tag write rendered that string into the file's frontmatter.
 */

import { describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { performSync } from '../src/commands/sync.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { withEnv } from './helpers/with-env.ts';

const NOTE = '---\ntitle: Standup\ntags: [meeting, 2024-01-05]\n---\n\nWe met.\n';
describe('a date in frontmatter tags reads as the date written', () => {
  test('the tag is the date, read the way title: reads one', () => {
    expect(parseMarkdown(NOTE, 'notes/standup.md').tags).toEqual(['meeting', '2024-01-05']);
    const dated = parseMarkdown('---\ntitle: 2024-01-05\ntags: [2024-01-05]\n---\n\nA dated page.\n', 'notes/dated.md');
    expect(dated.tags).toEqual([dated.title]);
  });

  test('the tag does not depend on the time zone of the process', async () => {
    for (const zone of ['UTC', 'America/Los_Angeles', 'Asia/Tokyo']) {
      await withEnv({ TZ: zone }, () => {
        expect(parseMarkdown(NOTE, 'notes/standup.md').tags).toEqual(['meeting', '2024-01-05']);
      });
    }
  });

  test('other scalar tags are unchanged', () => {
    expect(parseMarkdown('---\ntags: [yc, 2025, "w25", true]\n---\n\nx\n').tags).toEqual(['yc', '2025', 'w25', 'true']);
  });

  const setup = ({ root }: { root: string }) => {
    mkdirSync(join(root, 'notes'), { recursive: true });
    writeFileSync(join(root, '.gitignore'), '\n');
    writeFileSync(join(root, 'notes/standup.md'), NOTE);
    durableGitRepo(root, ['.gitignore', 'notes']);
  };

  async function storedTags(engine: BrainEngine): Promise<string[]> {
    const rows = await engine.executeRaw<{ tag: string }>(
      "SELECT t.tag FROM tags t JOIN pages p ON p.id = t.page_id WHERE p.source_id = 'default' AND p.slug = 'notes/standup' ORDER BY t.tag");
    return rows.map(row => row.tag);
  }

  test('a synced page stores the date tag, and a managed tag write keeps it in the file', () => managedBrain(async ({ engine, ctx, root }) => {
    await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
    expect(await storedTags(engine)).toEqual(['2024-01-05', 'meeting']);

    await submitPageMutation(ctx, { operation: 'add_tag', params: { slug: 'notes/standup', tag: 'team', request_id: randomUUID() } });
    await settleManagedGitEffects(engine);

    expect(await storedTags(engine)).toEqual(['2024-01-05', 'meeting', 'team']);
    const file = readFileSync(join(root, 'notes/standup.md'), 'utf8');
    expect(file).not.toContain('GMT');
    expect([...parseMarkdown(file, 'notes/standup.md').tags].sort()).toEqual(['2024-01-05', 'meeting', 'team']);
  }, { setup }), 180_000);
});
