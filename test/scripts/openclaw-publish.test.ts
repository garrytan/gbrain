/**
 * scripts/openclaw-publish.ts + .github/workflows/publish-openclaw.yml: each Stable's OpenClaw plugin on ClawHub.
 *
 * Protects: only the current Stable is published, from its own commit; a rollback, an older version and a version that
 * is there already publish nothing; an outage or a foreign copy of the version is an error, never "not published yet";
 * only the pinned ClawHub job can sign in; and the promotion never waits for any of it.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { check, confirm, next, type Deps } from '../../scripts/openclaw-publish.ts';

const ROOT = join(import.meta.dir, '../..');
const [SHA, OTHER] = ['a'.repeat(40), 'b'.repeat(40)];
const RUN = 'https://github.com/garrytan/gbrain/actions/runs/1';
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

interface World {
  record?: Record<string, unknown>;
  stableTag?: string;
  /** What ClawHub has under this Stable's version, or an HTTP status. */
  version?: { sourceRepo: string; sourceCommit: string } | number;
  latest?: string | null | number;
  publisher?: Record<string, unknown> | null;
  workflowInRelease?: boolean;
}

function deps(w: World = {}): Deps {
  const record = { schema: 1, version: '0.60.897.0', commit: SHA, tree: OTHER, soak_run: RUN, matrix_run: RUN, rollback: false, known_bad: [], ...w.record };
  const publisher = w.publisher === undefined ? { repository: 'garrytan/gbrain', workflowFilename: 'publish-openclaw.yml' } : w.publisher;
  const answer = (value: unknown) => (typeof value === 'number' ? new Response('x', { status: value }) : Response.json(value));
  return {
    git: () => ({ status: 0, stdout: `${OTHER}\trefs/tags/stable\n${w.stableTag ?? SHA}\trefs/tags/stable^{}\n${SHA}\trefs/tags/v0.60.897.0\n${OTHER}\trefs/tags/v0.60.893.0\n` }),
    fetch: (async (input: string) => {
      const url = String(input);
      if (url.includes('/contents/stable.json?ref=stable-record')) return Response.json(record);
      if (url.endsWith(`/contents/.github/workflows/publish-openclaw.yml?ref=${SHA}`)) return answer(w.workflowInRelease === false ? 404 : {});
      if (url.endsWith('/%40gbrain%2Fgbrain/versions/0.60.897000')) {
        return answer(typeof w.version === 'object' ? { version: { verification: w.version } } : w.version ?? 404);
      }
      if (url.endsWith('/%40gbrain%2Fgbrain')) return answer(typeof w.latest === 'number' ? w.latest : { package: { latestVersion: w.latest === undefined ? '0.60.893000' : w.latest } });
      if (url.endsWith('/%40gbrain%2Fgbrain/trusted-publisher')) return Response.json({ trustedPublisher: publisher });
      throw new Error(`unexpected request ${url}`);
    }) as unknown as typeof fetch,
  };
}

function packed(version = '0.60.897000', name = '@gbrain/gbrain'): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-openclaw-publish-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version }));
  writeFileSync(join(dir, 'openclaw.plugin.json'), JSON.stringify({ id: 'gbrain', version }));
  return dir;
}

const OURS = { sourceRepo: 'garrytan/gbrain', sourceCommit: SHA };

