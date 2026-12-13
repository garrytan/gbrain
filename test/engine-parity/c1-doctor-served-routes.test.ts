/** C1 doctor Git route: complete entry JSON must match every engine. */
import { afterAll, expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitWriterEntry } from '../../src/commands/doctor/checks/git-writer.ts';
import { runRulesRegressionDoctor } from '../../src/commands/doctor/checks/rules-regression.ts';
import { isEngineCapabilityRefusal } from '../../src/core/engine-capability-refusal.ts';
import { sourceRecordsRawConfig } from '../../src/core/source-rows.ts';
import { saveConfirmation } from '../../src/core/rules/confirm.ts';
import { ruleDigest } from '../../src/core/rules/record.ts';
import { listRulePages } from '../../src/core/rules/section.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const FIXTURE = `/var/tmp/c1-056-doctor-served-routes-${process.env.GBRAIN_TEST_BACKEND ?? 'pglite'}-${process.pid}`;
const BARE = join(FIXTURE, 'upstream.git');
const CHECKOUT = join(FIXTURE, 'checkout');
const WRITER = join(FIXTURE, 'writer');
const STAMP = join(FIXTURE, '.v2');
const DATE = '2020-01-02T03:04:05 +0000';
const doctorCtx = (engine: unknown) => ({ engine, args: [], jsonOutput: true, fastMode: false, doFix: false, dryRun: false, progress: { heartbeat() {} } }) as never;
const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_DATE: DATE, GIT_COMMITTER_DATE: DATE } }).toString();
async function strict<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch (error) {
    if (isEngineCapabilityRefusal(error)) throw new Error(`strict doctor parity refused: ${(error as { message?: string }).message}`);
    throw error;
  }
}

function immutableBehindFixture(): void {
  if (existsSync(STAMP)) return;
  rmSync(FIXTURE, { recursive: true, force: true });
  mkdirSync(FIXTURE, { recursive: true });
  git(FIXTURE, ['init', '--bare', '-q', BARE]);
  git(FIXTURE, ['clone', '-q', BARE, WRITER]);
  git(WRITER, ['config', 'user.email', 'doctor@example.invalid']);
  git(WRITER, ['config', 'user.name', 'Doctor Fixture']);
  writeFileSync(join(WRITER, 'note.md'), 'old\n');
  git(WRITER, ['add', 'note.md']); git(WRITER, ['commit', '-qm', 'old fixed commit']); git(WRITER, ['push', '-q', 'origin', 'HEAD:main']);
  git(BARE, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(FIXTURE, ['clone', '-q', BARE, CHECKOUT]);
  git(CHECKOUT, ['config', 'user.email', 'doctor@example.invalid']);
  git(CHECKOUT, ['config', 'user.name', 'Doctor Fixture']);
  writeFileSync(join(WRITER, 'note.md'), 'new\n');
  git(WRITER, ['add', 'note.md']); git(WRITER, ['commit', '-qm', 'new fixed upstream commit']); git(WRITER, ['push', '-q', 'origin', 'HEAD:main']);
  git(CHECKOUT, ['fetch', '-q', 'origin']);
  writeFileSync(STAMP, 'immutable checkout: old HEAD, fetched new origin/main\n');
}
immutableBehindFixture();

const { parityTest } = parityArms(testBackends());
afterAll(() => rmSync(FIXTURE, { recursive: true, force: true }));

parityTest('checkout_lagging complete entry reports the immutable fetched upstream commit', { methods: ['readDoctorSources'] }, async (engine, backend) => strict(async () => {
  await createSource(engine, backend, 'checkout-source', {}, CHECKOUT);
  expect(await engine.readDoctorSources('roots_live_ordered')).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'checkout-source', local_path: CHECKOUT })]));
  const checks = await gitWriterEntry.run(doctorCtx(engine));
  if (!Array.isArray(checks)) throw new Error('Expected checkout checks, not STOP_DOCTOR');
  expect(checks.map(check => check.name)).toEqual([...gitWriterEntry.emits]);
  expect(checks.find(check => check.name === 'checkout_lagging')).toMatchObject({ status: 'warn', details: { fetched: false, checkouts: [{ root: CHECKOUT, source_ids: ['checkout-source'], behind: 1 }] } });
  return JSON.stringify(checks);
}));

parityTest('rules_regression complete entry reports a failed confirmed rule and owner-only page', { methods: ['listSourceRecords', 'listPages', 'getConfigValues', 'searchKeyword'] }, async (engine) => strict(async () => {
  const slug = 'rules/team/c1-doctor-green-signal';
  const checks = [{ question: 'c1 doctor route', expect: ['violet phantom'], reject: [] }];
  const text = 'The c1 doctor route uses the green signal.';
  await engine.putPage(slug, { type: 'rule', title: text, compiled_truth: text, timeline: '', frontmatter: { scope: 'team', status: 'active', rule: text, attribution: 'fixture', receipt: 'cr-0000000000000001', checks } });
  const page = await engine.getPage(slug, { sourceId: 'default' });
  expect(page).not.toBeNull();
  const record = { source_id: 'default', slug, scope: 'team' as const, status: 'active' as const, text, corrects: null, attribution: 'fixture', receipt: 'cr-0000000000000001', checks, readable_by: null };
  const digest = ruleDigest(record);
  const revision = String((page as { knowledge_revision?: unknown; revision?: unknown }).knowledge_revision ?? (page as { revision?: unknown }).revision);
  await saveConfirmation(engine, { source_id: 'default', slug, revision, digest, proof: { method: 'terminal', at: '2020-01-02T03:04:05.000Z', by: 'fixture', digest, markers_absent: true } });
  await engine.putPage('notes/c1-red-signal', { type: 'rule', title: 'c1 red signal', compiled_truth: 'The c1 doctor route uses the red signal.', timeline: '' }, { sourceId: 'default' });
  expect((await sourceRecordsRawConfig(engine)).map(source => source.id)).toContain('default');
  expect(await listRulePages(engine, 'default')).toHaveLength(1);
  const [check] = await runRulesRegressionDoctor(doctorCtx(engine));
  expect(check).toMatchObject({ name: 'rules_regression', status: 'warn', details: { failed: [{ source_id: 'default', rule_id: 'team/c1-doctor-green-signal', pass: false }], owner_only_pages: [{ source_id: 'default', slug: 'notes/c1-red-signal' }] } });
  return JSON.stringify(check);
}));
