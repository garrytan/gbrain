/**
 * Upgrade matrix harness (GBRA-224 W2): from-version resolution, the GitHub
 * fixture the old updater sees, preservation snapshots on real PGLite, and
 * the verdict rules. The matrix itself runs in .github/workflows/upgrade-matrix.yml.
 */
import { describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { load as loadYaml } from 'js-yaml';
import { resolveFromVersions, stableWindow, type Release, type StableRecordTag } from '../../scripts/upgrade-matrix/versions.ts';
import { failingFrom, parseRedFrom, renderRedFrom } from '../../scripts/upgrade-matrix/marker.ts';
import { createCertificates, parseFixturePath, startGithubFixture } from '../../scripts/upgrade-matrix/github-fixture.ts';
import { CELL_RELEASE_CHANNEL_ENV, compareInstalledTree, killHomeProcesses, snapshotHomeProcesses, upgradeRefs } from '../../scripts/upgrade-matrix/cell.ts';
import { linuxStatIsDead } from '../../src/core/bounded-child-exec.ts';
import { diffCatalog, diffContent, takeSnapshot, type Query } from '../../scripts/upgrade-matrix/snapshot.ts';
import { CHECKS, doctorVerdict, judgeCell, loadKnownExceptions, summarize, validateKnownExceptions, type CellSummary } from '../../scripts/upgrade-matrix/verdict.ts';
import { buildSummary, type Plan } from '../../scripts/upgrade-matrix.ts';

const ROOT = join(import.meta.dir, '..', '..');
const DAY = 86_400_000;
const T0 = Date.parse('2026-10-27T00:00:00Z');
/** 80 releases v0.60.1.0 .. v0.60.80.0, one a day, newest last. */
const releases: Release[] = Array.from({ length: 80 }, (_, i) => ({ tag: 'v0.60.' + (i + 1) + '.0', version: '0.60.' + (i + 1) + '.0', published_at: new Date(T0 - (80 - i) * DAY).toISOString() }));

describe('from-version resolution', () => {
  test('N-1, N-10, N-50 and 30 days are picked from releases older than the candidate; a missing stable is skipped with its reason', () => {
    const candidate = releases[79]!;
    const r = resolveFromVersions(releases, candidate, { profile: 'full', stableVersion: null });
    const byRole = Object.fromEntries(r.from.flatMap(f => f.roles.map(role => [role, f.tag])));
    expect(byRole).toEqual({ 'N-1': 'v0.60.79.0', 'N-10': 'v0.60.70.0', 'N-50': 'v0.60.30.0', '30d': 'v0.60.50.0' });
    expect(r.skipped).toEqual([{ role: 'stable', reason: expect.stringContaining('stable') }, { role: 'stable-window', reason: expect.stringContaining('window') }]);
  });

  test('a role shared by two picks is one from-version with both roles; too few releases skips N-50 instead of dropping it', () => {
    const few = releases.slice(0, 12);
    const r = resolveFromVersions(few, few[11]!, { profile: 'full', stableVersion: '0.60.2.0' });
    expect(r.skipped.map(s => s.role)).toEqual(['N-50', 'stable-window']);
    expect(r.skipped[0]!.reason).toContain('only 11 published releases');
    const stable = r.from.find(f => f.roles.includes('stable'))!;
    expect(stable.tag).toBe('v0.60.2.0');
    const tags = r.from.map(f => f.tag);
    expect(new Set(tags).size).toBe(tags.length);
  });

  test('an unreleased candidate (a pull-request head) upgrades from releases below its version; the pr profile keeps N-1 and N-50', () => {
    const r = resolveFromVersions(releases, { version: '0.60.81.0', published_at: new Date(T0).toISOString() }, { profile: 'pr' });
    expect(r.from.map(f => [f.tag, f.roles])).toEqual([['v0.60.80.0', ['N-1']], ['v0.60.31.0', ['N-50']]]);
    expect(r.skipped).toEqual([]);
  });
});

describe('the stable window (stability plan 3a)', () => {
  const at = (iso: string) => new Date(iso).toISOString();
  const candidate = { version: '0.60.730.0', published_at: at('2026-11-16T03:00:00Z') };
  const records: StableRecordTag[] = [
    { version: '0.50.1.0', promoted_at: at('2026-03-01T00:00:00Z') },
    { version: '0.50.2.0', promoted_at: at('2026-04-01T00:00:00Z') },
    { version: '0.55.1.0', promoted_at: at('2026-08-03T00:00:00Z') },
    { version: '0.55.2.0', promoted_at: at('2026-08-20T00:00:00Z') },
    { version: '0.60.474.0', promoted_at: at('2026-10-28T04:52:51Z') },
    { version: '0.60.593.0', promoted_at: at('2026-11-06T20:40:18Z') },
    ...['613', '620', '638', '654', '672', '707', '717', '722'].map((n, i) => ({ version: '0.60.' + n + '.0', promoted_at: at('2026-11-' + String(8 + i).padStart(2, '0') + 'T13:22:00Z') })),
    { version: '0.60.731.0', promoted_at: at('2026-11-16T13:22:00Z') },
  ];

  test('keeps the last 8 stable releases, the newest of each older month, and the release stable when the window opened; nothing newer than the candidate', () => {
    expect(stableWindow(records, candidate)).toEqual([
      '0.60.722.0', '0.60.717.0', '0.60.707.0', '0.60.672.0', '0.60.654.0', '0.60.638.0', '0.60.620.0', '0.60.613.0',
      '0.60.593.0', '0.60.474.0', '0.55.2.0', '0.50.2.0',
    ]);
    expect(stableWindow([], candidate)).toEqual([]);
  });

  test('the full profile upgrades from every window release that has a published release; one without is skipped with its reason; the pr profile has no window', () => {
    const rel = (v: string, d: string): Release => ({ tag: 'v' + v, version: v, published_at: at(d) });
    const published = [rel('0.60.722.0', '2026-11-15T00:00:00Z'), rel('0.60.717.0', '2026-11-14T00:00:00Z'), rel('0.60.474.0', '2026-10-27T00:00:00Z'), rel('0.60.729.0', '2026-11-16T00:00:00Z')];
    const few = [{ version: '0.60.722.0', promoted_at: at('2026-11-15T13:22:00Z') }, { version: '0.60.717.0', promoted_at: at('2026-11-14T13:22:00Z') }, { version: '0.60.593.0', promoted_at: at('2026-11-06T20:40:18Z') }];
    const r = resolveFromVersions(published, candidate, { profile: 'full', stableVersion: '0.60.722.0', stableRecords: few });
    expect(r.from.find(f => f.tag === 'v0.60.722.0')!.roles).toEqual(['stable', 'stable-window']);
    expect(r.from.find(f => f.tag === 'v0.60.717.0')!.roles).toEqual(['stable-window']);
    expect(r.skipped).toContainEqual({ role: 'stable-window', reason: 'stable 0.60.593.0 has no published release' });
    expect(resolveFromVersions(published, candidate, { profile: 'pr', stableRecords: few }).from.some(f => f.roles.includes('stable-window'))).toBe(false);
  });

  test("the break issue names the from-versions that failed or held, and only the matrix's marker line is read back", () => {
    const summary = {
      cells: [{ id: 'v0.60.241.0__postgres__keyed__repo', from: 'v0.60.241.0', verdict: 'fail' }, { id: 'v0.60.722.0__pglite__keyless__repo', from: 'v0.60.722.0', verdict: 'pass' }],
      red: ['v0.60.241.0__postgres__keyed__repo', 'v0.60.150.0__pglite__keyed__repo-less'], holds: ['door:hermes'],
    };
    expect(failingFrom(summary)).toEqual({ from: ['v0.60.150.0', 'v0.60.241.0'], door: true });
    const line = renderRedFrom(failingFrom(summary).from);
    expect(line).toBe('<!-- gbrain-upgrade-matrix:red-from v0.60.150.0,v0.60.241.0 -->');
    expect(parseRedFrom('<!-- gbrain-upgrade-matrix:nightly -->\n' + line + '\n## Upgrade matrix: RED')).toEqual(['v0.60.150.0', 'v0.60.241.0']);
    expect(parseRedFrom('<!-- gbrain-upgrade-matrix:nightly -->\nUpgrading from v0.60.241.0 fails')).toBeNull();
  });
});

function gitRepo(): { dir: string; first: string; second: string } {
  const dir = mkdtempSync(join(tmpdir(), 'um-src-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'master');
  writeFileSync(join(dir, 'VERSION'), '0.0.1\n');
  writeFileSync(join(dir, 'package.json'), '{"name":"gbrain","version":"0.0.1"}\n');
  git('add', '.'); git('commit', '-qm', 'one');
  const first = git('rev-parse', 'HEAD');
  writeFileSync(join(dir, 'VERSION'), '0.0.2\n');
  git('commit', '-qam', 'two');
  return { dir, first, second: git('rev-parse', 'HEAD') };
}

/** Async on purpose: the fixture serves from this process, so a blocking spawn would starve it. */
async function curl(args: string[]): Promise<{ status: number; stdout: string }> {
  const p = Bun.spawn(['curl', '-sS', '--max-time', '20', ...args], { stdout: 'pipe', stderr: 'pipe' });
  const stdout = await new Response(p.stdout).text();
  return { status: await p.exited, stdout };
}

describe('GitHub fixture', () => {
  test('a cached certificate directory whose certificates expire within a day is regenerated, not reused', () => {
    const dir = mkdtempSync(join(tmpdir(), 'um-certs-'));
    const validForADay = (args: string[]) => execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', ...args], { stdio: 'ignore' });
    const expiresWithinADay = (pem: string) => { try { execFileSync('openssl', ['x509', '-checkend', '86400', '-noout', '-in', pem], { stdio: 'ignore' }); return false; } catch { return true; } };
    try {
      validForADay(['-keyout', join(dir, 'ca.key'), '-out', join(dir, 'ca.pem'), '-subj', '/CN=stale ca']);
      validForADay(['-keyout', join(dir, 'leaf.key'), '-out', join(dir, 'leaf.pem'), '-subj', '/CN=stale leaf']);
      expect(expiresWithinADay(join(dir, 'leaf.pem'))).toBe(true);
      const certs = createCertificates(dir);
      expect(expiresWithinADay(certs.cert)).toBe(false);
      expect(expiresWithinADay(certs.ca)).toBe(false);
      execFileSync('openssl', ['verify', '-CAfile', certs.ca, certs.cert], { stdio: 'ignore' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('parses the tarball, codeload and raw paths it serves, and nothing else', () => {
    expect(parseFixturePath('loopback', '/repos/garrytan/gbrain/tarball/v1.2.3.4')).toEqual({ kind: 'tarball', ref: 'v1.2.3.4' });
    expect(parseFixturePath('api.github.com', '/repos/garrytan/gbrain/tarball')).toEqual({ kind: 'tarball', ref: 'HEAD' });
    expect(parseFixturePath('codeload.github.com', '/garrytan/gbrain/tar.gz/master')).toEqual({ kind: 'tarball', ref: 'master' });
    expect(parseFixturePath('raw.githubusercontent.com', '/garrytan/gbrain/refs/heads/master/VERSION')).toEqual({ kind: 'raw', ref: 'master', file: 'VERSION' });
    expect(parseFixturePath('api.github.com', '/repos/garrytan/gbrain/releases/latest')).toEqual({ kind: 'api', ref: 'releases/latest' });
    expect(parseFixturePath('raw.githubusercontent.com', '/someone/else/master/VERSION')).toBeNull();
    expect(parseFixturePath('github.com', '/garrytan/gbrain')).toBeNull();
  });

  test('serves only the refs it names, over the proxy with its CA, and logs the commit behind each answer', async () => {
    const src = gitRepo(), work = mkdtempSync(join(tmpdir(), 'um-fx-'));
    const fx = await startGithubFixture({ source: src.dir, mirrorDir: join(work, 'mirror.git'), archiveDir: join(work, 'archives'), certDir: join(work, 'certs') });
    try {
      fx.setRefs({ HEAD: src.first, 'v0.0.1': src.first });
      const raw = async (ref: string) => (await curl(['--proxy', fx.proxyUrl, '--cacert', fx.caFile, 'https://raw.githubusercontent.com/garrytan/gbrain/' + ref + '/VERSION'])).stdout;
      expect(await raw('master')).toBe('0.0.1\n');
      expect(await raw('v0.0.2')).toBe('404: Not Found');
      fx.setRefs({ HEAD: src.second, 'v0.0.2': src.second });
      expect(await raw('master')).toBe('0.0.2\n');
      expect(await raw('v0.0.1')).toBe('404: Not Found');
      const tar = join(work, 't.tgz');
      expect((await curl(['-o', tar, fx.apiUrl + '/repos/garrytan/gbrain/tarball/v0.0.2'])).status).toBe(0);
      const listing = execFileSync('tar', ['-tzf', tar], { encoding: 'utf8' });
      expect(listing).toContain('garrytan-gbrain-' + src.second.slice(0, 7) + '/VERSION');
      const lsRemote = execFileSync('git', ['ls-remote', fx.mirror], { encoding: 'utf8' });
      expect(lsRemote).toContain(src.second + '\trefs/tags/v0.0.2');
      expect(lsRemote).not.toContain('v0.0.1');
      expect(fx.requests.filter(r => r.status === 200).map(r => r.sha)).toEqual([src.first, src.second, src.second]);
      expect(fx.proxy.every(p => p.action === 'fixture')).toBe(true);
    } finally {
      fx.stop();
      rmSync(work, { recursive: true, force: true }); rmSync(src.dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('refuses every host that is neither GitHub nor allowlisted, and relays a forwarded provider host to its local stand-in', async () => {
    const src = gitRepo(), work = mkdtempSync(join(tmpdir(), 'um-fx-'));
    const provider = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async req => Response.json({ path: new URL(req.url).pathname, body: await req.text() }) });
    const fx = await startGithubFixture({ source: src.dir, mirrorDir: join(work, 'mirror.git'), archiveDir: join(work, 'archives'), certDir: join(work, 'certs'), forward: { 'api.voyageai.com': 'http://127.0.0.1:' + provider.port, 'evil.example.com': 'http://127.0.0.1:1' }, allowHosts: [] });
    try {
      const denied = await curl(['--proxy', fx.proxyUrl, '--cacert', fx.caFile, 'https://example.com/']);
      expect(denied.status).not.toBe(0);
      const notForwardable = await curl(['--proxy', fx.proxyUrl, '--cacert', fx.caFile, 'https://evil.example.com/']);
      expect(notForwardable.status).not.toBe(0);
      expect(fx.proxy.filter(p => p.action === 'denied').map(p => p.host)).toEqual(['example.com', 'evil.example.com']);
      const relayed = await curl(['--proxy', fx.proxyUrl, '--cacert', fx.caFile, '-H', 'content-type: application/json', '-d', '{"input":["x"]}', 'https://api.voyageai.com/v1/embeddings']);
      expect(JSON.parse(relayed.stdout)).toEqual({ path: '/v1/embeddings', body: '{"input":["x"]}' });
    } finally {
      fx.stop(); provider.stop(true);
      rmSync(work, { recursive: true, force: true }); rmSync(src.dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('the cell pins the alpha channel, so an updater that defaults to stable upgrades to the candidate instead of refusing stable_invalid', async () => {
    const src = gitRepo(), work = mkdtempSync(join(tmpdir(), 'um-ch-'));
    const fx = await startGithubFixture({ source: src.dir, mirrorDir: join(work, 'mirror.git'), archiveDir: join(work, 'archives'), certDir: join(work, 'certs') });
    try {
      fx.setRefs(upgradeRefs({ tag: 'v0.0.1', sha: src.first }, { version: '0.0.2', sha: src.second }));
      const home = join(work, 'home');
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite'), self_upgrade: { mode: 'notify', channel: 'stable' } }));
      writeFileSync(join(work, 'gitconfig'), '[url "' + fx.mirror + '"]\n\tinsteadOf = https://github.com/garrytan/gbrain\n');
      const dryRun = async (extra: Record<string, string>) => {
        const p = Bun.spawn([process.execPath, join(import.meta.dir, '..', '..', 'src', 'cli.ts'), 'upgrade', '--dry-run', '--json'], {
          cwd: home, stdout: 'pipe', stderr: 'pipe',
          env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, GBRAIN_HOME: home, TMPDIR: work, NO_COLOR: '1', GIT_CONFIG_GLOBAL: join(work, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
            HTTPS_PROXY: fx.proxyUrl, https_proxy: fx.proxyUrl, NO_PROXY: '127.0.0.1,localhost', NODE_EXTRA_CA_CERTS: fx.caFile, GITHUB_API_URL: fx.apiUrl, ...extra },
        });
        const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
        return { code: await p.exited, out: stdout + stderr };
      };
      const unpinned = await dryRun({});
      expect(unpinned.code).not.toBe(0);
      expect(unpinned.out).toContain('stable_invalid');
      const pinned = await dryRun({ ...CELL_RELEASE_CHANNEL_ENV });
      expect(pinned.code, pinned.out).toBe(0);
      expect(JSON.parse(pinned.out.slice(pinned.out.indexOf('{'), pinned.out.lastIndexOf('}') + 1))).toMatchObject({ dry_run: true, channel: 'alpha', channel_source: 'env', action: 'install_method_update' });
    } finally {
      fx.stop();
      rmSync(work, { recursive: true, force: true }); rmSync(src.dir, { recursive: true, force: true });
    }
  }, 120_000);

  test('compareInstalledTree finds an installed file that differs from the commit, and one that is missing', () => {
    const src = gitRepo(), installed = mkdtempSync(join(tmpdir(), 'um-inst-'));
    try {
      execFileSync('sh', ['-c', 'git -C "$0" archive ' + src.second + ' | tar -x -C "$1"', src.dir, installed]);
      expect(compareInstalledTree(src.dir, src.second, installed)).toEqual({ checked: 2, mismatches: [], missing: [] });
      expect(compareInstalledTree(src.dir, src.first, installed).mismatches).toEqual(['VERSION']);
      unlinkSync(join(installed, 'package.json'));
      expect(compareInstalledTree(src.dir, src.second, installed)).toEqual({ checked: 1, mismatches: [], missing: ['package.json'] });
    } finally {
      rmSync(installed, { recursive: true, force: true }); rmSync(src.dir, { recursive: true, force: true });
    }
  });
});

describe('preservation and mixed-version snapshots (real PGLite)', () => {
  test('timestamps and bookkeeping changes are not differences; canonical changes are', async () => {
    const db = await PGlite.create();
    try {
      await db.exec(`
        CREATE TABLE config (key text PRIMARY KEY, value text);
        INSERT INTO config VALUES ('version', '270');
        CREATE TABLE sources (id text PRIMARY KEY, name text, archived boolean DEFAULT false);
        INSERT INTO sources (id, name) VALUES ('default', 'default');
        CREATE TABLE pages (id serial PRIMARY KEY, source_id text, slug text, type text, title text, content_hash text, frontmatter jsonb, deleted_at timestamptz, updated_at timestamptz DEFAULT now());
        INSERT INTO pages (source_id, slug, type, title, content_hash, frontmatter) VALUES
          ('default', 'concepts/alpha-example', 'concept', 'Alpha', 'h1', '{"b":1,"a":2}'),
          ('default', 'notes/gone-example', 'note', 'Gone', 'h2', '{}');
        UPDATE pages SET deleted_at = now() WHERE slug = 'notes/gone-example';
        CREATE TABLE facts (id serial PRIMARY KEY, source_id text, entity_slug text, fact text, row_num int, confidence real, expired_at timestamptz);
        INSERT INTO facts (source_id, entity_slug, fact, row_num, confidence) VALUES ('default', 'concepts/alpha-example', 'alpha ships', 1, 0.9);
      `);
      const query: Query = async (sql, params) => (await db.query(sql, params ?? [])).rows as Record<string, unknown>[];
      const before = await takeSnapshot(query, { catalog: true });
      expect(before.content.pages!.rows.map(r => [r.slug, r.deleted])).toEqual([['concepts/alpha-example', false], ['notes/gone-example', true]]);
      expect(before.catalog!.schema_version).toEqual({ version: '270' });

      await db.exec("UPDATE pages SET updated_at = now() + interval '1 day'; ALTER TABLE pages ADD COLUMN embedding_model text; UPDATE pages SET frontmatter = '{\"a\":2,\"b\":1}' WHERE slug = 'concepts/alpha-example'");
      const bookkeeping = await takeSnapshot(query, { catalog: true });
      expect(diffContent(before, bookkeeping)).toEqual([]);
      expect(diffCatalog(before, bookkeeping).map(d => d.where)).toEqual(['columns pages.embedding_model']);

      await db.exec("UPDATE pages SET title = 'Alpha (changed)' WHERE slug = 'concepts/alpha-example'; UPDATE pages SET deleted_at = NULL WHERE slug = 'notes/gone-example'; UPDATE facts SET expired_at = now(); ALTER TABLE pages DROP COLUMN content_hash");
      const after = await takeSnapshot(query, { catalog: false });
      expect(diffContent(before, after).map(d => d.kind + ' ' + d.where)).toEqual([
        'column_dropped pages.content_hash',
        'field_changed pages ["default","concepts/alpha-example"] title',
        'field_changed pages ["default","notes/gone-example"] deleted',
        'field_changed facts ["default","concepts/alpha-example","alpha ships",1] expired',
      ]);
    } finally {
      await db.close();
    }
  }, 60_000);

  test('snapshot-child.ts opens a PGLite brain with the installed release, runs --exec statements in order and prints the snapshot', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'um-child-'));
    const child = ['run', join(ROOT, 'scripts/upgrade-matrix/snapshot-child.ts'), '--pglite', dataDir, '--install', ROOT];
    try {
      const exec = execFileSync(process.execPath, [...child, '--exec', "CREATE TABLE config (key text PRIMARY KEY, value text); INSERT INTO config VALUES ('version', '270'); CREATE TABLE pages (id serial PRIMARY KEY, source_id text, slug text, type text, title text, deleted_at timestamptz); INSERT INTO pages (source_id, slug, type, title) VALUES ('default', 'concepts/alpha-example', 'concept', 'Alpha')"], { encoding: 'utf8' });
      expect(exec).toBe('');
      const snap = JSON.parse(execFileSync(process.execPath, [...child, '--catalog'], { encoding: 'utf8' }));
      expect(snap.content.pages.rows.map((r: { slug: string; deleted: boolean }) => [r.slug, r.deleted])).toEqual([['concepts/alpha-example', false]]);
      expect(snap.catalog.schema_version).toEqual({ version: '270' });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});

const cell = (id: string, verdict: CellSummary['verdict'], extra: Partial<CellSummary> = {}): CellSummary => ({ id, from: 'v0.60.1.0', roles: ['N-1'], shape: 'pglite keyless repo-less', verdict, open: [], excepted: [], ...extra });

describe('verdicts', () => {
  test('doctor: a failing check outside the skill category fails; skill checks never do; an alert verdict wins when present', () => {
    expect(doctorVerdict({ checks: [{ name: 'schema_version', status: 'ok' }, { name: 'skill_health', status: 'fail', category: 'skill' }] })).toEqual({ ok: true, failing: [], source: 'legacy' });
    expect(doctorVerdict({ checks: [{ name: 'minions_migration', status: 'fail', message: 'pending' }] })).toMatchObject({ ok: false, failing: ['minions_migration: pending'] });
    expect(doctorVerdict(null).ok).toBe(false);
    expect(doctorVerdict({ alert: { level: 'none', items: [] }, checks: [{ name: 'x', status: 'fail' }] })).toEqual({ ok: true, failing: [], source: 'alert' });
    expect(doctorVerdict({ alert: { level: 'page', items: [{ code: 'schema_behind' }] } })).toEqual({ ok: false, failing: ['page', 'schema_behind'], source: 'alert' });
  });

  test('known exceptions name explicit releases and an issue; the shipped list is valid', () => {
    const good = { id: 'x', check: 'preservation', from: ['v0.59.2.0'], issue: 'https://github.com/garrytan/gbrain/issues/1', reason: 'the old release rewrites every page' };
    expect(validateKnownExceptions([good])).toEqual([]);
    expect(validateKnownExceptions([{ ...good, from: ['v0.59.*'] }])[0]).toContain('no wildcards');
    expect(validateKnownExceptions([{ ...good, from: [] }])[0]).toContain('explicit release tags');
    expect(validateKnownExceptions([{ ...good, issue: 'https://example.com/1' }])[0]).toContain('issue');
    expect(validateKnownExceptions([{ ...good, check: 'setup' }])[0]).toContain('never excepted');
    expect(validateKnownExceptions([{ ...good, check: 'nope' }])[0]).toContain('check must be one of');
    for (const e of loadKnownExceptions(join(ROOT, 'scripts/upgrade-matrix/known-exceptions.json'))) expect(Object.keys(CHECKS)).toContain(e.check);
  });

  test('a cell passes only with no open failures; an exception covers only its own check and releases', () => {
    const ex = [{ id: 'x', check: 'preservation' as const, from: ['v0.59.2.0'], issue: 'https://github.com/garrytan/gbrain/issues/1', reason: 'r'.repeat(20) }];
    expect(judgeCell('v0.60.1.0', [], ex).verdict).toBe('pass');
    expect(judgeCell('v0.59.2.0', [{ check: 'preservation', detail: 'd' }], ex).verdict).toBe('known_exception');
    expect(judgeCell('v0.59.3.0', [{ check: 'preservation', detail: 'd' }], ex).verdict).toBe('fail');
    expect(judgeCell('v0.59.2.0', [{ check: 'preservation', detail: 'd' }, { check: 'doctor', detail: 'd' }], ex)).toMatchObject({ verdict: 'fail', open: [{ check: 'doctor' }] });
    expect(judgeCell('v0.59.2.0', [{ check: 'setup', detail: 'init exited 1' }], ex).verdict).toBe('error');
  });

  test('a run is red on any failing, missing, faulted or foreign cell; an old release that cannot be set up, or a held door, holds instead of passing', () => {
    expect(summarize(['a', 'b'], [cell('a', 'pass'), cell('b', 'known_exception')])).toMatchObject({ green: true, red: [], holds: [] });
    expect(summarize(['a', 'b'], [cell('a', 'pass')]).red.map(c => [c.id, c.verdict])).toEqual([['b', 'missing']]);
    expect(summarize(['a'], [cell('a', 'fail')]).green).toBe(false);
    expect(summarize(['a'], [cell('a', 'pass', { fault: 'corrupt-after-upgrade' })]).red.map(c => c.id)).toEqual(['a']);
    expect(summarize(['a'], [cell('a', 'error')])).toMatchObject({ green: false, red: [], holds: [{ id: 'a' }] });

    const plan = { harness: { sha: 'h' }, candidate: { sha: 'c' }, cells: ['a'], profile: 'full', from: [], skipped: [] } as unknown as Plan;
    const receipt = (over: Record<string, unknown> = {}) => ({ schema: 'gbrain-upgrade-matrix-cell/1', id: 'a', harness_sha: 'h', candidate: { sha: 'c' }, from: { tag: 'v0.60.1.0', roles: ['N-1'] }, shape: { engine: 'pglite', keys: 'keyless', brain: 'repo-less' }, verdict: 'pass', failures: [], known_exceptions: [], fault: null, ...over });
    expect(buildSummary(plan, [receipt()]).status).toBe('green');
    expect(buildSummary(plan, [receipt({ verdict: 'error', failures: [{ check: 'setup', detail: 'x' }] })]).status).toBe('hold');
    expect(buildSummary(plan, [receipt({ candidate: { sha: 'other' } })]).status).toBe('red');
    const door = (verdict: string) => ({ schema: 'gbrain-upgrade-matrix-door/1', door: 'hermes', harness_sha: 'h', candidate: { sha: 'c' }, verdict });
    expect(buildSummary(plan, [receipt(), door('hold')])).toMatchObject({ status: 'hold', holds: ['door:hermes'] });
    expect(buildSummary(plan, [receipt(), door('fail')]).status).toBe('red');
  });
});

describe('upgrade-matrix.yml cell cache (GST-3494)', () => {
  type Step = { id?: string; name?: string; uses?: string; run?: string; if?: string; 'timeout-minutes'?: number; 'continue-on-error'?: boolean; with?: Record<string, string> };
  const workflow = loadYaml(readFileSync(join(import.meta.dir, '../../.github/workflows/upgrade-matrix.yml'), 'utf8')) as { jobs: { cell: { 'timeout-minutes': number; steps: Step[] } } };
  const cell = workflow.jobs.cell;
  const at = (pattern: RegExp) => cell.steps.findIndex(s => pattern.test(s.uses ?? ''));

  test('no combined cache action: its post-step save ran into the job timeout and cancelled passing cells', () => {
    expect(cell.steps.filter(s => /^actions\/cache@/.test(s.uses ?? ''))).toEqual([]);
  });

  test('restore and save are bounded and cannot fail the cell, and save runs after the receipts upload', () => {
    const restore = cell.steps[at(/^actions\/cache\/restore@/)]!;
    const save = cell.steps[at(/^actions\/cache\/save@/)]!;
    for (const step of [restore, save]) {
      expect(step['continue-on-error']).toBe(true);
      expect(step['timeout-minutes']).toBeGreaterThan(0);
    }
    expect(restore['timeout-minutes']! + save['timeout-minutes']!).toBeLessThan(cell['timeout-minutes'] / 2);
    expect(save.with!.key).toBe(restore.with!.key);
    expect(save.with!.path).toBe(restore.with!.path);
    expect(save.if).toBe(`steps.${restore.id}.outputs.cache-hit != 'true'`);
    const run = cell.steps.findIndex(s => s.name === 'Run the cells');
    const upload = at(/^actions\/upload-artifact@/);
    expect(at(/^actions\/cache\/restore@/)).toBeLessThan(run);
    expect(upload).toBeGreaterThan(run);
    expect(at(/^actions\/cache\/save@/)).toBeGreaterThan(upload);
  });

  test('a restore that did not finish is deleted before the cells run, so a partial cache is never used or saved', () => {
    const restoreAt = at(/^actions\/cache\/restore@/);
    const restore = cell.steps[restoreAt]!;
    const drop = cell.steps.findIndex(s => s.if === `steps.${restore.id}.outcome != 'success'`);
    expect(drop).toBeGreaterThan(restoreAt);
    expect(drop).toBeLessThan(cell.steps.findIndex(s => s.name === 'Run the cells'));
    expect(cell.steps[drop]!.run).toBe(`rm -rf "${restore.with!.path!.replace('~', '$HOME')}"`);
  });
});

describe('upgrade-matrix teardown leaves no hanging handles or orphan processes', () => {
  test('startGithubFixture.stop() destroys open CONNECT proxy tunnels so the event loop drains without process.exit', () => {
    const src = gitRepo();
    const work = mkdtempSync(join(tmpdir(), 'um-fx-teardown-'));
    try {
      const childCode = `
        import { join } from 'node:path';
        import { connect, createServer } from 'node:net';
        import { startGithubFixture } from ${JSON.stringify(join(ROOT, 'scripts/upgrade-matrix/github-fixture.ts'))};

        const slow = createServer({ allowHalfOpen: true }, sock => { sock.on('error', () => {}); });
        await new Promise<void>(r => slow.listen(0, '127.0.0.1', () => r()));
        const slowPort = (slow.address() as { port: number }).port;
        slow.unref();
        const fx = await startGithubFixture({
          source: ${JSON.stringify(src.dir)},
          mirrorDir: join(${JSON.stringify(work)}, 'mirror.git'),
          archiveDir: join(${JSON.stringify(work)}, 'archives'),
          certDir: join(${JSON.stringify(work)}, 'certs'),
          allowHosts: ['127.0.0.1'],
        });
        const u = new URL(fx.proxyUrl);
        const client = connect(Number(u.port), u.hostname);
        await new Promise<void>((res, rej) => {
          client.once('connect', () => client.write('CONNECT 127.0.0.1:' + slowPort + ' HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\n\\r\\n'));
          client.once('data', () => res());
          client.once('error', rej);
        });
        client.end();
        client.unref();
        fx.stop();
        console.log('STOPPED_OK');
      `;
      const started = Date.now();
      const out = execFileSync(process.execPath, ['--no-env-file', '-e', childCode], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(out.trim()).toContain('STOPPED_OK');
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      rmSync(work, { recursive: true, force: true });
      rmSync(src.dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('StdioMcp.close() clears exit timers and cancels stream readers so the event loop drains immediately', () => {
    const childCode = `
      import { StdioMcp } from ${JSON.stringify(join(ROOT, 'scripts/upgrade-matrix/mcp-probe.ts'))};

      const proc = Bun.spawn([process.execPath, '-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0));'], {
        stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
      });
      const client = new StdioMcp(proc as never);
      await client.close();
      console.log('MCP_CLOSED_OK');
    `;
    const started = Date.now();
    const out = execFileSync(process.execPath, ['--no-env-file', '-e', childCode], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 8_000,
    });
    expect(out.trim()).toContain('MCP_CLOSED_OK');
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 30_000);

  test('killHomeProcesses terminates processes carrying GBRAIN_HOME and their descendants', async () => {
    if (process.platform !== 'linux') return;
    const home = mkdtempSync(join(tmpdir(), 'um-killhome-'));
    const pidFile = join(home, 'grandchild.pid');
    let parentPid = 0;
    let grandchildPid = 0;
    try {
      const proc = Bun.spawn(
        ['sh', '-c', `(unset GBRAIN_HOME; exec sleep 30) </dev/null >/dev/null 2>&1 & echo $! > '${pidFile}.tmp' && mv '${pidFile}.tmp' '${pidFile}'; wait`],
        { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', GBRAIN_HOME: home }, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' },
      );
      parentPid = proc.pid;
      for (const until = Date.now() + 5_000; !readFileSyncSafe(pidFile) && Date.now() < until;) await Bun.sleep(10);
      grandchildPid = Number(readFileSyncSafe(pidFile));
      expect(grandchildPid).toBeGreaterThan(0);
      for (const until = Date.now() + 5_000; readFileSyncSafe(`/proc/${grandchildPid}/comm`) !== 'sleep' && Date.now() < until;) await Bun.sleep(10);
      expect(readFileSyncSafe(`/proc/${grandchildPid}/comm`)).toBe('sleep');
      const hasHome = readFileSync(`/proc/${grandchildPid}/environ`, 'utf8').split('\0').includes('GBRAIN_HOME=' + home);
      expect(hasHome).toBe(false);

      const killed = await killHomeProcesses(home);
      expect(killed).toContain(parentPid);
      expect(killed).toContain(grandchildPid);
      await proc.exited;
      const alive = (pid: number) => {
        try { process.kill(pid, 0); } catch { return false; }
        try { return !linuxStatIsDead(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; }
      };
      expect(alive(parentPid)).toBe(false);
      expect(alive(grandchildPid)).toBe(false);
    } finally {
      if (grandchildPid > 0) try { process.kill(grandchildPid, 'SIGKILL'); } catch { /* gone */ }
      if (parentPid > 0) try { process.kill(parentPid, 'SIGKILL'); } catch { /* gone */ }
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);

  test('killHomeProcesses reaps a reparented descendant captured by snapshotHomeProcesses without touching mismatched startTicks', async () => {
    if (process.platform !== 'linux') return;
    const home = mkdtempSync(join(tmpdir(), 'um-reparent-'));
    const pidFile = join(home, 'orphan.pid');
    let parentPid = 0;
    let orphanPid = 0;
    let bystanderPid = 0;
    try {
      const proc = Bun.spawn(
        ['sh', '-c', `(unset GBRAIN_HOME; exec sleep 30) </dev/null >/dev/null 2>&1 & echo $! > '${pidFile}.tmp' && mv '${pidFile}.tmp' '${pidFile}'; wait`],
        { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', GBRAIN_HOME: home }, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' },
      );
      parentPid = proc.pid;
      const bystander = Bun.spawn(['sleep', '30'], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
      bystanderPid = bystander.pid;

      for (const until = Date.now() + 5_000; !readFileSyncSafe(pidFile) && Date.now() < until;) await Bun.sleep(10);
      orphanPid = Number(readFileSyncSafe(pidFile));
      expect(orphanPid).toBeGreaterThan(0);
      for (const until = Date.now() + 5_000; readFileSyncSafe(`/proc/${orphanPid}/comm`) !== 'sleep' && Date.now() < until;) await Bun.sleep(10);
      const hasHome = readFileSync(`/proc/${orphanPid}/environ`, 'utf8').split('\0').includes('GBRAIN_HOME=' + home);
      expect(hasHome).toBe(false);

      const snapshot = snapshotHomeProcesses(home);
      expect(snapshot.map(p => p.pid)).toContain(orphanPid);

      // Kill parent first so orphan is reparented and no longer reachable via GBRAIN_HOME or parent chain.
      proc.kill('SIGKILL');
      await proc.exited;
      const alive = (pid: number) => {
        try { process.kill(pid, 0); } catch { return false; }
        try { return !linuxStatIsDead(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; }
      };
      expect(alive(orphanPid)).toBe(true);

      const killed = await killHomeProcesses(home, 2_000, [
        ...snapshot,
        { pid: bystanderPid, startTicks: '0-wrong-start-ticks' },
      ]);
      expect(killed).toContain(orphanPid);
      expect(killed).not.toContain(bystanderPid);
      expect(alive(orphanPid)).toBe(false);
      expect(alive(bystanderPid)).toBe(true);
    } finally {
      if (orphanPid > 0) try { process.kill(orphanPid, 'SIGKILL'); } catch { /* gone */ }
      if (bystanderPid > 0) try { process.kill(bystanderPid, 'SIGKILL'); } catch { /* gone */ }
      if (parentPid > 0) try { process.kill(parentPid, 'SIGKILL'); } catch { /* gone */ }
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);
});

function readFileSyncSafe(path: string): string {
  try { return readFileSync(path, 'utf8').trim(); } catch { return ''; }
}
