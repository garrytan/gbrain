/**
 * GST-4709: regression tests for the 9 deferred follow-ups from #10810
 * (doctor --priority and privacy_label_ignored audit), covering both
 * repo-less and git-backed brains.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { DOCTOR_CHECK_REGISTRY, runDoctorRegistry } from '../src/commands/doctor/registry.ts';
import { checkPriority, priorityLine } from '../src/commands/doctor/priority.ts';
import { computeDoctorReport, type Check } from '../src/commands/doctor.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { rankIssues } from '../src/core/doctor-cause-rank.ts';
import { runScopedRemoteDoctor } from '../src/core/doctor-remote-tier.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { CLASSIFY_ROWS, privacyLabelIgnoredCheck } from '../src/commands/doctor/checks/privacy-label-ignored.ts';
import { derivedVisibilityCheck } from '../src/commands/doctor/checks/derived-visibility.ts';
import { privacyClass } from '../src/core/persistence/git-declared.ts';
import {
  ignoredPrivacyLabelRunNotice,
  NOTICE_READ_TIMEOUT_MS,
  plainlyPrivate,
  withIgnoredPrivacyLabelNotice,
} from '../src/core/search/ignored-privacy-labels.ts';
import {
  __resetPrivateVisibilityCacheForTests,
  HONOR_ALIASES_KEY,
  privatePagesFilterFragment,
  readHonorAliases,
  remotePrivacyRelaxed,
} from '../src/core/search/private-visibility.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
});

afterAll(async () => {
  try {
    await engine.disconnect();
  } finally {
    __resetPrivateVisibilityCacheForTests();
  }
});

beforeEach(async () => {
  await resetPgliteState(engine);
  __resetPrivateVisibilityCacheForTests();
});

afterEach(() => {
  __resetPrivateVisibilityCacheForTests();
});

const noProgress = new Proxy({}, { get: () => () => undefined }) as DoctorContext['progress'];

async function seedPage(
  slug: string,
  frontmatter: Record<string, unknown>,
  opts: { sourceId?: string; type?: string } = {},
): Promise<void> {
  const sourceId = opts.sourceId ?? 'default';
  const type = opts.type ?? 'note';
  await engine.executeRaw(
    `INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, content_hash, created_at, updated_at)
     VALUES ($1, $2, $3, $1, '', $4::jsonb, $1, now(), now())`,
    [slug, sourceId, type, JSON.stringify(frontmatter)],
  );
}

async function addFolderRule(sourceId: string, prefix: string): Promise<void> {
  await engine.executeRaw(
    'INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING',
    [sourceId],
  );
  await engine.executeRaw(
    `INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision)
     VALUES ($1, 'rule-a', $2, ARRAY['member:alice-example'], 1)`,
    [sourceId, prefix],
  );
}

describe('1. searchModeEntry separates p0 and hygiene checks', () => {
  test('search_mode entry emits only hygiene checks, while wedged_queue and google_oauth sit in p0-only entries', () => {
    const searchEntry = DOCTOR_CHECK_REGISTRY.find((e) => e.name === 'search_mode')!;
    const wedgedEntry = DOCTOR_CHECK_REGISTRY.find((e) => e.emits.includes('wedged_queue'))!;
    const googleEntry = DOCTOR_CHECK_REGISTRY.find((e) => e.emits.includes('google_oauth'))!;
    expect(searchEntry.emits.every((n) => checkPriority(n) === 'hygiene')).toBe(true);
    expect(wedgedEntry.emits.every((n) => checkPriority(n) === 'p0')).toBe(true);
    expect(googleEntry.emits.every((n) => checkPriority(n) === 'p0')).toBe(true);
    expect(wedgedEntry.name).not.toBe('search_mode');
    expect(googleEntry.name).not.toBe('search_mode');
  });

  test('--priority p0 skips search_mode hygiene siblings; --priority hygiene skips wedged_queue and google_oauth', async () => {
    const tailStart = DOCTOR_CHECK_REGISTRY.findIndex((e) => e.name === 'search_mode');
    const tailEntries = DOCTOR_CHECK_REGISTRY.slice(tailStart);
    const ran: string[] = [];
    const stubbed = tailEntries.map((e) => ({
      ...e,
      run: async () => {
        ran.push(e.name);
        return e.emits.map((name): Check => ({ name, status: 'ok', message: 'ok' }));
      },
    }));
    const ctxBase: DoctorContext = {
      engine: null,
      args: ['--json'],
      jsonOutput: true,
      fastMode: false,
      doFix: false,
      dryRun: false,
      scope: 'brain',
      orphanRatioSourceId: undefined,
      progress: noProgress,
      skillsDirResolution: { dir: null, source: 'none' },
      skillsDir: null,
      autoFixReport: null,
      schemaVersion: 0,
      connectionFailed: false,
      only: null,
      tier: 'standard',
    };

    const p0Checks = await runDoctorRegistry({ ...ctxBase, priority: 'p0' }, stubbed);
    expect(ran).not.toContain('search_mode');
    expect(p0Checks.map((c) => c.name).sort()).toEqual(['google_oauth', 'wedged_queue']);

    ran.length = 0;
    const hygieneChecks = await runDoctorRegistry({ ...ctxBase, priority: 'hygiene' }, stubbed);
    expect(ran).toContain('search_mode');
    expect(hygieneChecks.some((c) => c.name === 'wedged_queue' || c.name === 'google_oauth')).toBe(false);
  });
});

describe('2. compound and joined private terms in plainlyPrivate and privacy_label_ignored', () => {
  test('matches joined/compound private terms without regressing negation or substring anti-FP guards', () => {
    const shouldMatch = [
      'topsecret',
      'TopSecret',
      'psychotherapy notes',
      'psychotherapy',
      'teletherapy',
      'chemotherapy',
      'psychotherapist',
      'supersecret',
      'tradesecret',
      'privatenotes',
      'privatedata',
      'privateonly',
      'mentalhealth',
      'healthrecord',
      'medicalrecords',
      'biomedical',
      'strictlyconfidential',
      'high confidentiality',
      'ultrasensitive',
      'owneronly',
      'donotshare',
      'eyesonly',
    ];
    for (const value of shouldMatch) {
      expect([value, plainlyPrivate(value)]).toEqual([value, true]);
    }

    const shouldNotMatch = [
      'unrestricted',
      'non-confidential',
      'nonconfidential',
      'not private',
      'Not Confidential',
      'nonpersonal',
      'impersonal',
      'interpersonal',
      'personality',
      'secretary',
      'secretary notes',
      'secretariat',
      'secretion',
      'unclassified',
      'declassified',
      'de-classified',
      'misclassified',
      'insensitive',
      'nonsensitive',
      'casesensitive',
      'unprivileged',
      'underprivileged',
      'nonmedical',
      'non-medical',
      'nontherapy',
      'non-therapy',
      'not topsecret',
      'non-topsecret',
      'not psychotherapy',
      'not strictly confidential',
      'unhealthy',
      'healthy',
      'team-only',
      'public',
    ];
    for (const value of shouldNotMatch) {
      expect([value, plainlyPrivate(value)]).toEqual([value, false]);
    }
  });

  for (const mode of ['repo-less', 'git-backed'] as const) {
    test(`privacy_label_ignored warns on topsecret and psychotherapy notes (${mode})`, async () => {
      if (mode === 'git-backed') await engine.setConfig('sync.repo_path', '/tmp/brain-example');
      await seedPage('notes/classified-one', { access: 'topsecret' });
      await seedPage('notes/therapy-one', { confidentiality: 'psychotherapy notes' });
      const check = await privacyLabelIgnoredCheck(engine);
      expect(check.status).toBe('warn');
      expect(check.message).toContain('access: "topsecret"');
      expect(check.message).toContain('confidentiality: "psychotherapy notes"');
    });
  }
});

describe('3. readHonorAliases does not mask config read errors', () => {
  const brokenConfigEngine = (): BrainEngine =>
    new Proxy(engine, {
      get(target, key) {
        if (key === 'getConfig') {
          return async (k: string) => {
            if (k === HONOR_ALIASES_KEY) throw new Error('config table unreadable');
            return target.getConfig(k);
          };
        }
        const v = Reflect.get(target, key, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as BrainEngine;

  test('readHonorAliases rejects on config read failure while remotePrivacyRelaxed stays fail-closed', async () => {
    const broken = brokenConfigEngine();
    await expect(readHonorAliases(broken)).rejects.toThrow('config table unreadable');
    expect(await remotePrivacyRelaxed(broken)).toBe(false);
  });

  test('fail_closed config-read error resets a previously opted-out engine back to honoring aliases', async () => {
    await engine.setConfig(HONOR_ALIASES_KEY, 'false');
    expect(await readHonorAliases(engine)).toBe(false);
    const broken = brokenConfigEngine();
    expect(await readHonorAliases(broken, { onError: 'fail_closed' })).toBe(true);
    expect(await remotePrivacyRelaxed(broken)).toBe(false);
    expect(privatePagesFilterFragment('p')).toContain('confidentiality');
  });

  test('privacyLabelIgnoredCheck and derivedVisibilityCheck report unknown instead of silently assuming honor_aliases=true', async () => {
    await seedPage('notes/alias-only', { access: 'private' });
    const broken = brokenConfigEngine();

    const privacy = await privacyLabelIgnoredCheck(broken);
    expect(privacy.status).toBe('warn');
    expect(privacy.fix_unavailable_reason).toBe('check_errored');
    expect(privacy.details?.health).toBe('unknown');
    expect(privacy.details?.count).toBe('unknown');

    const derived = await derivedVisibilityCheck(broken);
    expect(derived.status).toBe('warn');
    expect(derived.details?.health).toBe('unknown');
  });
});

describe('4. thin-client handoff suggests the requested flag instead of --tier ops', () => {
  let out = '';
  const restore: Array<() => void> = [];
  const config = (): GBrainConfig =>
    ({
      engine: 'postgres',
      remote_mcp: {
        issuer_url: 'http://127.0.0.1:1',
        mcp_url: 'http://127.0.0.1:1/mcp',
        oauth_client_id: 'client-example',
        oauth_client_secret: 'secret-example',
      },
    }) as GBrainConfig;

  beforeEach(() => {
    out = '';
    _resetCliExitVerdictForTests();
    const so = process.stdout.write.bind(process.stdout);
    const se = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((s: string) => { out += s; return true; }) as typeof process.stdout.write;
    process.stderr.write = ((s: string) => { out += s; return true; }) as typeof process.stderr.write;
    restore.push(() => {
      process.stdout.write = so;
      process.stderr.write = se;
    });
  });

  afterEach(() => {
    while (restore.length) restore.pop()!();
    _resetCliExitVerdictForTests();
  });

  test('--priority p0 handoff suggests gbrain doctor --priority p0 --json (not --tier ops)', async () => {
    await runScopedRemoteDoctor(config(), { priority: 'p0', only: null, json: true, label: '--priority p0' });
    expect(currentExitCode()).not.toBe(0);
    const parsed = JSON.parse(out);
    expect(parsed.code).toBe('doctor_tier_unavailable');
    expect(parsed.suggestion).toContain('gbrain doctor --priority p0 --json');
    expect(parsed.suggestion).not.toContain('--tier ops');
    expect(parsed.fix?.argv).toEqual(['gbrain', 'doctor', '--priority', 'p0', '--json']);
  });

  test('--tier quick --priority hygiene handoff carries both flags (not --tier ops)', async () => {
    await runScopedRemoteDoctor(config(), {
      priority: 'hygiene',
      tier: 'quick',
      only: null,
      json: true,
      label: '--tier quick --priority hygiene',
    });
    const parsed = JSON.parse(out);
    expect(parsed.code).toBe('doctor_tier_unavailable');
    expect(parsed.suggestion).toContain('--priority hygiene');
    expect(parsed.suggestion).toContain('--tier quick');
    expect(parsed.suggestion).not.toContain('--tier ops');
    expect(parsed.fix?.argv).toEqual(['gbrain', 'doctor', '--priority', 'hygiene', '--tier', 'quick', '--json']);
  });

  test('--tier deep handoff suggests --tier deep (not --tier ops)', async () => {
    await runScopedRemoteDoctor(config(), { tier: 'deep', only: null, json: true, label: '--tier deep' });
    const parsed = JSON.parse(out);
    expect(parsed.code).toBe('doctor_tier_unavailable');
    expect(parsed.suggestion).toContain('gbrain doctor --tier deep --json');
    expect(parsed.suggestion).not.toContain('--tier ops');
    expect(parsed.fix?.argv).toEqual(['gbrain', 'doctor', '--tier', 'deep', '--json']);
  });

  test('unknown --tier with shell metacharacters is refused with invalid_params and --only values are shell-quoted in suggestion', async () => {
    await runScopedRemoteDoctor(config(), { tier: 'ops; rm -rf /', only: null, json: true, label: '--tier ops; rm -rf /' });
    const invalid = JSON.parse(out);
    expect(invalid.code).toBe('invalid_params');

    out = '';
    await runScopedRemoteDoctor(config(), {
      priority: 'p0',
      only: new Set(['rls; id']),
      json: true,
      label: '--priority p0 --only rls; id',
    });
    const quoted = JSON.parse(out);
    expect(quoted.code).toBe('doctor_tier_unavailable');
    expect(quoted.suggestion).toContain("'rls; id'");
    expect(quoted.suggestion).not.toContain('--only rls; id');
  });
});

describe('5. hygiene Priority line surfaces failed/unknown connection', () => {
  test('surfaces P0 connection failure on --priority hygiene instead of hiding it', () => {
    const line = priorityLine(
      { p0_failures: 1, p0_warnings: 0, p0_unknown: 0, hygiene_failures: 0, hygiene_warnings: 0, hygiene_unknown: 0 },
      'hygiene',
    );
    expect(line).toContain('P0 1 failed');
    expect(line).toContain('connection');
    expect(line).not.toContain('hygiene only: 0 failed, 0 warning(s)');
  });

  test('surfaces P0 connection unknown on --priority hygiene while keeping clean hygiene-only line when P0 is 0', () => {
    const unknownConn = priorityLine(
      { p0_failures: 0, p0_warnings: 0, p0_unknown: 1, hygiene_failures: 0, hygiene_warnings: 2, hygiene_unknown: 0 },
      'hygiene',
    );
    expect(unknownConn).toContain('1 unknown');
    expect(unknownConn).toContain('connection');

    const cleanConn = priorityLine(
      { p0_failures: 0, p0_warnings: 0, p0_unknown: 0, hygiene_failures: 0, hygiene_warnings: 2, hygiene_unknown: 0 },
      'hygiene',
    );
    expect(cleanConn).toBe('Priority:      hygiene only: 0 failed, 2 warning(s) (--priority hygiene; the other checks did not run)');
  });
});

describe('6 & 8. doctor + put_page + sync/import alignment on readable_by, folder rules, honor_aliases off, and git sentence', () => {
  test('repo-less brain skips readable_by and folder-ruled pages consistently across doctor, put_page, and sync/import', async () => {
    await addFolderRule('default', 'secret/');
    await seedPage('notes/with-readers', { access: 'personal', readable_by: ['member:alice-example'] });
    await seedPage('secret/under-rule', { access: 'personal' });

    const doctor = await privacyLabelIgnoredCheck(engine);
    expect(doctor.status).toBe('ok');
    expect(doctor.details?.pages).toBe(0);

    const syncNotice = await ignoredPrivacyLabelRunNotice(
      engine,
      'default',
      { slugs: ['notes/with-readers', 'secret/under-rule'] },
      'sync',
    );
    expect(syncNotice).toBeNull();

    const seenTimeoutOpts: Array<unknown> = [];
    const trackedEngine = new Proxy(engine, {
      get(target, key) {
        if (key === 'isFolderRestricted') {
          return (s: string, slug: string, opts?: { timeoutMs?: number }) => {
            seenTimeoutOpts.push(opts);
            return target.isFolderRestricted(s, slug, opts);
          };
        }
        const v = Reflect.get(target, key, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as BrainEngine;

    const putNotices: unknown[] = [];
    const ctx = { engine: trackedEngine, emitNotice: (n: unknown) => { putNotices.push(n); } };
    await withIgnoredPrivacyLabelNotice(
      ctx,
      'default',
      { slug: 'notes/with-readers', content: '---\naccess: personal\nreadable_by: [member:alice-example]\n---\nhi' },
      { slug: 'notes/with-readers', status: 'created_or_updated' },
    );
    await withIgnoredPrivacyLabelNotice(
      ctx,
      'default',
      { slug: 'secret/under-rule', content: '---\naccess: personal\n---\nhi' },
      { slug: 'secret/under-rule', status: 'created_or_updated' },
    );
    expect(putNotices).toEqual([]);
    expect(seenTimeoutOpts).toEqual([{ timeoutMs: NOTICE_READ_TIMEOUT_MS }, { timeoutMs: NOTICE_READ_TIMEOUT_MS }]);
  });

  test('git-backed canonical source still warns on git exposure for readable_by/folder-ruled pages with unrecognized labels, while suppressing recognized aliases', async () => {
    await engine.executeRaw(`UPDATE sources SET local_path = '/tmp/brain-example', config = '{"canonical":"git"}'::jsonb WHERE id = 'default'`);
    await addFolderRule('default', 'secret/');
    await seedPage('notes/with-readers', { access: 'personal', readable_by: ['member:alice-example'] });
    await seedPage('secret/under-rule', { access: 'personal' });

    const doctor = await privacyLabelIgnoredCheck(engine);
    expect(doctor.status).toBe('warn');
    expect(doctor.details?.restricted_git_pages).toBe(2);
    expect(doctor.message).toContain('readable_by or a folder rule limits remote callers');
    expect(doctor.message).toContain('does not keep them out of git');

    const putNotices: Array<{ why: string }> = [];
    const ctx = { engine, emitNotice: (n: unknown) => { putNotices.push(n as never); } };
    await withIgnoredPrivacyLabelNotice(
      ctx,
      'default',
      { slug: 'notes/with-readers', content: '---\naccess: personal\nreadable_by: [member:alice-example]\n---\nhi' },
      { slug: 'notes/with-readers', status: 'created_or_updated' },
    );
    expect(putNotices).toHaveLength(1);
    expect(putNotices[0]!.why).toContain('readable_by or a folder rule limits remote callers');
    expect(putNotices[0]!.why).toContain('does not keep it out of git');

    await engine.setConfig(HONOR_ALIASES_KEY, 'false');
    await seedPage('notes/alias-readers', { access: 'private', readable_by: ['member:alice-example'] });
    const aliasNotices: unknown[] = [];
    await withIgnoredPrivacyLabelNotice(
      { engine, emitNotice: (n) => { aliasNotices.push(n); } },
      'default',
      { slug: 'notes/alias-readers', content: '---\naccess: private\nreadable_by: [member:alice-example]\n---\nhi' },
      { slug: 'notes/alias-readers', status: 'created_or_updated' },
    );
    expect(aliasNotices).toEqual([]);
  });

  for (const mode of ['repo-less', 'non-canonical-git', 'canonical-git'] as const) {
    test(`visibility.honor_aliases off aligns doctor, put_page, sync/import notices and git sentence (${mode})`, async () => {
      if (mode === 'non-canonical-git') {
        await engine.setConfig('sync.repo_path', '/tmp/brain-example');
      } else if (mode === 'canonical-git') {
        await engine.executeRaw(`UPDATE sources SET local_path = '/tmp/brain-example', config = '{"canonical":"git"}'::jsonb WHERE id = 'default'`);
      }
      await engine.setConfig(HONOR_ALIASES_KEY, 'false');
      await seedPage('notes/alias-only', { access: 'private' });

      const doctor = await privacyLabelIgnoredCheck(engine);
      expect(doctor.status).toBe('warn');
      expect(doctor.message).toContain('access: "private"');
      expect(doctor.message).toContain('visibility.honor_aliases is off');

      const syncNotice = await ignoredPrivacyLabelRunNotice(engine, 'default', { slugs: ['notes/alias-only'] }, 'sync');
      expect(syncNotice).not.toBeNull();
      expect(syncNotice!.why).toContain('access: "private"');
      expect(syncNotice!.why).toContain('visibility.honor_aliases is off');

      const putNotices: Array<{ why: string; user_message?: string; fix?: { why?: string } }> = [];
      await withIgnoredPrivacyLabelNotice(
        { engine, emitNotice: (n) => { putNotices.push(n as never); } },
        'default',
        { slug: 'notes/alias-only', content: '---\naccess: private\n---\nhi' },
        { slug: 'notes/alias-only', status: 'created_or_updated' },
      );
      expect(putNotices).toHaveLength(1);
      expect(putNotices[0]!.why).toContain('access: "private"');
      expect(putNotices[0]!.why).toContain('visibility.honor_aliases is off');

      if (mode === 'repo-less') {
        expect(doctor.message).not.toContain('git');
        expect(doctor.details?.git).toBe(false);
        expect(syncNotice!.why).not.toContain('git');
        expect(syncNotice!.user_message ?? '').not.toContain('git');
        expect(putNotices[0]!.why).not.toContain('git');
        expect(putNotices[0]!.user_message ?? '').not.toContain('git');
        expect(putNotices[0]!.fix?.why ?? '').not.toContain('git');
      } else if (mode === 'non-canonical-git') {
        expect(doctor.details?.git).toBe(true);
        expect(doctor.details?.canonical_git).toBe(false);
        expect(doctor.message).toContain('does not keep them out of git');
        expect(doctor.message).not.toContain('still stay out of git');
        expect(syncNotice!.why).toContain('does not keep them out of git');
        expect(putNotices[0]!.why).toContain('does not keep it out of git');
      } else {
        expect(doctor.details?.git).toBe(true);
        expect(doctor.details?.canonical_git).toBe(true);
        expect(doctor.message).toContain('recognized alias values still stay out of git on canonical-git sources');
        expect(doctor.message).not.toContain('does not keep them out of git');
        expect(syncNotice!.why).not.toContain('does not keep them out of git');
        expect(syncNotice!.user_message ?? '').not.toContain('pushed to git');
        expect(putNotices[0]!.why).not.toContain('does not keep it out of git');
        expect(putNotices[0]!.user_message ?? '').not.toContain('pushed to git');
      }
    });
  }

  test('canonical-git with honor_aliases off and mixed alias + unrecognized labels distinguishes git placement accurately', async () => {
    await engine.executeRaw(`UPDATE sources SET local_path = '/tmp/brain-example', config = '{"canonical":"git"}'::jsonb WHERE id = 'default'`);
    await engine.setConfig(HONOR_ALIASES_KEY, 'false');
    await seedPage('notes/alias-only', { access: 'private' });
    await seedPage('notes/unrec', { access: 'personal' });

    const doctor = await privacyLabelIgnoredCheck(engine);
    expect(doctor.status).toBe('warn');
    expect(doctor.message).toContain('unrecognized values do not keep them out of git');
    expect(doctor.message).toContain('recognized alias values still stay out of git on canonical-git sources');
  });

  test('double-encoded JSON string in sources.config matches writer getSourceStrictness (non-canonical repo, never suppresses git warnings)', async () => {
    await engine.executeRaw(`UPDATE sources SET config = to_jsonb('{"canonical":"git"}'::text) WHERE id = 'default'`);
    expect(await engine.getSourceStrictness('default')).toBe(false);
    await engine.setConfig(HONOR_ALIASES_KEY, 'false');
    await seedPage('notes/personal-plan', { access: 'private' });
    const doctor = await privacyLabelIgnoredCheck(engine);
    expect(doctor.status).toBe('warn');
    expect(doctor.details?.git).toBe(true);
    expect(doctor.details?.canonical_git).toBe(false);
    expect(doctor.message).toContain('does not keep them out of git');

    // Restricted page with both recognized alias and unrecognized label still warns on put_page because writer strictness is false.
    const notices: unknown[] = [];
    await withIgnoredPrivacyLabelNotice(
      { engine, emitNotice: (n) => notices.push(n) },
      'default',
      {
        slug: 'notes/encoded-mixed',
        content: '---\naccess: private\nconfidentiality: personal\nreadable_by:\n  - member:alice-example\n---\nBody',
      },
      { status: 'pending' },
    );
    expect(notices).toHaveLength(1);
  });

  test('mixed git-backed + repo-less brain: restricted pages on a repo-less source stay ok (no false git warning)', async () => {
    await engine.executeRaw(`UPDATE sources SET local_path = '/tmp/brain-example', config = '{"canonical":"git"}'::jsonb WHERE id = 'default'`);
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('dbonly', 'dbonly', '{}'::jsonb)`);
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, content_hash, created_at, updated_at)
       VALUES ('notes/dbonly-shared', 'dbonly', 'note', 'dbonly-shared', 'body', $1::jsonb, 'h-dbonly', now(), now())`,
      [JSON.stringify({ access: 'personal', readable_by: ['member:alice-example'] })],
    );
    const doctor = await privacyLabelIgnoredCheck(engine);
    expect(doctor.status).toBe('ok');
    expect(doctor.details?.pages).toBe(0);
  });

  test('mixed git-backed canonical + unrestricted and restricted pages do not double-count or duplicate values', async () => {
    await engine.executeRaw(`UPDATE sources SET local_path = '/tmp/brain-example', config = '{"canonical":"git"}'::jsonb WHERE id = 'default'`);
    await seedPage('notes/open-personal', { access: 'personal' });
    await seedPage('notes/restricted-personal', { access: 'personal', readable_by: ['member:alice-example'] });
    const doctor = await privacyLabelIgnoredCheck(engine);
    expect(doctor.status).toBe('warn');
    expect(doctor.details?.pages).toBe(2);
    expect(doctor.details?.restricted_git_pages).toBe(1);
    expect(doctor.details?.value_count).toBe(1);
    expect(doctor.message).toContain('1 page(s) carry');
    expect(doctor.message).toContain('1 additional page(s) have readable_by or a folder rule');
  });

  test('git-backed candidate scan that exhausts budget after finding main warn preserves warn instead of check_errored', async () => {
    await engine.executeRaw(`UPDATE sources SET local_path = '/tmp/brain-example', config = '{"canonical":"git"}'::jsonb WHERE id = 'default'`);
    await seedPage('notes/open-secret', { access: 'topsecret' });
    // Budget 0ms is already expired when the restricted arm starts; the found main warning must be kept.
    const doctor = await privacyLabelIgnoredCheck(engine, undefined, { statementMs: 0 });
    expect(doctor.status).toBe('warn');
    expect(doctor.fix_unavailable_reason).toBeUndefined();
    expect(doctor.message).toContain('access: "topsecret"');
  });

  test('non-timeout SQL error during candidate scan surfaces check_errored rather than masking as deadline', async () => {
    for (let i = 0; i < 6; i++) await seedPage(`notes/team-${i}`, { access: 'team-only' });
    let calls = 0;
    const failingCandidateEngine = new Proxy(engine, {
      get(target, key) {
        if (key === 'executeRaw') {
          return async (sql: string, params?: unknown[], opts?: Parameters<typeof target.executeRaw>[2]) => {
            calls++;
            if (calls === 2 && sql.includes('~*')) throw new Error('permission denied for table pages');
            return target.executeRaw(sql, params, opts);
          };
        }
        const v = Reflect.get(target, key, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as BrainEngine;
    const doctor = await privacyLabelIgnoredCheck(failingCandidateEngine, undefined, { scanCap: 2 });
    expect(doctor.status).toBe('warn');
    expect(doctor.fix_unavailable_reason).toBe('check_errored');
    expect(doctor.message).toContain('permission denied for table pages');
  });

  test('repo-less brain with >50 DB-only sources still reports git=false and omits the git sentence', async () => {
    for (let i = 0; i < 55; i++) {
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{}'::jsonb)`, [`src-repoless-${i}`]);
    }
    await seedPage('notes/personal-plan', { access: 'personal' });
    const doctor = await privacyLabelIgnoredCheck(engine);
    expect(doctor.status).toBe('warn');
    expect(doctor.details?.git).toBe(false);
    expect(doctor.message).not.toContain('git');
  });
});

describe('7. large brains (>scanCap or >CLASSIFY_ROWS) resolve to real pass/warn instead of permanent p0_unknown', () => {
  test('more than scanCap non-private labelled pages resolves to ok/info (not bounded unknown)', async () => {
    for (let i = 0; i < 25; i++) {
      await seedPage(`notes/team-${i}`, { access: 'team-only' });
    }
    const check = await privacyLabelIgnoredCheck(engine, undefined, { scanCap: 10 });
    expect(check.status).toBe('ok');
    expect(check.severity).toBe('info');
    expect(check.details?.truncated).toBe(true);
    expect(check.details?.scan_cap).toBe(10);
    expect(check.details?.health).toBeUndefined();
  });

  test('a private-sounding page beyond scanCap is still found and warned with a list fix', async () => {
    for (let i = 0; i < 25; i++) {
      await seedPage(`notes/team-${i}`, { access: 'team-only' });
    }
    await seedPage('notes/buried-secret', { access: 'topsecret' });
    const check = await privacyLabelIgnoredCheck(engine, undefined, { scanCap: 10 });
    expect(check.status).toBe('warn');
    expect(check.details?.truncated).toBe(true);
    expect(check.details?.scan_cap).toBe(10);
    expect(check.details?.health).toBeUndefined();
    expect(check.message).toContain('access: "topsecret"');
    expect((check.fix as { argv: string[] } | undefined)?.argv).toEqual(['gbrain', 'list', '--where', 'access=topsecret', '--json']);
  });

  test('past CLASSIFY_ROWS distinct non-private values with no private stems resolves to ok/info', async () => {
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, content_hash, created_at, updated_at)
       SELECT 'notes/t-' || g, 'default', 'note', 'notes/t-' || g, '', jsonb_build_object('access', 'team-' || g), 'h' || g, now(), now()
       FROM generate_series(0, $1::int) AS g`,
      [CLASSIFY_ROWS],
    );
    const check = await privacyLabelIgnoredCheck(engine);
    expect(check.status).toBe('ok');
    expect(check.severity).toBe('info');
    expect(check.details?.health).toBeUndefined();
  });

  test('past CLASSIFY_ROWS distinct candidate values matching private stems (all negated) stays fail-safe bounded unknown', async () => {
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, content_hash, created_at, updated_at)
       SELECT 'notes/u-' || g, 'default', 'note', 'notes/u-' || g, '', jsonb_build_object('access', 'unrestricted-' || g), 'h' || g, now(), now()
       FROM generate_series(0, $1::int) AS g`,
      [CLASSIFY_ROWS],
    );
    const check = await privacyLabelIgnoredCheck(engine);
    expect(check.status).toBe('warn');
    expect([check.details?.health, check.details?.reason, check.details?.bound]).toEqual(['unknown', 'bound', 'classify_cap']);
  });

  test('Unicode NBSP in "do\u00a0not\u00a0share" past scanCap still matches SQL candidate regex and warns', async () => {
    for (let i = 0; i < 10; i++) {
      await seedPage(`notes/team-${i}`, { access: 'team-only' });
    }
    await seedPage('notes/nbsp-secret', { access: 'do\u00a0not\u00a0share' });
    const wide = await privacyLabelIgnoredCheck(engine, undefined, { scanCap: 20 });
    const capped = await privacyLabelIgnoredCheck(engine, undefined, { scanCap: 1 });
    expect(wide.status).toBe('warn');
    expect(capped.status).toBe('warn');
    expect(capped.message).toContain('do\u00a0not\u00a0share');
  });

  test('keyset-batched candidate scan stops cleanly at wall-clock deadline with bounded unknown (PGLite-safe)', async () => {
    for (let i = 0; i < 12; i++) {
      await seedPage(`notes/team-${i}`, { access: 'team-only' });
    }
    const check = await privacyLabelIgnoredCheck(engine, undefined, {
      scanCap: 2,
      candidateBatchRows: 2,
      statementMs: 0,
    });
    expect(check.status).toBe('warn');
    expect([check.details?.health, check.details?.reason, check.details?.bound]).toEqual(['unknown', 'bound', 'deadline']);
  });
});

describe('9. top_issues rows carry priority', () => {
  test('rankIssues includes priority matching each check', () => {
    const ranked = rankIssues([
      { name: 'connection', status: 'fail', message: 'down' },
      { name: 'privacy_label_ignored', status: 'warn', message: 'personal label' },
      { name: 'orphan_ratio', status: 'warn', message: 'high orphan ratio' },
    ]);
    expect(ranked.find((i) => i.name === 'connection')?.priority).toBe('p0');
    expect(ranked.find((i) => i.name === 'privacy_label_ignored')?.priority).toBe('p0');
    expect(ranked.find((i) => i.name === 'orphan_ratio')?.priority).toBe('hygiene');
  });

  test('computeDoctorReport propagates reportedPriority (including doctor_last_known) onto top_issues[]', () => {
    const p0Report = computeDoctorReport([
      {
        name: 'doctor_last_known',
        status: 'warn',
        message: '2 check(s) not measured',
        details: { health: 'unknown', unknown_checks: ['rls', 'orphan_ratio'] },
      },
      { name: 'orphan_ratio', status: 'warn', message: 'orphans' },
    ]);
    expect(p0Report.top_issues?.find((i) => i.name === 'doctor_last_known')?.priority).toBe('p0');
    expect(p0Report.top_issues?.find((i) => i.name === 'orphan_ratio')?.priority).toBe('hygiene');

    const hygieneReport = computeDoctorReport([
      {
        name: 'doctor_last_known',
        status: 'warn',
        message: '1 check(s) not measured',
        details: { health: 'unknown', unknown_checks: ['orphan_ratio'] },
      },
    ]);
    expect(hygieneReport.top_issues?.find((i) => i.name === 'doctor_last_known')?.priority).toBe('hygiene');
  });
});

describe('Pass 3 surgical follow-ups (SQL 3-valued NULL, overflow-before-ok, bounded window, page-level alias, pending folder prefix)', () => {
  test('1. ordinary git checkout with default {} config (no canonical key) is NOT dropped from restricted git scan, and nested canonical:git in string config is not canonical-git', async () => {
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ('git-default-cfg', 'git-default-cfg', '/tmp/ordinary-repo', '{}'::jsonb)`,
    );
    await seedPage(
      'notes/default-cfg-restricted',
      { access: 'personal', readable_by: ['member:alice-example'] },
      { sourceId: 'git-default-cfg' },
    );
    const check = await privacyLabelIgnoredCheck(engine, ['git-default-cfg']);
    expect(check.status).toBe('warn');
    expect(check.details?.git).toBe(true);
    expect(check.details?.canonical_git).toBe(false);
    expect(check.details?.restricted_git_pages).toBe(1);
    expect(check.message).toContain('access: "personal"');

    // Double-encoded string config whose "canonical":"git" is nested (not top-level) stays non-canonical.
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ('git-nested-str', 'git-nested-str', '/tmp/nested-repo', $1::jsonb)`,
      [JSON.stringify(JSON.stringify({ nested: { canonical: 'git' } }))],
    );
    await seedPage(
      'notes/nested-str-restricted',
      { access: 'personal', readable_by: ['member:alice-example'] },
      { sourceId: 'git-nested-str' },
    );
    const nestedCheck = await privacyLabelIgnoredCheck(engine, ['git-nested-str']);
    expect(nestedCheck.status).toBe('warn');
    expect(nestedCheck.details?.git).toBe(true);
    expect(nestedCheck.details?.canonical_git).toBe(false);
  });

  test('2. unrestricted clean + restricted git arm timeout returns bounded unknown (not false ok)', async () => {
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ('git-timeout', 'git-timeout', '/tmp/timeout-repo', '{}'::jsonb)`,
    );
    const proxy = Object.create(engine) as BrainEngine;
    proxy.executeRaw = async <R = Record<string, unknown>>(sql: string, params?: unknown[], opts?: { timeoutMs?: number }): Promise<R[]> => {
      if (sql.includes("readable_by") && !sql.includes("NOT (p.frontmatter ? 'readable_by')")) {
        throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
      }
      return (engine as BrainEngine).executeRaw<R>(sql, params, opts);
    };
    const check = await privacyLabelIgnoredCheck(proxy, ['git-timeout']);
    expect(check.status).toBe('warn');
    expect([check.details?.health, check.details?.reason, check.details?.bound, check.details?.exact]).toEqual(['unknown', 'bound', 'deadline', false]);
    expect(check.details?.count).toBe('lower_bound');
    expect(check.details?.truncated).toBe(true);
    expect(check.message).not.toContain('0 page(s) carry');
  });

  test('3. keyset candidate scan bounds EXAMINED rows per batch (not matched rows) so non-matching pages stop at deadline in PGLite', async () => {
    for (let i = 0; i < 15; i++) {
      await seedPage(`notes/team-${i}`, { access: 'team-only' });
    }
    let candidateQueries = 0;
    const proxy = Object.create(engine) as BrainEngine;
    proxy.executeRaw = async <R = Record<string, unknown>>(sql: string, params?: unknown[], opts?: { timeoutMs?: number }): Promise<R[]> => {
      if (sql.includes('~*')) candidateQueries++;
      return (engine as BrainEngine).executeRaw<R>(sql, params, opts);
    };
    const check = await privacyLabelIgnoredCheck(proxy, undefined, {
      scanCap: 2,
      candidateBatchRows: 3,
      statementMs: 10_000,
    });
    expect(check.status).toBe('ok');
    // 15 rows examined in windows of 3 takes >=5 bounded batches (old match-limited query did 1 full-table scan).
    expect(candidateQueries).toBeGreaterThanOrEqual(5);

    // Scoped scan filters by source inside the window so unrelated sources don't consume candidate batches.
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('scoped-small', 'scoped-small', '{}'::jsonb)`);
    for (let i = 0; i < 3; i++) {
      await seedPage(`notes/scoped-${i}`, { access: 'team-only' }, { sourceId: 'scoped-small' });
    }
    let scopedQueries = 0;
    const scopedProxy = Object.create(engine) as BrainEngine;
    scopedProxy.executeRaw = async <R = Record<string, unknown>>(sql: string, params?: unknown[], opts?: { timeoutMs?: number }): Promise<R[]> => {
      if (sql.includes('~*')) scopedQueries++;
      return (engine as BrainEngine).executeRaw<R>(sql, params, opts);
    };
    const scopedRes = await privacyLabelIgnoredCheck(scopedProxy, ['scoped-small'], { scanCap: 1, candidateBatchRows: 3, statementMs: 10_000 });
    expect(scopedRes.status).toBe('ok');
    expect(scopedQueries).toBeLessThanOrEqual(2);

    // Proving wall-clock deadline actually interrupts mid-scan across non-matching batches:
    const realNow = Date.now;
    let fakeNow = 1_000_000;
    let deadlineBatches = 0;
    const deadlineProxy = Object.create(engine) as BrainEngine;
    deadlineProxy.executeRaw = async <R = Record<string, unknown>>(sql: string, params?: unknown[], opts?: { timeoutMs?: number }): Promise<R[]> => {
      if (sql.includes('~*')) {
        deadlineBatches++;
        if (deadlineBatches >= 2) fakeNow += 60_000;
      }
      return (engine as BrainEngine).executeRaw<R>(sql, params, opts);
    };
    Date.now = () => fakeNow;
    try {
      const stopped = await privacyLabelIgnoredCheck(deadlineProxy, undefined, {
        scanCap: 2,
        candidateBatchRows: 3,
        statementMs: 1_000,
      });
      expect(stopped.status).toBe('warn');
      expect([stopped.details?.health, stopped.details?.reason, stopped.details?.bound]).toEqual(['unknown', 'bound', 'deadline']);
      expect(deadlineBatches).toBe(2);
    } finally {
      Date.now = realNow;
    }
  });

  test('4. canonical:git with honor_aliases=false evaluates git eligibility per page (not per label) in put_page', async () => {
    await engine.setConfig(HONOR_ALIASES_KEY, 'false');
    await engine.executeRaw(
      `UPDATE sources SET local_path = '/tmp/canon-repo', config = '{"canonical":"git"}'::jsonb WHERE id = 'default'`,
    );

    // Restricted page carrying BOTH recognized alias (access: private) AND unrecognized label (confidentiality: personal):
    // strictPageClass keeps the whole page database-only, so put_page must emit NO git-exposure notice.
    const restrictedNotices: unknown[] = [];
    await withIgnoredPrivacyLabelNotice(
      { engine, emitNotice: (n) => restrictedNotices.push(n) },
      'default',
      {
        slug: 'notes/mixed-restricted',
        content: '---\naccess: private\nconfidentiality: personal\nreadable_by:\n  - member:alice-example\n---\nBody',
      },
      { status: 'pending' },
    );
    expect(restrictedNotices).toHaveLength(0);

    // Unrestricted page carrying the same pair: remote readers CAN read it (aliases off),
    // so emit the remote-read notice WITHOUT falsely claiming it can be pushed to git.
    const openNotices: Array<{ why: string; user_message: string; fix?: { why?: string } }> = [];
    await withIgnoredPrivacyLabelNotice(
      { engine, emitNotice: (n) => openNotices.push(n as { why: string; user_message: string; fix?: { why?: string } }) },
      'default',
      {
        slug: 'notes/mixed-open',
        content: '---\naccess: private\nconfidentiality: personal\n---\nBody',
      },
      { status: 'pending' },
    );
    expect(openNotices).toHaveLength(1);
    expect(openNotices[0]!.user_message).not.toContain('pushed to git');
    expect(openNotices[0]!.why).not.toContain('can be committed and pushed to the brain\'s git remote');
    expect(openNotices[0]!.why).toContain('keeps recognized alias values out of git');
  });

  test('5. pending folder prefix (folder_rule_ids NULL) matches put_page and remote reads in doctor and bulk read', async () => {
    await engine.executeRaw(`INSERT INTO access_policy_state (source_id) VALUES ('default') ON CONFLICT (source_id) DO NOTHING`);
    await engine.executeRaw(
      `INSERT INTO access_pending_coverage (source_id, prefix, reason, revision) VALUES ('default', 'pending-sec/', 'pending', 1)`,
    );
    await seedPage('pending-sec/plan', { access: 'personal' });

    // Repo-less brain: pending prefix hides page from remote readers and there is no git checkout -> clean ok + excluded from bulk read.
    const repolessDoctor = await privacyLabelIgnoredCheck(engine);
    expect(repolessDoctor.status).toBe('ok');
    const bulkRows = await engine.readIgnoredPrivacyLabelPages('default', { slugs: ['pending-sec/plan'] });
    expect(bulkRows).toHaveLength(0);

    // Git-backed brain: same pending prefix page is restricted for remote readers -> git-only warning (restricted_git_pages: 1).
    await engine.executeRaw(
      `UPDATE sources SET local_path = '/tmp/git-pending', config = '{}'::jsonb WHERE id = 'default'`,
    );
    const gitDoctor = await privacyLabelIgnoredCheck(engine);
    expect(gitDoctor.status).toBe('warn');
    expect(gitDoctor.details?.restricted_git_pages).toBe(1);
    expect(gitDoctor.message).toContain('readable_by or a folder rule limits remote callers');
  });

  test('6. put_page preserves advisory privacy notice with cautious wording when isFolderRestricted times out', async () => {
    const notices: Array<{ user_message: string }> = [];
    const proxy = Object.create(engine) as BrainEngine;
    proxy.isFolderRestricted = async () => {
      throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    };
    await withIgnoredPrivacyLabelNotice(
      { engine: proxy, emitNotice: (n) => notices.push(n as { user_message: string }) },
      'default',
      { slug: 'notes/folder-timeout', content: '---\naccess: personal\n---\nBody' },
      { status: 'pending' },
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]!.user_message).toContain('may be readable over MCP (unless a folder rule limits it)');
  });

  test('7. privacyClass propagates getConfig read error fail-closed instead of using a stale cached alias opt-out', async () => {
    await engine.setConfig(HONOR_ALIASES_KEY, 'false');
    await readHonorAliases(engine);
    const proxy = Object.create(engine) as BrainEngine;
    proxy.getConfig = async () => {
      throw new Error('db_config_unavailable');
    };
    await expect(
      privacyClass(proxy, 'default', { slug: 'notes/fail-closed', type: 'note', frontmatter: { access: 'private' } }),
    ).rejects.toThrow('db_config_unavailable');
  });
});
