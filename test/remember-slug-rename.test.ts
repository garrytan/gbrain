import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { performSync } from '../src/commands/sync.ts';
import { durableGitRepo, gitAsync } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';

const oldSlug = 'projects/first-draft';
const currentSlug = 'projects/field-guide';
const call = (ctx: OperationContext, name: string, params: Record<string, unknown>) =>
  operationsByName[name]!.handler(ctx, { request_id: randomUUID(), ...params });
const put = (ctx: OperationContext, slug: string, title: string) =>
  call(ctx, 'put_page', { slug, content: `---\ntype: project\ntitle: ${title}\n---\n\n# ${title}\n` });
const remember = (ctx: OperationContext, entity: string, fact: string) =>
  call(ctx, 'remember', { entity, fact, provenance: 'planning notes', infer_entity: false });

test('remember publishes to the renamed page until a live page takes its old slug', () =>
  managedBrain(async ({ ctx, engine, root }) => {
    const sync = () => performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
    await sync();
    await gitAsync(root, 'mv', `${oldSlug}.md`, `${currentSlug}.md`);
    await gitAsync(root, 'commit', '-qm', 'Rename guide');
    expect(await sync()).toMatchObject({ renamed: 1 });
    expect(await call(ctx, 'get_page', { slug: oldSlug })).toMatchObject({ slug: currentSlug });

    const fact = 'Print the guide on recycled paper.';
    expect(await remember(ctx, oldSlug, fact)).toMatchObject({ entity_slug: currentSlug, page: currentSlug });
    await settleManagedGitEffects(engine);
    expect(await gitAsync(root, 'show', `HEAD:${currentSlug}.md`)).toContain(fact);

    await put(ctx, oldSlug, 'First draft');
    const other = 'Use a spiral binding for the draft.';
    expect(await remember(ctx, oldSlug, other)).toMatchObject({ entity_slug: oldSlug, page: oldSlug });
    await settleManagedGitEffects(engine);
    const draft = await gitAsync(root, 'show', `HEAD:${oldSlug}.md`);
    expect(draft).toContain(other);
    expect(draft).not.toContain(fact);
    expect(await remember(ctx, 'projects/unwritten', 'Choose the cover later.'))
      .toMatchObject({ entity_slug: 'projects/unwritten', write_through: { skipped: 'entity_page_missing' } });
  }, { setup: ({ root }) => {
    mkdirSync(join(root, 'projects'));
    writeFileSync(join(root, `${oldSlug}.md`), '---\ntype: project\ntitle: Field guide\n---\n\n# Field guide\n');
    durableGitRepo(root, [`${oldSlug}.md`]);
  } }), 180_000);
