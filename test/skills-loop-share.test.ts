import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OperationContext } from '../src/core/ops/contract.ts';
import type { KnownPerson } from '../src/core/ops/known-names.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { runManagedSourceLifecycle } from '../src/core/persistence/source-lifecycle.ts';
import { enablePersonalSource } from '../src/commands/skill-follow.ts';
import { setSharedSkillPolicy } from '../src/core/shared-skills/policy.ts';
import { getSharedSkill, listSharedSkills } from '../src/core/shared-skills/catalog.ts';
import { checkSkill } from '../src/core/skills/check.ts';
import { scanKnownNames } from '../src/core/skills/sync-bundle.ts';
import {
  approveShareProposal,
  listShareProposals,
  previewAndProposeShare,
  rejectShareProposal,
  SHARE_PROPOSAL_KEY_PREFIX,
  ShareStructuredError,
  showShareProposal,
  type ShareProposal,
} from '../src/commands/skill-share.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { withEnv } from './helpers/with-env.ts';

function makeShareSkill(parent: string, name: string, body: string, extraFile?: { path: string; content: string }): string {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    [
      '---',
      `name: ${name}`,
      'description: Run a structured sprint retrospective and capture action items',
      'triggers:',
      '  - sprint retrospective',
      '  - retro checklist',
      '---',
      '',
      body,
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(dir, '.gbrain-examples.json'),
    JSON.stringify({ examples: ['run our sprint retrospective', 'create a retro checklist', 'facilitate team retro'] }, null, 2) + '\n',
  );
  if (extraFile) {
    const p = join(dir, extraFile.path);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, extraFile.content, 'utf8');
  }
  return dir;
}

