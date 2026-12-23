/**
 * Doctor `unify_types_restricted_links`: saved links that say the same as a relationship page that not everyone may
 * read. The page may be stored, deleted, or only left as a Markdown file. Read-only: the check removes nothing.
 *
 * PGLite and, with DATABASE_URL, Postgres. Synthetic content only.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { Check } from '../src/commands/doctor.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { unifyTypesRestrictedLinksEntry } from '../src/commands/doctor/checks/unify-types-restricted-links.ts';
import { DOCTOR_CHECK_REGISTRY } from '../src/commands/doctor/registry.ts';
import { categorizeCheck } from '../src/core/doctor-categories.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

setDefaultTimeout(60_000);

const ALICE = 'people/alice-example', ACME = 'companies/acme-example', EDGE = 'atoms/partner-example';
const LINK = { source_id: 'default', from: ALICE, to: ACME, link_type: 'partner_of' };

for (const backend of testBackends()) describe(`${backend}: doctor unify_types_restricted_links`, () => {
  let engine: BrainEngine, close: () => Promise<void>, home: string;
  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-restricted-links-'));
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
    await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [home]);
    await put(ALICE, 'person');
    await put(ACME, 'company');
  });
  afterEach(async () => { await close(); rmSync(home, { recursive: true, force: true }); });

  const put = (slug: string, type: string, frontmatter: Record<string, unknown> = {}, source = 'default', body = 'An example page.') =>
    engine.putPage(slug, { title: slug, type: type as never, compiled_truth: body, frontmatter }, { sourceId: source });
  const link = (type = 'partner_of') => engine.addLink(ALICE, ACME, '', type, 'manual');
  const file = (slug: string, frontmatter: string[], body = 'An example page.') => {
    mkdirSync(dirname(join(home, `${slug}.md`)), { recursive: true });
    writeFileSync(join(home, `${slug}.md`), `---\n${frontmatter.join('\n')}\n---\n\n${body}\n`);
  };
  const ends = [`source: ${ALICE}`, `target: ${ACME}`];
  const run = async (ctx: Partial<DoctorContext> = {}) => ((await unifyTypesRestrictedLinksEntry.run({ engine, ...ctx } as DoctorContext)) as Check[])[0]!;
  const links = async () => (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM links'))[0]!.n;

  test('is registered and ok on a brain without such a link', async () => {
    expect(DOCTOR_CHECK_REGISTRY).toContain(unifyTypesRestrictedLinksEntry);
    expect(categorizeCheck('unify_types_restricted_links')).toBe('brain');
    file(EDGE, ['type: atom-partner-link', 'visibility: private', ...ends]);
    expect(await run()).toMatchObject({ status: 'ok', details: { count: 0 } });
  });

  test('a link is found through the file of its purged page, and its command removes it', async () => {
    file(EDGE, ['type: atom-partner-link', 'visibility: private', ...ends]);
    await link();
    const check = await run();
    expect(check).toMatchObject({ status: 'warn', details: { count: 1, links: [{ ...LINK, page: EDGE, page_source: 'default', page_state: 'file' }] } });
    expect(check.fix).toMatchObject({ ask_user: true, argv: ['gbrain', 'unlink', ALICE, ACME, '--link-type', 'partner_of', '--link-source', 'manual', '--source', 'default'] });
    expect(await links()).toBe(1);
    const { from, to, link_type } = LINK;
    await operationsByName.remove_link!.handler({ engine, remote: false, sourceId: 'default', config: {}, logger: console, dryRun: false } as unknown as OperationContext, { from, to, link_type, link_source: 'manual' });
    expect(await run()).toMatchObject({ status: 'ok', details: { count: 0 } });
  });

  test('a link is found through a stored page, deleted or live, and through one for named readers', async () => {
    await link();
    await put(EDGE, 'atom-partner-link', { source: ALICE, target: ACME, visibility: 'private' });
    expect(await run()).toMatchObject({ status: 'warn', details: { count: 1, links: [{ page_state: 'live' }] } });
    await engine.softDeletePage(EDGE, { sourceId: 'default' });
    expect(await run()).toMatchObject({ status: 'warn', details: { count: 1, links: [{ page_state: 'deleted' }] } });
    await engine.purgeDeletedPages(0);
    expect(await run()).toMatchObject({ status: 'ok' });
    await put(EDGE, 'atom-partner-link', { source: ALICE, target: ACME, readable_by: ['member:alice-example'] });
    expect(await run()).toMatchObject({ status: 'warn', details: { count: 1 } });
  });

  test('a page of another source is matched with the link in the default source', async () => {
    await link();
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('team', 'team')");
    await put(EDGE, 'atom-partner-link', { source: ALICE, target: ACME, visibility: 'private' }, 'team');
    expect(await run()).toMatchObject({ status: 'warn', details: { count: 1, links: [{ ...LINK, page_source: 'team' }] } });
  });

  test('a link read from the text is matched as the older version read it', async () => {
    await link('relates_to');
    file(EDGE, ['type: symlink', 'visibility: private', `target: ${ACME}`], `[elsewhere](notes/other-example) and [[${ALICE}]]`);
    expect(await run()).toMatchObject({ status: 'warn', details: { count: 1, links: [{ link_type: 'relates_to' }] } });
  });

  test('a page everyone may read, a different relationship and a private linked page are not counted', async () => {
    await link();
    file(EDGE, ['type: atom-partner-link', ...ends]);
    file('atoms/other-example', ['type: atom-partner-link', 'visibility: private', `source: ${ACME}`, `target: ${ALICE}`]);
    file('notes/plain-example', ['type: note', 'visibility: private', ...ends]);
    expect(await run()).toMatchObject({ status: 'ok', details: { count: 0, files_read: 3 } });
    file(EDGE, ['type: atom-partner-link', 'visibility: private', ...ends]);
    expect((await run()).status).toBe('warn');
    await put(ALICE, 'person', { visibility: 'private' });
    expect(await run()).toMatchObject({ status: 'ok', details: { count: 0 } });
  });

  test('a remote caller gets nothing from the check', async () => {
    file(EDGE, ['type: atom-partner-link', 'visibility: private', ...ends]);
    await link();
    expect(await unifyTypesRestrictedLinksEntry.run({ engine, remote: true } as DoctorContext)).toEqual([]);
    const ctx = { engine, remote: true, sourceId: 'default', config: {}, logger: console, dryRun: false } as unknown as OperationContext;
    expect(JSON.stringify(await operationsByName.run_doctor!.handler(ctx, { only: ['unify_types_restricted_links'] }))).not.toMatch(/alice-example|acme-example|partner-example/);
  });

  test('a link that a page also has in its text is counted, but its removal is not suggested', async () => {
    file(EDGE, ['type: atom-partner-link', 'visibility: private', ...ends]);
    await link();
    expect(JSON.stringify((await run()).details)).not.toContain('unlink');
    await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source, origin_page_id)
      SELECT from_page_id, to_page_id, link_type, link_source, from_page_id FROM links`);
    const check = await run();
    expect(check).toMatchObject({ status: 'warn', details: { count: 1, links: [{ ...LINK, also_in_page_text: true }] }, fix_unavailable_reason: 'operator_judgement' });
    expect(check.fix).toBeUndefined();
  });

  test('a file outside the checkout is not read, and what could not be compared makes the result unknown', async () => {
    await link();
    const git = (...args: string[]) => expect(Bun.spawnSync(['git', '-C', home, ...args]).exitCode).toBe(0);
    file(EDGE, ['type: atom-partner-link', 'visibility: private', ...ends]);
    git('init', '-q');
    git('add', '.');
    const outside = mkdtempSync(join(tmpdir(), 'gbrain-outside-'));
    try {
      renameSync(join(home, 'atoms'), join(outside, 'atoms'));
      symlinkSync(join(outside, 'atoms'), join(home, 'atoms'));
      const unknown = { status: 'warn', details: { count: 0, not_compared: 1, health: 'unknown', exact: false } };
      expect(await run()).toMatchObject(unknown);
      rmSync(join(home, 'atoms'));
      file(EDGE, ['type: atom-partner-link', 'visibility: private', ...ends], 'long '.repeat(300_000));
      expect(await run()).toMatchObject(unknown);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('a run that stops before every file was read says that the rest is unknown', async () => {
    file(EDGE, ['type: atom-partner-link', 'visibility: private', ...ends]);
    await link();
    expect(await run({ entryDeadlineAt: 0 })).toMatchObject({ status: 'warn', details: { count: 0, health: 'unknown', exact: false } });
  });
});
