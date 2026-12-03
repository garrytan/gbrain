import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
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

  test('scanKnownNames enforces Unicode word boundaries, 3-char case sensitivity, handles, metacharacters, and wrapped multi-token names', () => {
    const people: KnownPerson[] = [
      {
        slug: 'people/ada-example',
        source_id: 'default',
        names: [
          { text: 'Ada', kind: 'alias', single_token: true },
          { text: 'Alice (V2)+', kind: 'alias', single_token: true },
          { text: 'Alice Example', kind: 'title', single_token: false },
          { text: '@alice_ex', kind: 'handle', single_token: true },
        ],
      },
    ];
    const cleanBuf = Buffer.from('ada Adam email@alice_ex @alice_ex2 ÉAliceExample AliceExample\n');
    expect(
      scanKnownNames([{ path: 'SKILL.md', sha256: 'a'.repeat(64), bytes: cleanBuf.length }], new Map([['SKILL.md', cleanBuf]]), people),
    ).toEqual([]);

    const wrappedBuf = Buffer.from('Intro line\nPing Ada and Alice (V2)+ today\nSplit Alice\nExample across lines\nAlso (@alice_ex).\n');
    const hits = scanKnownNames(
      [{ path: 'SKILL.md', sha256: 'b'.repeat(64), bytes: wrappedBuf.length }],
      new Map([['SKILL.md', wrappedBuf]]),
      people,
    );
    expect(hits.map(h => h.line)).toEqual([2, 5, 3]);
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
        expect(fulfilled.length).toBe(1);
        const [reqCount] = await engine.executeRaw<{ n: number }>(
          "SELECT COUNT(*)::int AS n FROM persistence_requests WHERE source_id='team-open' AND operation='put_skill'",
        );
        expect(Number(reqCount?.n ?? 0)).toBe(1);
        const publishedRow = await showShareProposal(openProp.proposal_id, { engine, env });
        expect(publishedRow?.status).toBe('published');
      } finally {
        await disposePersistenceConsumer(engine);
        await isolated.close();
      }
    });
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  test('Pass 2 regressions: ShareProposal pending 6-cell state matrix (committed/inflight/failed/missing x approve/reject), cross-host reconciliation, and resident-PGLite dry-run safety', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-g6-p2-'));
    const env = { ...process.env, GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined };
    await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined }, async () => {
      const isolated = await isolatedSharedSkillsEngine();
      const { engine } = isolated;
      try {
        const skillDir = makeShareSkill(join(dir, 'skills'), 'matrix-share', 'Safe checklist for team.');
        // Provision team-matrix via a real first proposal+approval so persistence_worktrees + protocol 2 are active.
        const seedProp = (await previewAndProposeShare(skillDir, { to: 'team-matrix', yes: true, engine, env })).proposal!;
        const seedApproved = await approveShareProposal(seedProp.proposal_id, { expectHash: seedProp.inventory_sha256, yes: true, engine, env });
        expect(seedApproved.status).toBe('published');
        const [wtRow] = await engine.executeRaw<{ id: string; source_incarnation: string }>(
          "SELECT worktree_id AS id, source_incarnation FROM persistence_requests WHERE source_id='team-matrix' LIMIT 1",
        );
        expect(wtRow?.id).toBeTruthy();

        const makeProp = async (name: string) => {
          const sDir = makeShareSkill(join(dir, 'skills-' + name), name, 'Safe checklist for ' + name);
          const r = await previewAndProposeShare(sDir, { to: 'team-matrix', yes: true, engine, env });
          return r.proposal!;
        };
        const setPending = async (prop: any, reqId: string, reqState: 'committed' | 'running' | 'failed' | 'missing', crossHost = false) => {
          const updated = { ...prop, status: 'pending', write_request_id: reqId, decided_at: new Date().toISOString() };
          await engine.setConfig('skill_share.proposal.v1.' + prop.proposal_id, JSON.stringify(updated));
          if (reqState !== 'missing') {
            await engine.transaction(async tx => {
              await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol', '2', true)");
              await tx.executeRaw(
                `INSERT INTO persistence_requests(id, request_id, operation, target_kind, protocol_version, source_id, source_incarnation, slug, worktree_id, digest, intent_bytes, terminal_reservation, principal_kind, principal_id, authority, intent, state, outcome)
                 VALUES($1::uuid, $2::uuid, 'put_skill', 'skill_bundle', 2, 'team-matrix', $3::uuid, $4, $5::uuid, $6, 2, 0, 'local_cli', $7, '{}'::jsonb, '{}'::jsonb, $8, $9::jsonb)`,
                [
                  randomUUID(),
                  reqId,
                  wtRow!.source_incarnation,
                  'skills/' + prop.skill_name,
                  wtRow!.id,
                  'digest-' + reqId,
                  crossHost ? 'other-host-principal-id' : 'local_cli',
                  reqState,
                  reqState === 'committed' ? JSON.stringify({ revision: 'rev-reconciled-123' }) : null,
                ],
              );
            });
          }
        };

        // Cell 1 & 2: pending_committed (including cross-host principal!) -> reject refuses, approve reconciles to published
        const pCommitted = await makeProp('p-committed');
        await setPending(pCommitted, randomUUID(), 'committed', true);
        await expect(rejectShareProposal(pCommitted.proposal_id, { engine, env })).rejects.toMatchObject({ code: 'skill_proposal_not_found' });
        const appCommitted = await approveShareProposal(pCommitted.proposal_id, { expectHash: pCommitted.inventory_sha256, yes: true, engine, env });
        expect(appCommitted.status).toBe('published');
        expect((appCommitted as any).revision).toBe('rev-reconciled-123');

        // Cell 3 & 4: pending_inflight -> reject refuses, approve returns pending without re-submitting
        const pInflight = await makeProp('p-inflight');
        const inflightReqId = randomUUID();
        await setPending(pInflight, inflightReqId, 'running', true);
        await expect(rejectShareProposal(pInflight.proposal_id, { engine, env })).rejects.toMatchObject({ code: 'skill_proposal_not_found' });
        const appInflight = await approveShareProposal(pInflight.proposal_id, { expectHash: pInflight.inventory_sha256, yes: true, engine, env });
        expect(appInflight.status).toBe('pending');
        expect((appInflight as any).write_request_id).toBe(inflightReqId);

        // Cell 4b (p2/red-team#1): While an earlier request blocks the worktree, a real approve hits write_pending and MUST stay status='pending' (never revert to proposed)!
        const pBlocked = await makeProp('p-write-pending');
        const appPending = await approveShareProposal(pBlocked.proposal_id, { expectHash: pBlocked.inventory_sha256, yes: true, engine, env });
        expect(appPending.status).toBe('pending');
        const pendingReqId = (appPending as any).write_request_id ?? (appPending as any).request_id;
        expect(pendingReqId).toBeTruthy();
        const storedPending = await showShareProposal(pBlocked.proposal_id, { engine, env });
        expect(storedPending.status).toBe('pending');
        expect(storedPending.write_request_id).toBe(pendingReqId);

        // Unblock the synthetic in-flight row + queued test row so subsequent real approvals drain cleanly to committed!
        await engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol', '2', true)");
          await tx.executeRaw(
            "UPDATE persistence_requests SET state='cancelled', completed_at=now() WHERE request_id IN ($1::uuid, $2::uuid)",
            [inflightReqId, pendingReqId],
          );
        });

        // Cell 5: pending_failed -> reject transitions to rejected!
        const pFailedRej = await makeProp('p-failed-rej');
        await setPending(pFailedRej, randomUUID(), 'failed');
        const rejFailed = await rejectShareProposal(pFailedRej.proposal_id, { reason: 'abandon failed write', engine, env });
        expect(rejFailed.status).toBe('rejected');

        // Cell 6: pending_failed -> approve re-claims and publishes!
        const pFailedApp = await makeProp('p-failed-app');
        await setPending(pFailedApp, randomUUID(), 'failed');
        const appFailed = await approveShareProposal(pFailedApp.proposal_id, { expectHash: pFailedApp.inventory_sha256, yes: true, engine, env });
        expect(appFailed.status).toBe('published');

        // Cell 7: crashed claim before admission (missing row in persistence_requests) -> both reject and approve recover cleanly!
        const pMissingRej = await makeProp('p-missing-rej');
        await setPending(pMissingRej, randomUUID(), 'missing');
        const rejMissing = await rejectShareProposal(pMissingRej.proposal_id, { reason: 'crashed before admission', engine, env });
        expect(rejMissing.status).toBe('rejected');

        const pMissingApp = await makeProp('p-missing-app');
        await setPending(pMissingApp, randomUUID(), 'missing');
        const appMissing = await approveShareProposal(pMissingApp.proposal_id, { expectHash: pMissingApp.inventory_sha256, yes: true, engine, env });
        expect(appMissing.status).toBe('published');

        // Also ensure skillDir cleanly dry-runs without calling localEngine() when a resident PGLite owner holds the lock (p2/red-team#5)
        const dry = await previewAndProposeShare(skillDir, { to: 'team-matrix', dryRun: true, engine, env });
        expect(dry.status).toBe('preview');

        // Real resident PGLite owner lock + local IPC server answering known_names:
        // previewAndProposeShare(--dry-run) MUST NOT call connectEngine()/localEngine()!
        const dbDir = join(dir, 'resident-pglite');
        const lockedCfg = { engine: 'pglite' as const, database_path: dbDir };
        const { createPersistenceIpcProvider } = await import('../src/core/persistence/provider.ts');
        const { persistenceSocketPathForConfig, startPersistenceIpcServer } = await import('../src/core/persistence/ipc.ts');
        const residentIso = await isolatedSharedSkillsEngine(undefined, dbDir);
        const residentEng = residentIso.engine;
        const provider = await createPersistenceIpcProvider(residentEng, lockedCfg);
        const ipcBinding = await startPersistenceIpcServer(persistenceSocketPathForConfig(lockedCfg)!, provider);
        expect(ipcBinding).toBeTruthy();
        let connectCalls = 0;
        try {
          const dryLocked = await previewAndProposeShare(skillDir, {
            to: 'team-matrix',
            dryRun: true,
            config: lockedCfg,
            connectEngine: async () => { connectCalls++; throw new Error('must not open PGLite during dry-run when resident owner holds lock'); },
            env,
          });
          expect(dryLocked.status).toBe('preview');
          expect(connectCalls).toBe(0);
          // Even under resident owner lock, personal-skills target is still refused without opening PGLite!
          await expect(previewAndProposeShare(skillDir, {
            to: 'personal-skills',
            dryRun: true,
            config: lockedCfg,
            connectEngine: async () => { connectCalls++; throw new Error('must not open PGLite'); },
            env,
          })).rejects.toMatchObject({ code: 'invalid_params' });
          expect(connectCalls).toBe(0);
        } finally {
          await ipcBinding?.close();
          await disposePersistenceConsumer(residentEng);
          await residentIso.close();
        }
      } finally {
        await disposePersistenceConsumer(engine);
        await isolated.close();
      }
    });
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  test('Pass 3 regressions: scanKnownNames path/NFKC/line-wrap, live approve-time G8 re-scan, target_source_incarnation drift, claim lease protection, conflict terminal state, and CLI --dry-run/--skills-dir precedence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-g6-p3-'));
    const env = { ...process.env, GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined };

    // Group 5: scanKnownNames catches path names (line: 0), NFKC full-width text, and line-wrapped multi-word names
    const roster: KnownPerson[] = [
      { slug: 'people/alice-example', source_id: 'default', names: [{ text: 'Alice Example', kind: 'title', single_token: false }, { text: 'alice-example', kind: 'alias', single_token: true }] },
    ];
    const pathHits = scanKnownNames(
      [{ path: 'references/alice-example-notes.md', bytes: 10, sha256: 'a' }],
      new Map([['references/alice-example-notes.md', Buffer.from('Clean body text.\n', 'utf8')]]),
      roster,
    );
    expect(pathHits.some(h => h.file === 'references/alice-example-notes.md' && h.line === 0 && h.slug === 'people/alice-example')).toBe(true);

    const nfkcAndWrap = Buffer.from('Intro line\n\uFF21\uFF4C\uFF49\uFF43\uFF45 Example\nNext line Alice\nExample wrapped.\n', 'utf8');
    const contentHits = scanKnownNames(
      [{ path: 'SKILL.md', bytes: nfkcAndWrap.length, sha256: 'b' }],
      new Map([['SKILL.md', nfkcAndWrap]]),
      roster,
    );
    expect(contentHits.some(h => h.line === 2 && h.slug === 'people/alice-example')).toBe(true);
    expect(contentHits.some(h => h.line === 3 && h.slug === 'people/alice-example')).toBe(true);

    await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined }, async () => {
      const isolated = await isolatedSharedSkillsEngine();
      const { engine } = isolated;
      try {
        const skillDir = makeShareSkill(join(dir, 'skills'), 'p3-retro', 'Coordinate with Bob Example on the sprint board.');

        // Initially Bob Example is NOT in the brain -> proposal succeeds cleanly
        const proposed1 = await previewAndProposeShare(skillDir, { to: 'team-p3-share', yes: true, engine, env });
        expect(proposed1.status).toBe('proposed');

        // Group 8a (targeted#1): Add Bob Example as a person page AFTER proposal creation -> approve MUST fail closed on live G8 re-scan!
        await engine.putPage('people/bob-example', {
          title: 'Bob Example',
          type: 'person',
          compiled_truth: 'Team member.',
          timeline: '',
        });
        await expect(approveShareProposal(proposed1.proposal!.proposal_id, {
          expectHash: proposed1.proposal!.inventory_sha256,
          yes: true,
          engine,
          env,
        })).rejects.toBeInstanceOf(ShareStructuredError);

        // Clean skill proposed against an existing shared source pins target_source_incarnation
        const cleanDir = makeShareSkill(join(dir, 'skills'), 'p3-clean-retro', 'Run a structured sprint retro without names.');
        const propFirst = await previewAndProposeShare(cleanDir, { to: 'team-p3-share', yes: true, engine, env });
        const approvedFirst = await approveShareProposal(propFirst.proposal!.proposal_id, {
          expectHash: propFirst.proposal!.inventory_sha256,
          yes: true,
          engine,
          env,
        });
        expect(approvedFirst.status).toBe('published');
        // Newly provisioned team source got least-privilege policy (allow_follow: false, prose-only)
        const [teamSrc] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', ['team-p3-share']);
        const [teamPol] = await engine.executeRaw<{ policy: { allow_follow: boolean; classes: string[] } }>(
          'SELECT policy FROM shared_skill_policies WHERE source_id=$1 AND source_incarnation=$2::uuid',
          ['team-p3-share', teamSrc!.incarnation],
        );
        expect(teamPol?.policy.allow_follow).toBe(false);
        expect(teamPol?.policy.classes).toEqual(['prose']);

        // Group 8b: active claim_expires_at lease blocks concurrent reject when persistence_requests row is not yet admitted
        const propLease = await previewAndProposeShare(cleanDir, { to: 'team-p3-share', yes: true, engine, env });
        expect(propLease.proposal!.target_source_incarnation).toBe(teamSrc!.incarnation);
        const leasedReqId = randomUUID();
        const leased: ShareProposal = {
          ...propLease.proposal!,
          status: 'pending',
          write_request_id: leasedReqId,
          claim_expires_at: new Date(Date.now() + 60_000).toISOString(),
        };
        await engine.setConfig(SHARE_PROPOSAL_KEY_PREFIX + leased.proposal_id, JSON.stringify(leased));
        await expect(rejectShareProposal(leased.proposal_id, { engine, env })).rejects.toMatchObject({ code: 'skill_proposal_not_found' });
        // Once lease expires, reject succeeds
        const expired: ShareProposal = { ...leased, claim_expires_at: new Date(Date.now() - 1_000).toISOString() };
        await engine.setConfig(SHARE_PROPOSAL_KEY_PREFIX + expired.proposal_id, JSON.stringify(expired));
        const rejExpired = await rejectShareProposal(expired.proposal_id, { reason: 'expired claim', engine, env });
        expect(rejExpired.status).toBe('rejected');

        // Group 8c: cross-host persistence_requests in state='conflict' is treated as terminal failure (allows reject/re-approve)
        const propConflict = await previewAndProposeShare(cleanDir, { to: 'team-p3-share', yes: true, engine, env });
        const conflictReqId = randomUUID();
        const [wtRow] = await engine.executeRaw<{ worktree_id: string }>('SELECT worktree_id FROM persistence_source_bindings WHERE source_id=$1 LIMIT 1', ['team-p3-share']);
        await engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol', '2', true)");
          await tx.executeRaw(
            `INSERT INTO persistence_requests(id, request_id, operation, target_kind, protocol_version, source_id, source_incarnation, slug, worktree_id, digest, intent_bytes, terminal_reservation, principal_kind, principal_id, authority, intent, state, outcome)
             VALUES($1::uuid, $2::uuid, 'put_skill', 'skill_bundle', 2, 'team-p3-share', $3::uuid, 'p3-clean-retro', $4::uuid, 'd', 2, 0, 'local_cli', 'other-host', '{}'::jsonb, '{}'::jsonb, 'conflict', NULL)`,
            [randomUUID(), conflictReqId, teamSrc!.incarnation, wtRow!.worktree_id],
          );
        });
        await engine.setConfig(
          SHARE_PROPOSAL_KEY_PREFIX + propConflict.proposal!.proposal_id,
          JSON.stringify({ ...propConflict.proposal!, status: 'pending', write_request_id: conflictReqId }),
        );
        const rejConflict = await rejectShareProposal(propConflict.proposal!.proposal_id, { reason: 'conflict terminal', engine, env });
        expect(rejConflict.status).toBe('rejected');

        // Group 8d: target_source_incarnation drift refuses approve
        const propDrift = await previewAndProposeShare(cleanDir, { to: 'team-p3-share', yes: true, engine, env });
        await engine.setConfig(
          SHARE_PROPOSAL_KEY_PREFIX + propDrift.proposal!.proposal_id,
          JSON.stringify({ ...propDrift.proposal!, target_source_incarnation: randomUUID() }),
        );
        await expect(approveShareProposal(propDrift.proposal!.proposal_id, {
          expectHash: propDrift.proposal!.inventory_sha256,
          yes: true,
          engine,
          env,
        })).rejects.toMatchObject({ code: 'source_changed' });
      } finally {
        await disposePersistenceConsumer(engine);
        await isolated.close();
      }
    });

    // Group 9: CLI refuses --dry-run with --approve/--reject (exit 2) and prefers explicit --skills-dir over stale draft
    const cliHome = join(dir, 'cli-home');
    const cliEnv = { ...process.env, GBRAIN_HOME: cliHome, DATABASE_URL: undefined, GBRAIN_NO_RETRY_CONNECT: '1' };
    const init = Bun.spawnSync([process.execPath, 'run', join(import.meta.dir, '..', 'src/cli.ts'), 'init', '--pglite', '--no-embedding'], { env: cliEnv, stdout: 'pipe', stderr: 'pipe' });
    expect(init.exitCode).toBe(0);
    const badDryApprove = Bun.spawnSync([process.execPath, 'run', join(import.meta.dir, '..', 'src/cli.ts'), 'skills', 'share', '--approve', randomUUID(), '--dry-run', '--json'], { env: cliEnv, stdout: 'pipe', stderr: 'pipe' });
    expect(badDryApprove.exitCode).toBe(2);
    const badDryReject = Bun.spawnSync([process.execPath, 'run', join(import.meta.dir, '..', 'src/cli.ts'), 'skills', 'share', '--reject', randomUUID(), '--dry-run', '--json'], { env: cliEnv, stdout: 'pipe', stderr: 'pipe' });
    expect(badDryReject.exitCode).toBe(2);

    // Seed BOTH a stale draft (with a secret!) and a clean live --skills-dir of the same name -> --skills-dir MUST win!
    const leaked = ['sk', 'proj', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2W3x4'].join('-');
    makeShareSkill(join(cliHome, '.gbrain', 'skill-drafts'), 'shared-precedence', `Stale draft with ${leaked}`);
    const liveParent = join(dir, 'live-skills');
    makeShareSkill(liveParent, 'shared-precedence', 'Clean live skill instructions.');
    const dryLive = Bun.spawnSync([process.execPath, 'run', join(import.meta.dir, '..', 'src/cli.ts'), 'skills', 'share', 'shared-precedence', '--skills-dir', liveParent, '--to', 'team-live', '--dry-run', '--json'], { env: cliEnv, stdout: 'pipe', stderr: 'pipe' });
    expect(dryLive.exitCode, dryLive.stderr.toString() + dryLive.stdout.toString()).toBe(0);
    expect(JSON.parse(dryLive.stdout.toString()).skill_name).toBe('shared-precedence');

    rmSync(dir, { recursive: true, force: true });
  }, 120_000);
});