describe('what is published', () => {
  test('a new Stable, from its own release tag', async () => {
    expect(await next(deps())).toEqual({ tag: 'v0.60.897.0' });
    expect(await check(deps(), SHA, packed())).toEqual({ publish: true, version: '0.60.897000' });
    expect(await next(deps({ latest: null }))).toEqual({ tag: 'v0.60.897.0' });
  });

  const nothing: Array<[string, World, string]> = [
    ['the version is there already', { version: OURS }, 'on ClawHub already'],
    ['Stable was rolled back', { record: { rollback: true } }, 'rolled back'],
    ['ClawHub has a newer one', { latest: '0.60.898000' }, 'newer'],
    ['ClawHub has a newer patch of the same release', { latest: '0.60.897001' }, 'newer'],
  ];
  test.each(nothing)('nothing when %s', async (_, world, why) => {
    expect(JSON.stringify(await next(deps(world)))).toContain(why);
    expect(await check(deps(world), SHA, packed())).toMatchObject({ publish: false, why: expect.stringContaining(why) });
  });

  test('nothing from a commit that is not Stable, whatever tag the run was started on', async () => {
    expect(await check(deps(), OTHER, packed('0.60.893000'))).toMatchObject({ publish: false, why: expect.stringContaining('Stable is 0.60.897.0') });
    expect(await check(deps(), '', packed())).toMatchObject({ publish: false });
  });

  test('nothing is started for a release without the workflow, or before ClawHub trusts exactly this one', async () => {
    expect(await next(deps({ workflowInRelease: false }))).toMatchObject({ why: expect.stringContaining('from before') });
    for (const publisher of [null, { repository: 'acme-example/gbrain', workflowFilename: 'publish-openclaw.yml' }, { repository: 'garrytan/gbrain', workflowFilename: 'release.yml' },
      { repository: 'garrytan/gbrain', workflowFilename: 'publish-openclaw.yml', environment: 'x' }]) {
      expect(await next(deps({ publisher }))).toMatchObject({ why: expect.stringContaining('ClawHub does not take') });
    }
  });

  const refused: Array<[string, World, RegExp]> = [
    ['the version was built from another commit', { version: { ...OURS, sourceCommit: OTHER } }, /not built from/],
    ['the version was built from another repository', { version: { ...OURS, sourceRepo: 'acme-example/gbrain' } }, /not built from/],
    ['ClawHub is down for the version', { version: 503 }, /HTTP 503/],
    ['ClawHub is down for the package', { latest: 500 }, /HTTP 500/],
    ['ClawHub does not know the package', { latest: 404 }, /does not know/],
    ['the latest version is in another form', { latest: '1.0.0-beta.1' }, /cannot compare/],
    ['the record and the stable tag disagree', { stableTag: OTHER }, /cannot tell what Stable is/],
    ['the record lists its own version as bad', { record: { known_bad: ['0.60.897.0'] } }, /cannot tell what Stable is/],
  ];
  test.each(refused)('an error when %s', async (_, world, message) => {
    await expect(next(deps(world))).rejects.toThrow(message);
    await expect(check(deps(world), SHA, packed())).rejects.toThrow(message);
  });

  test('an error when the packed folder is not this version of our plugin', async () => {
    await expect(check(deps(), SHA, packed('0.60.896000'))).rejects.toThrow(/was packed as/);
    await expect(check(deps(), SHA, packed('0.60.897000', 'gbrain'))).rejects.toThrow(/was packed as/);
  });
});

describe('after the upload', () => {
  /** ClawHub's answers one after the other; the last one stays. */
  const scanning = (...worlds: World[]) => {
    let asked = 0;
    const each = worlds.map(deps);
    return { deps: { fetch: ((...args: Parameters<typeof fetch>) => each[Math.min(asked++, each.length - 1)].fetch(...args)) as typeof fetch } as Deps, asked: () => asked };
  };

  test('it waits for the scan, and through an outage, until the version from this commit is public', async () => {
    const world = scanning({}, { version: 503 }, { version: OURS });
    await confirm(world.deps, SHA, '0.60.897000', 5, 0);
    expect(world.asked()).toBe(3);
  });

  test('a version that stays hidden is an error, and so is one from another commit, at once', async () => {
    await expect(confirm(scanning({}).deps, SHA, '0.60.897000', 3, 0)).rejects.toThrow(/does not show it .*not public yet/);
    await expect(confirm(scanning({ version: 503 }).deps, SHA, '0.60.897000', 3, 0)).rejects.toThrow(/HTTP 503/);
    const foreign = scanning({ version: { ...OURS, sourceCommit: OTHER } });
    await expect(confirm(foreign.deps, SHA, '0.60.897000', 3, 0)).rejects.toThrow(/not built from/);
    expect(foreign.asked()).toBe(1);
  });
});