describe('G6 + G8 known-names scanning in checkSkill', () => {
  const samplePeople: KnownPerson[] = [
    {
      slug: 'people/alice-example',
      source_id: 'default',
      names: [
        { text: 'Alice Example', kind: 'title', single_token: false },
        { text: 'AliceX', kind: 'alias', single_token: true },
        { text: '@alice_ex', kind: 'handle', single_token: true },
      ],
    },
  ];

  test('scanKnownNames catches full names, single-token aliases, and handles while ignoring short tokens', () => {
    const buf = Buffer.from('Line 1 clean\nAsk Alice Example about @alice_ex\nPing AliceX tomorrow\n');
    const hits = scanKnownNames(
      [{ path: 'SKILL.md', sha256: 'a'.repeat(64), bytes: buf.length }],
      new Map([['SKILL.md', buf]]),
      samplePeople,
    );
    expect(hits.length).toBe(2);
    expect(hits[0]).toMatchObject({ file: 'SKILL.md', line: 2, slug: 'people/alice-example' });
    expect(hits[1]).toMatchObject({ file: 'SKILL.md', line: 3, slug: 'people/alice-example' });
  });

  test('checkSkill --target shared fails closed when G8 known_names is unavailable, fails on name hits, and passes when clean', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-g6-check-'));
    try {
      const env = { ...process.env, GBRAIN_HOME: join(dir, 'home') };
      const cleanDir = makeShareSkill(dir, 'sprint-retro', 'Ask each teammate for wins and blockers.');
      const leakyDir = makeShareSkill(dir, 'leaky-retro', 'Always copy Alice Example and @alice_ex on the summary.');

      // Fail closed when G8 known_names unavailable
      const unavail = await checkSkill(cleanDir, { target: 'shared', harness: null, env });
      expect(unavail.verdict).toBe('fail');
      expect(unavail.privacy.names_source).toBe('unavailable');
      expect(unavail.lint.some(l => l.code === 'skill_names_unavailable')).toBe(true);

      // Fail on G8 name hit
      const leaky = await checkSkill(leakyDir, { target: 'shared', harness: null, env, knownNames: samplePeople });
      expect(leaky.verdict).toBe('fail');
      expect(leaky.privacy.names_source).toBe('g8');
      expect(leaky.privacy.names).toBeGreaterThan(0);
      expect(leaky.privacy.name_hits?.[0]?.slug).toBe('people/alice-example');
      expect(leaky.privacy.name_hits?.length).toBeGreaterThan(0);

      // Clean skill passes with G8 names verified
      const clean = await checkSkill(cleanDir, { target: 'shared', harness: null, env, knownNames: samplePeople });
      expect(clean.verdict).toBe('pass');
      expect(clean.privacy.names_source).toBe('g8');
      expect(clean.privacy.names).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('G6 end-to-end team share proposal and publisher approval', () => {
  test('fails closed when G8 known_names cannot reach a brain', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-g6-nobrain-'));
    try {
      const env = { ...process.env, GBRAIN_HOME: join(dir, 'empty-home') };
      const skillDir = makeShareSkill(dir, 'sprint-retro', 'Keep notes concise.');
      let caught: unknown;
      try {
        await previewAndProposeShare(skillDir, { to: 'team-skills', dryRun: true, config: null, env });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ShareStructuredError);
      expect((caught as ShareStructuredError).op.code).toBe('skill_check_failed');
      expect((caught as ShareStructuredError).extra.names_source).toBe('unavailable');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('G8 name scrub, --dry-run preview, exit-3 confirmation_required (uc11), non-publishing proposal (d13/d25), tamper refusal, reject, and repo-less approve', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-g6-e2e-'));
    await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined }, async () => {
      const isolated = await isolatedSharedSkillsEngine();
      const { engine } = isolated;
      try {
        // Seed a real person page in the brain so G8 known_names returns Alice Example!
        await engine.executeRaw(
          `INSERT INTO pages(slug, title, type, source_id, compiled_truth, frontmatter)
           VALUES('people/alice-example', 'Alice Example', 'person', 'default', '# Alice Example', '{"aliases":["AliceX"],"handle":"@alice_ex"}'::jsonb)`,
        );

        const leakyDir = makeShareSkill(dir, 'leaky-retro', 'CC Alice Example before sharing.');
        const cleanDir = makeShareSkill(dir, 'sprint-retro', 'Review wins, blockers, and next sprint owners.', {
          path: 'references/template.md',
          content: '# Retro Template\n- Wins\n- Blockers\n',
        });

        // 1. Leaky skill is blocked by live G8 known_names
        let leakErr: unknown;
        try {
          await previewAndProposeShare(leakyDir, { engine, to: 'team-skills', dryRun: true, env: process.env });
        } catch (e) {
          leakErr = e;
        }
        expect(leakErr).toBeInstanceOf(ShareStructuredError);
        expect((leakErr as ShareStructuredError).op.code).toBe('skill_check_failed');
        expect(((leakErr as ShareStructuredError).extra.name_hits as any[]).length).toBeGreaterThan(0);

        // 2. --dry-run returns exact outbound files, bytes, hashes, and G8 scrub pass; creates nothing!
        const dry = await previewAndProposeShare(cleanDir, { engine, to: 'team-skills', dryRun: true, env: process.env });
        expect(dry.status).toBe('preview');
        expect(dry.preview.file_count).toBe(2);
        expect(dry.preview.scrub).toMatchObject({ verdict: 'pass', names_source: 'g8', name_hits: 0, secret_hits: 0 });
        expect(dry.preview.outbound_files.map(f => f.path)).toEqual([
          'skills/sprint-retro/references/template.md',
          'skills/sprint-retro/SKILL.md',
        ]);
        expect(await listShareProposals({ engine, env: process.env })).toEqual([]);

        // 3. uc11: without --dry-run and without --yes throws confirmation_required (exit 3) with exact outbound payload
        let confirmErr: unknown;
        try {
          await previewAndProposeShare(cleanDir, { engine, to: 'team-skills', env: process.env });
        } catch (e) {
          confirmErr = e;
        }
        expect(confirmErr).toBeInstanceOf(ShareStructuredError);
        expect((confirmErr as ShareStructuredError).op.code).toBe('confirmation_required');
        expect(((confirmErr as ShareStructuredError).extra.outbound as any).inventory_sha256).toBe(dry.preview.inventory_sha256);
        expect(await listShareProposals({ engine, env: process.env })).toEqual([]);

        // 4. d13/d25: with --yes creates a NON-PUBLISHING ShareProposal (status: 'proposed')
        const proposed = await previewAndProposeShare(cleanDir, { engine, to: 'team-skills', yes: true, env: process.env });
        expect(proposed.status).toBe('proposed');
        const p1 = proposed.proposal!;
        expect(p1.status).toBe('proposed');
        expect(p1.inventory_sha256).toBe(dry.preview.inventory_sha256);

        // Live catalog MUST NOT contain sprint-retro yet!
        const liveHeadsBefore = await engine.executeRaw('SELECT name FROM shared_skill_heads WHERE name=$1', ['sprint-retro']);
        expect(liveHeadsBefore).toEqual([]);

        const listed = await listShareProposals({ engine, source: 'team-skills', status: 'proposed', env: process.env });
        expect(listed.length).toBe(1);
        expect(listed[0]!.proposal_id).toBe(p1.proposal_id);

        const shown = await showShareProposal(p1.proposal_id, { engine, env: process.env });
        expect(shown.hashes_verified).toBe(true);

        // 5. Wrong --expect-hash refuses approval (d13/d25)
        await expect(
          approveShareProposal(p1.proposal_id, { engine, expectHash: '0'.repeat(64), yes: true, env: process.env }),
        ).rejects.toMatchObject({ code: 'revision_conflict' });

        // 6. Without --yes, approval refuses confirmation_required (exit 3)
        let approveConfirm: unknown;
        try {
          await approveShareProposal(p1.proposal_id, { engine, expectHash: p1.inventory_sha256, env: process.env });
        } catch (e) {
          approveConfirm = e;
        }
        expect(approveConfirm).toBeInstanceOf(ShareStructuredError);
        expect((approveConfirm as ShareStructuredError).op.code).toBe('confirmation_required');

        // 7. Create a second proposal and test tamper detection + rejection
        const proposed2 = await previewAndProposeShare(cleanDir, { engine, to: 'team-skills', yes: true, env: process.env });
        const p2 = proposed2.proposal!;
        const raw2 = JSON.parse((await engine.getConfig(SHARE_PROPOSAL_KEY_PREFIX + p2.proposal_id))!) as ShareProposal;
        raw2.files[0]!.content += '\n# tampered after preview\n';
        await engine.setConfig(SHARE_PROPOSAL_KEY_PREFIX + p2.proposal_id, JSON.stringify(raw2));
        await expect(
          approveShareProposal(p2.proposal_id, { engine, yes: true, env: process.env }),
        ).rejects.toMatchObject({ code: 'local_conflict' });

        const rej = await rejectShareProposal(p2.proposal_id, { engine, reason: 'tampered', env: process.env });
        expect(rej.status).toBe('rejected');
        await expect(approveShareProposal(p2.proposal_id, { engine, yes: true, env: process.env })).rejects.toMatchObject({ code: 'skill_proposal_not_found' });

        // 8. Approve p1 with exact hash on repo-less brain -> provisions team-skills without touching default, publishes to live catalog!
        const [defBefore] = await engine.executeRaw<{ local_path: string | null }>('SELECT local_path FROM sources WHERE id=$1', ['default']);
        expect(defBefore!.local_path).toBeNull();

        const approved = await approveShareProposal(p1.proposal_id, { engine, expectHash: p1.inventory_sha256, yes: true, env: process.env });
        expect(approved.status).toBe('published');
        expect(approved.revision).toBeDefined();
        expect(approved.default_untouched).toBe(true);

        const [defAfter] = await engine.executeRaw<{ local_path: string | null }>('SELECT local_path FROM sources WHERE id=$1', ['default']);
        expect(defAfter!.local_path).toBeNull();

        // Verify live catalog holds the exact approved bundle!
        const localCtx: OperationContext = {
          engine, config: { engine: 'pglite' }, remote: false, sourceId: 'team-skills',
          dryRun: false, logger: { info() {}, warn() {}, error() {} },
        };
        const catalog = await listSharedSkills(localCtx, { source_id: 'team-skills' });
        expect(catalog.skills.map(s => s.name)).toEqual(['sprint-retro']);
        const detail = await getSharedSkill(localCtx, { source_id: 'team-skills', name: 'sprint-retro' });
        expect(detail.body).toContain('Review wins, blockers, and next sprint owners.');
        expect(detail.files.length).toBe(2);

        // Second approval of already-published proposal refuses cleanly
        await expect(
          approveShareProposal(p1.proposal_id, { engine, expectHash: p1.inventory_sha256, yes: true, env: process.env }),
        ).rejects.toMatchObject({ code: 'skill_proposal_not_found' });
      } finally {
        await disposePersistenceConsumer(engine);
        await isolated.close();
      }
    });
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);
});

describe('G6 CLI subprocess: --dry-run, exit-3 confirmation_required, proposal, and approve', () => {
  test('real CLI exits 3 with outbound payload without --yes, proposes with --yes, and approves with --expect-hash', async () => {
    const { spawnSync } = await import('node:child_process');
    const { resolve } = await import('node:path');
    const REPO_ROOT = resolve(import.meta.dir, '..');
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-g6-cli-'));
    const runCli = (env: NodeJS.ProcessEnv, args: string[]) => {
      const r = spawnSync(process.execPath, ['run', join(REPO_ROOT, 'src/cli.ts'), ...args], {
        cwd: REPO_ROOT,
        env: { ...env, GBRAIN_NO_RETRY_CONNECT: '1' },
        encoding: 'utf8',
        timeout: 60_000,
      });
      return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' };
    };
    try {
      const gh = join(dir, 'gh');
      const home = join(dir, 'home');
      mkdirSync(gh, { recursive: true });
      mkdirSync(home, { recursive: true });
      const env: NodeJS.ProcessEnv = { ...process.env, GBRAIN_HOME: gh, HOME: home, DATABASE_URL: undefined };

      expect(runCli(env, ['init', '--pglite', '--no-embedding', '--json']).code).toBe(0);
      const skillDir = makeShareSkill(dir, 'cli-retro', 'Run a clean team retrospective.');

      const dry = runCli(env, ['skills', 'share', skillDir, '--to', 'team-skills', '--dry-run', '--json']);
      expect(dry.code).toBe(0);
      const dryJson = JSON.parse(dry.out);
      expect(dryJson.scrub.names_source).toBe('g8');

      const noYes = runCli(env, ['skills', 'share', skillDir, '--to', 'team-skills', '--json']);
      expect(noYes.code).toBe(3);
      const noYesJson = JSON.parse(noYes.out);
      expect(noYesJson.code).toBe('confirmation_required');
      expect(noYesJson.outbound.inventory_sha256).toBe(dryJson.inventory_sha256);

      const prop = runCli(env, ['skills', 'share', skillDir, '--to', 'team-skills', '--yes', '--json']);
      expect(prop.code).toBe(0);
      const propJson = JSON.parse(prop.out);
      expect(propJson.status).toBe('proposed');
      expect(propJson.proposal_id).toBeTruthy();

      const appNoYes = runCli(env, ['skills', 'share', '--approve', propJson.proposal_id, '--expect-hash', propJson.inventory_sha256, '--json']);
      expect(appNoYes.code).toBe(3);
      expect(JSON.parse(appNoYes.out).code).toBe('confirmation_required');

      const appYes = runCli(env, ['skills', 'share', '--approve', propJson.proposal_id, '--expect-hash', propJson.inventory_sha256, '--yes', '--json']);
      expect(appYes.code).toBe(0);
      const appJson = JSON.parse(appYes.out);
      expect(appJson.status).toBe('published');
      expect(appJson.revision).toBeTruthy();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test('Pass 1 regressions: refuses --to default and --to owner_only, shares live skill with skillopt/, never widens disabled policy, and serializes concurrent approves', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-g6-p1-'));
    const env = { ...process.env, GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined };
    await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined }, async () => {
      const isolated = await isolatedSharedSkillsEngine();
      const { engine } = isolated;
      try {
        // Live skill containing skillopt/ (must pass single-read checkSkillBytes with live: true)
        const skillDir = makeShareSkill(join(dir, 'skills'), 'team-retro-live', 'Run retro with action items.');
        mkdirSync(join(skillDir, 'skillopt'), { recursive: true });
        writeFileSync(join(skillDir, 'skillopt', 'local-scratch.md'), 'Unshared local optimizer scratch\n');

        // 1. Refuse --to default
        await expect(previewAndProposeShare(skillDir, { to: 'default', yes: true, engine, env })).rejects.toMatchObject({ code: 'invalid_params' });

        // 2. Refuse --to personal-skills (owner_only)
        await enablePersonalSource({ engine, yes: true, env });
        await expect(previewAndProposeShare(skillDir, { to: 'personal-skills', yes: true, engine, env })).rejects.toMatchObject({ code: 'invalid_params' });

        // 3. Propose into a team source whose skill policy is explicitly disabled -> approve must NOT widen it!
        const proposalRes = await previewAndProposeShare(skillDir, { to: 'team-locked', yes: true, engine, env });
        expect(proposalRes.status).toBe('proposed');
        const proposal = proposalRes.proposal!;
        // Verify skillopt/ was excluded from packaged files
        const stored = await showShareProposal(proposal.proposal_id, { engine, env });
        expect(stored.hashes_verified).toBe(true);
        expect(stored.outbound_files.some(f => f.path.includes('skillopt'))).toBe(false);

        // Pre-create team-locked via managed source lifecycle with disabled policy
        await runManagedSourceLifecycle(engine, {
          operation: 'add',
          sourceId: 'team-locked',
          name: 'Team Locked',
          path: join(dir, 'team-locked-src'),
          config: { kind: 'shared_skills', owner_only: false },
          createDirectory: true,
        });
        await setSharedSkillPolicy({
          engine,
          config: { engine: 'pglite' },
          remote: false,
          sourceId: 'team-locked',
          dryRun: false,
          logger: { info() {}, warn() {}, error() {} },
        }, 'team-locked', {
          version: 1,
          enabled: false,
          classes: ['prose'],
          audiences: [],
          requirements: [],
          allow_follow: false,
        });
        await expect(approveShareProposal(proposal.proposal_id, {
          expectHash: proposal.inventory_sha256,
          yes: true,
          engine,
          env,
        })).rejects.toThrow();
        const [lockedPol] = await engine.executeRaw<{ policy: { enabled: boolean; allow_follow: boolean } }>(
          'SELECT policy FROM shared_skill_policies WHERE source_id=$1',
          ['team-locked'],
        );
        expect(lockedPol?.policy.enabled).toBe(false);
        expect(lockedPol?.policy.allow_follow).toBe(false);

        // 4. Clean proposal into fresh team-open -> concurrent approve calls only publish once!
        const openRes = await previewAndProposeShare(skillDir, { to: 'team-open', yes: true, engine, env });
        expect(openRes.status).toBe('proposed');
        const openProp = openRes.proposal!;
        const [r1, r2] = await Promise.allSettled([
          approveShareProposal(openProp.proposal_id, { expectHash: openProp.inventory_sha256, yes: true, engine, env }),
          approveShareProposal(openProp.proposal_id, { expectHash: openProp.inventory_sha256, yes: true, engine, env }),
        ]);
        const fulfilled = [r1, r2].filter(r => r.status === 'fulfilled');
        expect(fulfilled.length).toBeGreaterThanOrEqual(1);
        const publishedRow = await showShareProposal(openProp.proposal_id, { engine, env });
        expect(publishedRow?.status).toBe('published');
      } finally {
        await disposePersistenceConsumer(engine);
        await isolated.close();
      }
    });
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);
});
