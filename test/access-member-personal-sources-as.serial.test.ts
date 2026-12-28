/**
 * GST-3747: the CLI and a real serve --http agree on personal sources: --as refusals, writes, fetch, access check and folder rules.
 *
 * 1. Protects: naming another member's personal source under --as is refused with permission_denied, --as on a write keeps
 *    refusing --source __all__, --as moves off a brain default that is another member's personal source, a fetch of a
 *    page --as cannot read (another member's, or a folder rule's) answers exactly like a missing page so the hint names no
 *    source, the plain local CLI still reads every source, and `gbrain access check --token` reports what each key reads.
 * 2. Fails when: --as names a hidden page or source, writes across sources, or access check disagrees with what the key reads.
 * 3. Existing coverage: test/access-member-personal-sources.test.ts (in-process dispatch, PGLite and Postgres),
 *    test/access-as.serial.test.ts (--as readers and privacy). The three access-member-personal-sources*.serial files
 *    split one suite so each stays well under the serial runner's per-file cap (GST-3002).
 * 4. Real seams: src/cli.ts as subprocesses on a keyless repo-less PGLite brain set up with the documented commands
 *    (test/helpers/personal-sources-cli.ts).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { encodeDeepResearchId } from '../src/core/deep-research-id.ts';
import { OWNER_MEMBER, PERSONAL_KEYS, PERSONAL_PAGES, type PersonalKey } from './helpers/personal-sources-fixture.ts';
import { personalSourcesBrain, type PersonalSourcesBrain } from './helpers/personal-sources-cli.ts';

let brain: PersonalSourcesBrain;

beforeAll(async () => { brain = await personalSourcesBrain({ tokens: true }); }, 300_000);
afterAll(() => brain?.cleanup());

describe('--as previews personal sources the way member keys read them (repo-less PGLite)', () => {
  test('--as naming another member\'s personal source is refused with permission_denied', async () => {
    for (const args of [['get', PERSONAL_PAGES.pat.slug, '--source', PERSONAL_PAGES.pat.source], ['search', PERSONAL_PAGES.pat.canary, '--source-id', PERSONAL_PAGES.pat.source]]) {
      const r = await brain.cli([...args, '--as', 'quin-example', '--json']);
      expect({ args, exit: r.exitCode === 0 }).toEqual({ args, exit: false });
      expect(r.stdout + r.stderr).not.toContain(PERSONAL_PAGES.pat.canary);
      expect(JSON.parse(r.stdout)).toMatchObject({ code: 'permission_denied' });
    }
  }, 120_000);

  test('--as on a write keeps refusing --source __all__ instead of writing to one source', async () => {
    await brain.must(['put', 'notes/keep-me', '--source-id', 'default'], '---\ntype: note\ntitle: Keep\n---\n# Keep\n\nStill here.\n');
    for (const args of [['delete', 'notes/keep-me'], ['put', 'notes/keep-me']]) {
      const r = await brain.cli([...args, '--source', '__all__', '--as', 'quin-example', '--json'], '---\ntype: note\ntitle: Keep\n---\n# Keep\n\nReplaced.\n');
      expect({ args, exit: r.exitCode === 0, code: JSON.parse(r.stdout).code }).toEqual({ args, exit: false, code: 'invalid_params' });
    }
    expect((await brain.must(['get', 'notes/keep-me', '--source', 'default'])).stdout).toContain('Still here.');
  }, 120_000);

  test('--as moves off a brain default that is another member\'s personal source instead of refusing', async () => {
    await brain.must(['sources', 'default', PERSONAL_PAGES.pat.source]);
    try {
      const r = await brain.cli(['search', PERSONAL_PAGES.quin.canary, '--as', 'quin-example']);
      expect({ exit: r.exitCode, quin: r.stdout.includes(PERSONAL_PAGES.quin.canary), pat: (r.stdout + r.stderr).includes(PERSONAL_PAGES.pat.canary) }).toEqual({ exit: 0, quin: true, pat: false });
    } finally {
      await brain.must(['sources', 'default', 'default']);
    }
  }, 120_000);

  test('--as fetch of another member\'s personal page answers like a missing page', async () => {
    const fetch = async (source: string, slug: string) => brain.cli(['fetch', encodeDeepResearchId(source, slug), '--as', 'quin-example', '--json']);
    const hidden = await fetch(PERSONAL_PAGES.pat.source, PERSONAL_PAGES.pat.slug);
    const absent = await fetch(PERSONAL_PAGES.team.source, 'chats/absent-page');
    expect(hidden.stdout + hidden.stderr).not.toContain(PERSONAL_PAGES.pat.canary);
    const shape = (r: { stdout: string; exitCode: number }) => ({ exit: r.exitCode, ...(({ code, message, suggestion }) => ({ code, message, suggestion }))(JSON.parse(r.stdout)) });
    expect(shape(hidden)).toEqual(shape(absent));
    expect((await fetch(PERSONAL_PAGES.quin.source, PERSONAL_PAGES.quin.slug)).stdout).toContain(PERSONAL_PAGES.quin.canary);
  }, 120_000);

  test('the plain local CLI is unchanged: it reads every source', async () => {
    const r = await brain.must(['search', PERSONAL_PAGES.pat.canary, '--source', '__all__']);
    expect(r.stdout).toContain(PERSONAL_PAGES.pat.canary);
  }, 60_000);

  test('access check --token reports what each key reads', async () => {
    const readsNow = async (token: string, as?: string) => (JSON.parse((await brain.must(['access', 'check', '--token', token, ...(as ? ['--as', as] : []), '--json'])).stdout).reads_now as string[]).slice().sort();
    const own = (key: PersonalKey) => ['default', PERSONAL_PAGES[key].source, PERSONAL_PAGES.team.source].sort();
    expect(await readsNow('quin-key')).toEqual(own('quin'));
    expect(await readsNow('quin-key', 'quin-example')).toEqual(own('quin'));
    expect(await readsNow('pat-key')).toEqual(own('pat'));
    expect(await readsNow('owner-key')).toEqual(['default', ...PERSONAL_KEYS.map(k => PERSONAL_PAGES[k].source)].sort());
    expect(await readsNow('quin-named')).toEqual([PERSONAL_PAGES.pat.source, PERSONAL_PAGES.team.source].sort());
  }, 120_000);
});

describe('--as answers a page it cannot read exactly like an absent one', () => {
  const HIDDEN = 'private/pat/plan';
  const ABSENT = 'private/pat/nothing';
  const team = PERSONAL_PAGES.team.source;

  beforeAll(async () => {
    await brain.must(['access', 'rule', 'add', '--id', 'folder-pat', '--prefix', 'private/pat/', '--readers', `member:pat-example,member:${OWNER_MEMBER}`, '--source', team, '--yes']);
    await brain.must(['put', HIDDEN, '--source-id', team], '---\ntype: note\ntitle: Plan\n---\n# Plan\n\nThe plan zebracanaryfolder is late.\n');
  }, 120_000);

  test('get under --as: text and JSON, exit code included, are the same for a folder-ruled page and a missing slug', async () => {
    const answer = async (slug: string, extra: string[]) => {
      const r = await brain.cli(['get', slug, ...extra, '--as', 'quin-example']);
      return { exit: r.exitCode, stdout: r.stdout.replaceAll(slug, '<slug>'), stderr: r.stderr.replaceAll(slug, '<slug>') };
    };
    for (const extra of [['--source', team], [], ['--source', team, '--json'], ['--json']]) {
      const hidden = await answer(HIDDEN, extra);
      expect(hidden.stdout + hidden.stderr).not.toContain('zebracanaryfolder');
      expect(hidden.exit).not.toBe(0);
      expect({ extra, ...hidden }).toEqual({ extra, ...await answer(ABSENT, extra) });
    }
  }, 240_000);

  test('the plain local CLI still names the source a page lives in', async () => {
    const r = await brain.cli(['get', HIDDEN, '--source', 'default', '--json']);
    expect(r.exitCode).not.toBe(0);
    expect(JSON.parse(r.stdout).suggestion).toContain(`Page exists in source '${team}'`);
  }, 120_000);
});
