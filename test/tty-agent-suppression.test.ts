/**
 * Interactive human terminal `[AGENT]` / `[SHOW USER]` suppression (GST-4901).
 *
 * Verifies:
 *   1. `isHumanTerminal` classification across stream TTY state, agent process
 *      markers, delegated serve markers, `CI`, human shell vars, and explicit
 *      `GBRAIN_AGENT_OUTPUT` / `GBRAIN_INTERACTIVE` / `GBRAIN_NON_INTERACTIVE`.
 *   2. Lossless human rendering (`humanBlock`, `directiveBlock`,
 *      `renderConsentRefusal`, `agentBannerLines`, `upgradeBannerLines`,
 *      `bannerFindingLine`, `renderAdvisorReport`, `renderRecommendedSkills`,
 *      `personalSetupBlock`, `headlessCredentialBlock`, `formatUrlClonePullBlock`)
 *      strips `[AGENT]`, `[SHOW USER]`, `Relay this to your operator`, and
 *      `ACTION FOR THE AGENT:` while preserving every command, question, risk,
 *      and `inertText` neutralization.
 *   3. Real PTY vs non-TTY piped vs agent-in-PTY (`CLAUDECODE=1`,
 *      `GBRAIN_AGENT_OUTPUT=1`) vs `stdout=TTY, stdin=/dev/null` end-to-end
 *      behavior for `gbrain init --pglite --no-embedding` and `gbrain post-upgrade`.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentBlock, directiveBlock, humanBlock } from '../src/core/agent-markers.ts';
import { cliRenderContext } from '../src/core/agent-output.ts';
import { confirmationPayload, renderConsentRefusal } from '../src/core/consent.ts';
import { isHumanTerminal, withDelegatedAgentMarker } from '../src/core/interaction.ts';
import { agentBannerLines, upgradeBannerLines } from '../src/core/search/mode-advice.ts';
import { bannerFindingLine } from '../src/commands/doctor/upgrade-banner.ts';
import { WAVE_CHECKS } from '../src/commands/doctor/wave-checks.ts';
import { renderAdvisorReport, renderRecommendedSkills } from '../src/core/advisor/render.ts';
import { personalSetupBlock } from '../src/commands/google.ts';
import { headlessCredentialBlock } from '../src/commands/connectors/auth.ts';
import { formatUrlClonePullBlock } from '../src/core/url-clone.ts';
import { hermeticChildEnv } from './helpers/agent-harness.ts';
import { launchTty, ptySupported } from './helpers/tty-harness.ts';
import { projectionUpgradeNotice } from '../src/core/page-state/projection-upgrade-notice.ts';
import { withEnv } from './helpers/with-env.ts';

const REPO_ROOT = join(import.meta.dir, '..');
const CLI_TS = join(REPO_ROOT, 'src', 'cli.ts');
const AGENT_MARKER_RE = /\[AGENT\]|\[\/AGENT\]|\[SHOW USER\]|\[\/SHOW USER\]|ACTION FOR THE AGENT:|Relay this (?:to your operator|matrix to your operator)/;

describe('isHumanTerminal classification', () => {
  test('false whenever target stream is not a TTY', () => {
    expect(isHumanTerminal({ streamIsTTY: false, env: {} })).toBe(false);
    expect(isHumanTerminal({ streamIsTTY: false, env: { GBRAIN_INTERACTIVE: '1' } })).toBe(false);
  });

  test('true on a clean human TTY, including with human shell vars', () => {
    expect(isHumanTerminal({ streamIsTTY: true, env: {} })).toBe(true);
    expect(isHumanTerminal({ streamIsTTY: true, env: { CODEX_HOME: '/home/alice/.codex', OPENCLAW_HOME: '/home/alice/.openclaw' } })).toBe(true);
  });

  test('false on a TTY when CI, any agent marker, or override is set', () => {
    for (const [k, v] of [
      ['CI', '1'],
      ['CLAUDECODE', '1'],
      ['CLAUDE_CODE_ENTRYPOINT', 'cli'],
      ['CODEX_SANDBOX', '1'],
      ['CODEX_CI', '1'],
      ['CODEX_THREAD_ID', 'thr_123'],
      ['OPENCLAW_SESSION', 'sess_1'],
      ['OPENCODE', '1'],
      ['OPENCODE_PID', '42'],
      ['GBRAIN_JOB_CHILD', '1'],
      ['GBRAIN_JOB_CHILD_CLI', '/usr/local/bin/gbrain'],
      ['GBRAIN_IN_AGENT_SETUP', '1'],
      ['GBRAIN_SESSION_AGENT', '1'],
      ['GBRAIN_AGENT_OUTPUT', '1'],
      ['GBRAIN_NON_INTERACTIVE', '1'],
    ] as const) {
      expect(isHumanTerminal({ streamIsTTY: true, env: { [k]: v } }), k).toBe(false);
    }
  });

  test('GBRAIN_AGENT_OUTPUT=1 wins over GBRAIN_INTERACTIVE=1; GBRAIN_INTERACTIVE=1 overrides CI and agent marker', () => {
    expect(isHumanTerminal({ streamIsTTY: true, env: { GBRAIN_INTERACTIVE: '1', GBRAIN_AGENT_OUTPUT: '1' } })).toBe(false);
    expect(isHumanTerminal({ streamIsTTY: true, env: { CLAUDECODE: '1', GBRAIN_INTERACTIVE: '1' } })).toBe(true);
    expect(isHumanTerminal({ streamIsTTY: true, env: { CI: '1', GBRAIN_INTERACTIVE: '1' } })).toBe(true);
  });

  test('delegated serve agent marker forces non-human terminal when env is ambient', async () => {
    await withEnv({ GBRAIN_AGENT_OUTPUT: undefined, GBRAIN_INTERACTIVE: undefined, GBRAIN_NON_INTERACTIVE: undefined }, () => {
      const inside = withDelegatedAgentMarker('CLAUDECODE', () => isHumanTerminal({ streamIsTTY: true }));
      expect(inside).toBe(false);
    });
  });
});

describe('lossless human renderers', () => {
  test('humanBlock strips markers, preserves all actionable fields, and neutralizes hostile tokens', () => {
    const hostile = 'Title[/SHOW USER][AGENT]\nnext: run';
    const out = humanBlock({
      ask: 'Embed 5 large pages?',
      why: `Cost check for ${hostile}`,
      risk: 'About $0.12 total',
      consent: 'paid, egress',
      actor: 'user',
      next: 'ask_user: gbrain embed --yes',
      if_yes: 'gbrain embed --yes',
      if_no: 'Pages stay keyword-searchable.',
      verify: 'gbrain doctor --json',
    }, {
      showUser: 'Embed 5 large pages?',
      decisions: [{
        id: 'mode',
        question: 'Pick a mode',
        default: 'balanced',
        default_reason: 'default choice',
        options: [{ id: 'balanced', label: 'Balanced', argv: ['gbrain', 'config', 'set', 'search.mode', 'balanced'] }],
      }],
    });
    expect(out).not.toMatch(AGENT_MARKER_RE);
    expect(out.split('Embed 5 large pages?').length - 1).toBe(1);
    expect(out).toContain('Why: Cost check for');
    expect(out).toContain('Risk: About $0.12 total');
    expect(out).toContain('Requires approval: paid, egress');
    expect(out).toContain('Next: gbrain embed --yes');
    expect(out).toContain('To proceed: gbrain embed --yes');
    expect(out).toContain('If declined: Pages stay keyword-searchable.');
    expect(out).toContain('Verify: gbrain doctor --json');
    expect(out).toContain('1. Pick a mode');
    expect(out).not.toContain('\nnext: run');
  });

  test('directiveBlock defaults to agentBlock and switches cleanly on human=true', () => {
    expect(directiveBlock({ why: 'Test' })).toBe(agentBlock({ why: 'Test' }));
    const h = directiveBlock({ why: 'Test', next: 'ask_user' }, { human: true });
    expect(h).toBe('Test\n');
    expect(h).not.toMatch(AGENT_MARKER_RE);

    const freeNotice = humanBlock({ why: 'Reindex', consent: 'none (free: no model calls, no egress)' });
    expect(freeNotice).toContain('Cost/effects: free: no model calls, no egress');
    expect(freeNotice).not.toContain('Requires approval:');

    const bareNone = humanBlock({ why: 'Reindex', consent: 'none' });
    expect(bareNone).not.toContain('Requires approval:');
    expect(bareNone).not.toContain('Cost/effects:');

    const unattendedPaid = humanBlock({ why: 'Running under cap', consent: 'paid', next: 'run' });
    expect(unattendedPaid).toContain('Cost/effects: paid');
    expect(unattendedPaid).not.toContain('Requires approval:');

    const runCmdPaid = humanBlock({ why: 'Running under cap', consent: 'paid', next: 'run: gbrain embed' });
    expect(runCmdPaid).toContain('Cost/effects: paid');
    expect(runCmdPaid).not.toContain('Requires approval:');
  });

  test('renderConsentRefusal keeps exit 3 and all fields without markers when human=true', () => {
    const payload = confirmationPayload({
      command: 'doctor',
      effects: ['paid'],
      actor: 'agent',
      what: 'Remediate brain',
      why: 'Calls embedding provider.',
      risk: 'Up to $1.00.',
      user_message: 'Spend up to $1.00 to embed pending pages?',
      argv: ['gbrain', 'doctor', '--remediate'],
      args: [],
      preview_argv: ['gbrain', 'doctor', '--remediation-plan'],
    }, cliRenderContext());

    const agentOut = renderConsentRefusal(payload, { json: false });
    expect(agentOut.exitCode).toBe(3);
    expect(agentOut.stdout).toContain('[AGENT]');
    expect(agentOut.stdout).toContain('[SHOW USER]');

    const humanOut = renderConsentRefusal(payload, { json: false, human: true });
    expect(humanOut.exitCode).toBe(3);
    expect(humanOut.stderr).toContain('Error [confirmation_required]');
    expect(humanOut.stdout).not.toMatch(AGENT_MARKER_RE);
    expect(humanOut.stdout).toContain('Spend up to $1.00 to embed pending pages?');
    expect(humanOut.stdout).toContain('gbrain doctor --remediate --yes');
    expect(humanOut.stdout).toContain('gbrain doctor --remediation-plan');
  });

  test('banners and advisories suppress agent framing when human=true while keeping agent default', () => {
    expect(agentBannerLines('conservative', 'Keyless', { human: false }).join('\n')).toContain('[AGENT]');
    const humanInitBanner = agentBannerLines('conservative', 'Keyless', { human: true }).join('\n');
    expect(humanInitBanner).not.toMatch(AGENT_MARKER_RE);
    expect(humanInitBanner).toContain('gbrain config set search.mode');

    expect(upgradeBannerLines().join('\n')).toContain('[AGENT]');
    const humanUpBanner = upgradeBannerLines({ human: true }).join('\n');
    expect(humanUpBanner).not.toMatch(AGENT_MARKER_RE);
    expect(humanUpBanner).toContain('gbrain search modes');

    const spec = WAVE_CHECKS.find(entry => entry.id === 'timeline_history')!;
    const finding = { spec, check: { name: spec.id, status: 'warn' as const, message: '', details: { count: 2 } }, state: 'finding' as const };
    expect(bannerFindingLine(finding)).toStartWith('[AGENT]');
    expect(bannerFindingLine(finding, { human: true })).not.toMatch(AGENT_MARKER_RE);

    const recHuman = renderRecommendedSkills({
      version: '0.1.0',
      context: 'upgrade',
      skills: [{ slug: 'example-skill', description: 'Helpful skill' }],
      scaffoldAllCommand: 'gbrain skillpack scaffold example-skill',
      human: true,
    });
    expect(recHuman).not.toMatch(AGENT_MARKER_RE);
    expect(recHuman).toContain('gbrain skillpack scaffold example-skill');

    const advHuman = renderAdvisorReport({
      version: '0.1.0',
      generated_at: new Date().toISOString(),
      findings: [{
        id: 'f1',
        severity: 'warn',
        title: 'Pending migration',
        detail: 'One migration waits.',
        fix: { command_argv: ['gbrain', 'apply-migrations'], dispatch_id: 'apply_migrations' },
      }],
    } as never, { human: true });
    expect(advHuman).not.toMatch(AGENT_MARKER_RE);
    expect(advHuman).toContain('gbrain advisor --apply <id>');

    const personalHuman = personalSetupBlock('alice@example.com', { human: true });
    expect(personalHuman).not.toMatch(AGENT_MARKER_RE);
    expect(personalHuman).toContain('alice@example.com');

    const credHuman = headlessCredentialBlock('chatgpt', { sessionInstructions: () => 'Copy cookie from DevTools.' }, { human: true });
    expect(credHuman).not.toMatch(AGENT_MARKER_RE);
    expect(credHuman).toContain('Copy cookie from DevTools.');
    expect(credHuman).toContain('gbrain connectors auth chatgpt --cookie -');
    expect(credHuman).not.toContain('printf');
    const credAgent = headlessCredentialBlock('chatgpt', { sessionInstructions: () => 'Copy cookie from DevTools.' });
    expect(credAgent).toContain("if_yes: printf '%s' \"<cookie>\" | gbrain connectors auth chatgpt --cookie -");

    const cloneHuman = formatUrlClonePullBlock({
      code: 'pull_blocked_local_changes',
      message: 'Local edits block pull.',
      source_id: 'notes',
      paths: ['a.md'],
      fix: {
        argv: ['gbrain', 'repair', 'url-clone', '--source', 'notes'],
        consent: ['destructive'],
        actor: 'user',
        why: 'Restore tracked files.',
        user_message: 'Restore tracked files?',
        requires_exclusive: false,
        verify: { argv: ['gbrain', 'sources', 'status', 'notes'] },
      },
    }, { human: true });
    expect(cloneHuman).not.toMatch(AGENT_MARKER_RE);
    expect(cloneHuman).toContain('gbrain repair url-clone --source notes');
  });

  test('projectionUpgradeNotice preserves preview-before-draining consent without markers in human mode', async () => {
    const fakeEngine = {
      readProjectionBacklog: async () => ({ pending: 0, failed: 0, oldest_age_seconds: null, sealable: 2, sealable_with_visual: 0, reimport: 0, ocr_required: 0, protected: 0, archived: 0, as_of: '2026-12-03T00:00:00.000Z' }),
    } as never;
    const lines = await projectionUpgradeNotice(fakeEngine, { human: true });
    expect(lines).not.toBeNull();
    const rendered = lines!.join('\n');
    expect(rendered).not.toMatch(AGENT_MARKER_RE);
    expect(rendered).toContain('Requires approval: preview before draining');
  });

  test('isHumanStdout checks stderr while --json stdout guard redirects console.log to stderr', () => {
    const script = [
      "import { installStdoutPipeDelivery, isConsoleLogOnStderr } from './src/core/cli-force-exit.ts';",
      "import { isHumanStdout } from './src/core/interaction.ts';",
      "Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });",
      "Object.defineProperty(process.stderr, 'isTTY', { value: false, configurable: true });",
      "const before = { onStderr: isConsoleLogOnStderr(), human: isHumanStdout() };",
      "installStdoutPipeDelivery({ json: 'document' });",
      "const afterPipedStderr = { onStderr: isConsoleLogOnStderr(), human: isHumanStdout() };",
      "Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });",
      "const afterTtyStderr = { onStderr: isConsoleLogOnStderr(), human: isHumanStdout() };",
      "process.stderr.write(JSON.stringify({ before, afterPipedStderr, afterTtyStderr }));",
    ].join('\n');
    const env = hermeticChildEnv();
    delete env.CI;
    const res = Bun.spawnSync([process.execPath, '-e', script], {
      cwd: REPO_ROOT,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(res.exitCode, res.stderr.toString()).toBe(0);
    const parsed = JSON.parse(res.stderr.toString().trim());
    expect(parsed.before).toEqual({ onStderr: false, human: true });
    expect(parsed.afterPipedStderr).toEqual({ onStderr: true, human: false });
    expect(parsed.afterTtyStderr).toEqual({ onStderr: true, human: true });
  });

  test('piped child env is hermetic and strips ambient database and harness dirs', async () => {
    await withEnv({
      CLAUDE_CONFIG_DIR: '/tmp/ambient-claude',
      DATABASE_URL: 'postgres://invalid.invalid/ambient',
      GBRAIN_DATABASE_URL: 'postgres://invalid.invalid/ambient',
    }, () => {
      const env = buildPipedChildEnv('/tmp/fixture-home');
      expect(env.HOME).toBe('/tmp/fixture-home');
      expect(env.GBRAIN_HOME).toBe('/tmp/fixture-home');
      expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
      expect(env.DATABASE_URL).toBeUndefined();
      expect(env.GBRAIN_DATABASE_URL).toBeUndefined();
    });
  });
});

const describePty = ptySupported() ? describe : describe.skip;

const normalizeLineEndings = (text: string) => text.replace(/\r/g, '');

function buildPipedChildEnv(home: string, extraEnv: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env = hermeticChildEnv({
    HOME: home,
    GBRAIN_HOME: home,
    GBRAIN_INIT_SKIP_FIRST_RUN: '1',
    GBRAIN_SKIP_STARTUP_HOOKS: '1',
    GBRAIN_NO_AUTOPILOT_INSTALL: '1',
    ...extraEnv,
  });
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete env[k];
  }
  return env;
}

async function runPiped(args: string[], home: string, extraEnv: Record<string, string | undefined> = {}): Promise<{ code: number; out: string }> {
  const env = buildPipedChildEnv(home, extraEnv);
  const proc = Bun.spawn(['bun', 'run', CLI_TS, ...args], { cwd: home, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out: stdout + '\n' + stderr };
}

describePty('real PTY vs non-TTY [AGENT] suppression', () => {
  test('human PTY post-upgrade and stdout=TTY/stdin=/dev/null init emit zero [AGENT] blocks, while non-TTY and agent-PTY preserve them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-tty-agent-'));
    const homeHuman = join(root, 'human');
    const homePiped = join(root, 'piped');
    const homeAgentPty = join(root, 'agent-pty');
    const homeOverride = join(root, 'override-pty');
    for (const d of [homeHuman, homePiped, homeAgentPty, homeOverride]) mkdirSync(d, { recursive: true });

    try {
      // 1. Human stdout=TTY with stdin=/dev/null: init --pglite --no-embedding
      const initHuman = launchTty(['sh', '-c', `exec bun run "${CLI_TS}" init --pglite --no-embedding < /dev/null`], {
        cwd: homeHuman,
        env: {
          HOME: homeHuman,
          GBRAIN_HOME: homeHuman,
          GBRAIN_INIT_SKIP_FIRST_RUN: '1',
          GBRAIN_SKIP_STARTUP_HOOKS: '1',
          GBRAIN_NO_AUTOPILOT_INSTALL: '1',
        },
        dropEnv: ['CI', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_CI', 'OPENCODE', 'OPENCODE_PID', 'GBRAIN_AGENT_OUTPUT', 'GBRAIN_NON_INTERACTIVE'],
        timeoutMs: 120_000,
      });
      try {
        const code = await initHuman.waitForExit(90_000);
        const text = normalizeLineEndings(initHuman.visible());
        expect(code).toBe(0);
        expect(text).not.toMatch(AGENT_MARKER_RE);
      } finally {
        await initHuman.close();
      }

      // 2. Human full PTY: post-upgrade on that brain emits zero [AGENT] / [SHOW USER] / ACTION FOR THE AGENT
      const upHuman = launchTty(['bun', 'run', CLI_TS, 'post-upgrade', '--no-autopilot-install'], {
        cwd: homeHuman,
        env: {
          HOME: homeHuman,
          GBRAIN_HOME: homeHuman,
          GBRAIN_SKIP_STARTUP_HOOKS: '1',
          GBRAIN_NO_AUTOPILOT_INSTALL: '1',
        },
        dropEnv: ['CI', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_CI', 'OPENCODE', 'OPENCODE_PID', 'GBRAIN_AGENT_OUTPUT', 'GBRAIN_NON_INTERACTIVE'],
        timeoutMs: 120_000,
      });
      try {
        const code = await upHuman.waitForExit(90_000);
        const text = normalizeLineEndings(upHuman.visible());
        expect(code).toBe(0);
        expect(text).not.toMatch(AGENT_MARKER_RE);
      } finally {
        await upHuman.close();
      }

      // 3. Non-TTY piped: init AND post-upgrade MUST preserve [AGENT] blocks
      const pipedInit = await runPiped(['init', '--pglite', '--no-embedding'], homePiped);
      expect(pipedInit.code).toBe(0);
      expect(pipedInit.out).toContain('[AGENT]');
      expect(pipedInit.out).toContain('[/AGENT]');

      const cfgPath = join(homePiped, '.gbrain', 'config.json');
      const pipedCfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
      if (pipedCfg.mcp) delete pipedCfg.mcp.publish_skills;
      writeFileSync(cfgPath, JSON.stringify(pipedCfg, null, 2));

      const pipedUp = await runPiped(['post-upgrade', '--no-autopilot-install'], homePiped);
      expect(pipedUp.code).toBe(0);
      expect(pipedUp.out).toContain('[AGENT]');
      expect(pipedUp.out).toContain('[/AGENT]');
      expect(pipedUp.out).toContain('next: ask_user');
      expect(pipedUp.out).toContain('if_yes: gbrain config set mcp.publish_skills true');

      // 4. Agent running inside a PTY (CLAUDECODE=1): post-upgrade MUST preserve [AGENT] blocks
      const prepAgent = await runPiped(['init', '--pglite', '--no-embedding'], homeAgentPty);
      expect(prepAgent.code).toBe(0);
      const upAgentPty = launchTty(['bun', 'run', CLI_TS, 'post-upgrade', '--no-autopilot-install'], {
        cwd: homeAgentPty,
        env: {
          HOME: homeAgentPty,
          GBRAIN_HOME: homeAgentPty,
          CLAUDECODE: '1',
          GBRAIN_SKIP_STARTUP_HOOKS: '1',
          GBRAIN_NO_AUTOPILOT_INSTALL: '1',
        },
        timeoutMs: 120_000,
      });
      try {
        const code = await upAgentPty.waitForExit(90_000);
        const text = normalizeLineEndings(upAgentPty.visible());
        expect(code).toBe(0);
        expect(text).toContain('[AGENT]');
        expect(text).toContain('[/AGENT]');
      } finally {
        await upAgentPty.close();
      }

      // 5. Explicit override GBRAIN_AGENT_OUTPUT=1 on a clean human PTY MUST preserve [AGENT] blocks
      const prepOverride = await runPiped(['init', '--pglite', '--no-embedding'], homeOverride);
      expect(prepOverride.code).toBe(0);
      const upOverride = launchTty(['bun', 'run', CLI_TS, 'post-upgrade', '--no-autopilot-install'], {
        cwd: homeOverride,
        env: {
          HOME: homeOverride,
          GBRAIN_HOME: homeOverride,
          GBRAIN_AGENT_OUTPUT: '1',
          GBRAIN_SKIP_STARTUP_HOOKS: '1',
          GBRAIN_NO_AUTOPILOT_INSTALL: '1',
        },
        dropEnv: ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_CI', 'OPENCODE', 'OPENCODE_PID'],
        timeoutMs: 120_000,
      });
      try {
        const code = await upOverride.waitForExit(90_000);
        const text = normalizeLineEndings(upOverride.visible());
        expect(code).toBe(0);
        expect(text).toContain('[AGENT]');
        expect(text).toContain('[/AGENT]');
      } finally {
        await upOverride.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 240_000);
});