describe('publish-openclaw.yml', () => {
  type Job = { if?: string; outputs?: Record<string, string>; needs?: string; permissions?: Record<string, string>; uses?: string; secrets?: unknown; with?: Record<string, unknown>; steps?: Array<{ env?: Record<string, string>; run?: string }> };
  const workflow = (file: string) => load(readFileSync(join(ROOT, '.github/workflows', file), 'utf8')) as { on: Record<string, any>; permissions: unknown; jobs: Record<string, Job> };
  const wf = workflow('publish-openclaw.yml');

  test('only ClawHub\'s job, pinned to a full commit, can sign in; it gets no secret and names no owner', () => {
    expect(wf.permissions).toEqual({});
    expect(Object.entries(wf.jobs).filter(([, job]) => job.permissions?.['id-token']).map(([name]) => name)).toEqual(['publish']);
    const { publish } = wf.jobs;
    expect(publish.uses).toMatch(/^openclaw\/clawhub\/\.github\/workflows\/package-publish\.yml@[0-9a-f]{40}$/);
    expect(publish.secrets).toBeUndefined();
    expect(publish.permissions).toEqual({ contents: 'read', actions: 'read', 'id-token': 'write' });
    // ClawHub refuses a keyless publish that names the owner, and only a live run would show it.
    expect(publish.with).not.toHaveProperty('owner');
    expect(publish.with).toMatchObject({ source_commit: '${{ github.sha }}', source_ref: '${{ github.ref }}', dry_run: '${{ inputs.dry_run }}' });
    expect(readFileSync(join(ROOT, '.github/workflows/publish-openclaw.yml'), 'utf8')).not.toContain('secrets.');
  });

  test('a dispatch is a dry run unless it says otherwise, and a live one needs the check and the switch', () => {
    expect(wf.on.workflow_dispatch.inputs.dry_run).toMatchObject({ type: 'boolean', default: true });
    expect(wf.jobs.publish).toMatchObject({ needs: 'pack', if: "inputs.dry_run || (vars.OPENCLAW_AUTO_PUBLISH != 'off' && needs.pack.outputs.publish == 'true' && needs.pack.outputs.attempt == github.run_attempt)" });
    expect(wf.jobs.pack.outputs).toEqual({ publish: '${{ steps.check.outputs.publish }}', attempt: '${{ github.run_attempt }}' });
    expect(wf.jobs.pack.if).toBe("github.event_name == 'workflow_dispatch' && (inputs.dry_run || vars.OPENCLAW_AUTO_PUBLISH != 'off')");
    expect(wf.jobs.next.if).toContain("vars.OPENCLAW_AUTO_PUBLISH != 'off'");
  });

  test('our own job, not ClawHub\'s, waits for a live publish to become public', () => {
    expect(wf.jobs.publish.with).toMatchObject({ wait_for_publication: false });
    expect(wf.jobs.confirm).toMatchObject({ needs: 'publish', if: '${{ !inputs.dry_run }}', permissions: { contents: 'read' } });
    expect(wf.jobs.confirm.steps?.at(-1)?.run).toBe('bun scripts/openclaw-publish.ts confirm');
  });

  test('it follows both ways to Stable from outside, so neither waits for it', () => {
    const names = ['stable-daily.yml', 'promote-stable.yml'].map((file) => load(readFileSync(join(ROOT, '.github/workflows', file), 'utf8')) as { name: string });
    expect(wf.on.workflow_run).toEqual({ workflows: names.map((w) => w.name), types: ['completed'], branches: ['master'] });
    for (const file of ['stable-daily.yml', 'promote-stable.yml', 'release.yml']) {
      expect(readFileSync(join(ROOT, '.github/workflows', file), 'utf8')).not.toContain('publish-openclaw');
    }
  });
});
