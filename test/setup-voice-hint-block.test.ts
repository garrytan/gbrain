/**
 * Optional, default-OFF ephemeral voice-hint managed block
 * (src/core/setup/voice-hint-block.ts):
 *  - plain installs (`setup`, `AGENTS.md`, `brain-first`, default MCP
 *    instructions, `doctor` JSON) stay byte-for-byte unchanged with zero
 *    voice-hint block and zero ledger file;
 *  - Gate 1: unsupported harnesses fail closed (`setup_harness_unsupported`,
 *    reason `voice_hint_unsupported_host`, zero writes);
 *  - Gate 2: explicit `--voice-hint` on a verified host (`openclaw`) installs
 *    the 10-line block; `--no-voice-hint` / `--remove` cleanly strips it and
 *    prevents resurrection on subsequent bare setup runs;
 *  - edge cases: `--dry-run`, `--json`, mutually exclusive flags, damaged
 *    markers, CRLF/BOM, symlinked targets, non-default `--workspace` (incl.
 *    spaces), Hermes empty-SOUL.md guard, doctor drift, and JSONL eval hygiene.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';
import { BRAIN_FIRST_BEGIN, BRAIN_FIRST_END, brainFirstLedgerPath, renderBrainFirstBlock } from '../src/core/setup/brain-first.ts';
import { CLI_FLAG_REGISTRY } from '../src/core/cli-flag-registry.generated.ts';
import {
  VOICE_HINT_BEGIN,
  VOICE_HINT_END,
  renderVoiceHintBlock,
  voiceHintDamagedRefusal,
  voiceHintUnreadableRefusal,
  voiceHintUnsupportedRefusal,
} from '../src/core/setup/voice-hint-block.ts';
import {
  syncVoiceHint,
  voiceHintLedgerPath,
  voiceHintViews,
} from '../src/commands/setup-voice-hint.ts';
import { withVoiceHintBlocks } from '../src/commands/doctor/checks/harness-wiring.ts';
import { GBRAIN_MCP_INSTRUCTIONS } from '../src/mcp/instructions.ts';
import type { Check } from '../src/commands/doctor.ts';

const REPO = resolve(import.meta.dir, '..');
const CLI = resolve(REPO, 'src', 'cli.ts');
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

interface Box { root: string; home: string; project: string; bin: string; env: Record<string, string | undefined> }

function box(): Box {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-voice-hint-'));
  roots.push(root);
  const home = join(root, 'home');
  const project = join(root, 'project');
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  const bin = join(root, 'bin', 'gbrain');
  mkdirSync(join(root, 'bin'));
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${CLI}' "$@"\n`);
  chmodSync(bin, 0o755);
  return {
    root, home, project, bin,
    env: {
      HOME: home, GBRAIN_HOME: home, CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined,
      XDG_CONFIG_HOME: undefined, OPENCLAW_HOME: undefined, OPENCLAW_STATE_DIR: undefined,
      OPENCLAW_WORKSPACE_DIR: undefined, OPENCLAW_PROFILE: undefined, HERMES_HOME: undefined,
      GBRAIN_AGENT_INSTRUCTIONS: undefined, GBRAIN_SURFACE: undefined, GBRAIN_SOURCE: undefined, GBRAIN_HOOKS: undefined,
    },
  };
}

async function setup(b: Box, args: string[], json = true) {
  const r = await runCli(['setup', ...args, ...(json ? ['--json'] : [])], { env: b.env, cwd: b.project });
  let doc: any = null;
  if (json) { try { doc = JSON.parse(r.stdout); } catch { doc = null; } }
  return { ...r, doc };
}

const read = (p: string) => readFileSync(p, 'utf8');

describe('voice-hint managed block — plain-install invariance', () => {
  test('AGENTS.md, brain-first, and default MCP instructions contain zero voice-hint text', () => {
    expect(read(join(REPO, 'AGENTS.md'))).not.toContain('gbrain:voice-hint');
    expect(read(join(REPO, 'skills/conventions/brain-first.md'))).not.toContain('gbrain:voice-hint');
    expect(renderBrainFirstBlock('openclaw', { kind: 'mcp', server: 'gbrain' })).not.toContain('voice-hint');
    expect(GBRAIN_MCP_INSTRUCTIONS).not.toContain('voice-hint');
    expect(GBRAIN_MCP_INSTRUCTIONS).not.toContain('Voice delivery hints');
  });

  test('plain openclaw, claude-code, and codex setup write no voice-hint block, JSON key, or ledger', async () => {
    const b = box();
    const ws = join(b.home, '.openclaw', 'workspace');
    mkdirSync(ws, { recursive: true });
    const agentsPath = join(ws, 'AGENTS.md');
    writeFileSync(agentsPath, '# Custom OpenClaw identity\n');

    const oc = await setup(b, ['openclaw', '--instructions-only']);
    expect(oc.exitCode).toBe(0);
    expect(oc.doc.voice_hint).toBeUndefined();
    expect(read(agentsPath)).toContain(BRAIN_FIRST_BEGIN);
    expect(read(agentsPath)).not.toContain(VOICE_HINT_BEGIN);
    withEnv({ HOME: b.home, GBRAIN_HOME: b.home }, () => expect(existsSync(voiceHintLedgerPath())).toBe(false));

    const cc = await setup(b, ['claude-code', '--instructions-only']);
    expect(cc.exitCode).toBe(0);
    expect(cc.doc.voice_hint).toBeUndefined();
    expect(read(join(b.home, '.claude', 'CLAUDE.md'))).not.toContain(VOICE_HINT_BEGIN);

    const cx = await setup(b, ['codex', '--instructions-only']);
    expect(cx.exitCode).toBe(0);
    expect(cx.doc.voice_hint).toBeUndefined();
    expect(read(join(b.home, '.codex', 'AGENTS.md'))).not.toContain(VOICE_HINT_BEGIN);
    withEnv({ HOME: b.home, GBRAIN_HOME: b.home }, () => expect(existsSync(voiceHintLedgerPath())).toBe(false));

    // Doctor wiring check stays byte-for-byte identical when voice-hint is off/absent.
    withEnv({ HOME: b.home, GBRAIN_HOME: b.home }, () => {
      const views = voiceHintViews();
      expect(views).toEqual([]);
      const base: Check = { name: 'harness_wiring', status: 'ok', message: 'all good', details: { ok: true } };
      const out = withVoiceHintBlocks(base, views);
      expect(out).toBe(base);
      expect(JSON.stringify(out)).toBe(JSON.stringify(base));
    });
  });
});

describe('voice-hint dual activation gate & lifecycle', () => {
  test('Gate 1: unsupported harnesses and non-file clients fail closed with zero writes', async () => {
    const b = box();
    for (const args of [
      ['claude-code', '--voice-hint'],
      ['claude-code', '--instructions-only', '--voice-hint'],
      ['codex', '--voice-hint'],
      ['codex', '--instructions-only', '--voice-hint'],
      ['hermes', '--voice-hint'],
      ['cursor', '--voice-hint'],
      ['opencode', '--voice-hint'],
      ['chatgpt', '--instructions-only', '--voice-hint'],
    ]) {
      const r = await setup(b, args);
      expect(r.exitCode).not.toBe(0);
      expect(r.doc?.code).toBe('setup_harness_unsupported');
      expect(r.doc?.reason).toBe('voice_hint_unsupported_host');
      expect(r.doc?.detail).toBe('side_effects: none');
      expect(r.doc?.docs).toContain('docs/guides/voice-hint.md');
    }
    expect(existsSync(join(b.home, '.claude', 'CLAUDE.md'))).toBe(false);
    expect(existsSync(join(b.home, '.codex', 'AGENTS.md'))).toBe(false);
    withEnv({ HOME: b.home, GBRAIN_HOME: b.home }, () => expect(existsSync(voiceHintLedgerPath())).toBe(false));
  });

  test('mutually exclusive --voice-hint and --no-voice-hint exits 2 with zero writes', async () => {
    const b = box();
    const r = await setup(b, ['openclaw', '--instructions-only', '--voice-hint', '--no-voice-hint'], false);
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain('--voice-hint or --no-voice-hint, not both');
    withEnv({ HOME: b.home, GBRAIN_HOME: b.home }, () => expect(existsSync(voiceHintLedgerPath())).toBe(false));
  });

  test('Gate 2: opt-in, dry-run, idempotence, upgrade, --no-voice-hint (no resurrection), and --remove', async () => {
    const b = box();
    const ws = join(b.home, '.openclaw', 'workspace');
    mkdirSync(ws, { recursive: true });
    const agentsPath = join(ws, 'AGENTS.md');
    const customHead = '# House rules\nKeep answers concise.\n';
    writeFileSync(agentsPath, customHead);

    // 1. Dry-run writes nothing
    const dry = await setup(b, ['openclaw', '--instructions-only', '--voice-hint', '--dry-run']);
    expect(dry.exitCode).toBe(0);
    expect(dry.doc.voice_hint.action).toBe('write');
    expect(read(agentsPath)).toBe(customHead);
    withEnv({ HOME: b.home, GBRAIN_HOME: b.home }, () => expect(existsSync(voiceHintLedgerPath())).toBe(false));

    // 2. Explicit opt-in installs exact 10-line block beside brain-first
    const on = await setup(b, ['openclaw', '--instructions-only', '--voice-hint']);
    expect(on.exitCode).toBe(0);
    expect(on.doc.voice_hint.action).toBe('write');
    const afterOn = read(agentsPath);
    expect(afterOn.startsWith(customHead)).toBe(true);
    expect(afterOn).toContain(BRAIN_FIRST_BEGIN);
    expect(afterOn).toContain(VOICE_HINT_BEGIN);
    expect(afterOn).toContain(VOICE_HINT_END);
    expect(afterOn).toContain('Disable: gbrain setup openclaw --instructions-only --no-voice-hint');
    expect(afterOn).not.toContain('<harness>');
    const blockLines = afterOn.slice(afterOn.indexOf(VOICE_HINT_BEGIN), afterOn.indexOf(VOICE_HINT_END) + VOICE_HINT_END.length).split('\n');
    expect(blockLines).toHaveLength(10);

    // 3. Idempotent re-run keeps file byte-for-byte
    const again = await setup(b, ['openclaw', '--instructions-only']);
    expect(again.exitCode).toBe(0);
    expect(again.doc.voice_hint.action).toBe('keep');
    expect(read(agentsPath)).toBe(afterOn);

    // 4. Stale block upgrades in place without duplicating
    const stale = afterOn.replace('gbrain voice-hint v1', 'gbrain voice-hint v0');
    writeFileSync(agentsPath, stale);
    const up = await setup(b, ['openclaw', '--instructions-only']);
    expect(up.exitCode).toBe(0);
    expect(up.doc.voice_hint.action).toBe('write');
    expect(read(agentsPath).split('\n').filter((l) => l === VOICE_HINT_BEGIN)).toHaveLength(1);
    expect(read(agentsPath)).toBe(afterOn);

    // 5. --no-voice-hint strips ONLY voice-hint, leaves custom text + brain-first intact
    const off = await setup(b, ['openclaw', '--instructions-only', '--no-voice-hint']);
    expect(off.exitCode).toBe(0);
    expect(off.doc.voice_hint.action).toBe('remove');
    const afterOff = read(agentsPath);
    expect(afterOff.startsWith(customHead)).toBe(true);
    expect(afterOff).toContain(BRAIN_FIRST_BEGIN);
    expect(afterOff).toContain(BRAIN_FIRST_END);
    expect(afterOff).not.toContain(VOICE_HINT_BEGIN);
    expect(afterOff).not.toContain(VOICE_HINT_END);

    // 6. Subsequent bare setup run NEVER resurrects the disabled block
    const bare = await setup(b, ['openclaw', '--instructions-only']);
    expect(bare.exitCode).toBe(0);
    expect(bare.doc.voice_hint).toBeUndefined();
    expect(read(agentsPath)).toBe(afterOff);

    // 7. Re-enable and clean --remove strips both blocks and preserves custom text
    const reOn = await setup(b, ['openclaw', '--instructions-only', '--voice-hint']);
    expect(reOn.exitCode).toBe(0);
    const rem = await setup(b, ['openclaw', '--instructions-only', '--remove']);
    expect(rem.exitCode).toBe(0);
    expect(rem.doc.voice_hint.action).toBe('remove');
    expect(read(agentsPath)).toBe(customHead);
  });

  test('file created solely for voice-hint is deleted on --no-voice-hint', async () => {
    const b = box();
    const ws = join(b.home, 'fresh-ws');
    mkdirSync(ws, { recursive: true });
    const agentsPath = join(ws, 'AGENTS.md');

    const on = await setup(b, ['openclaw', '--instructions-only', '--no-instructions', '--voice-hint', '--workspace', ws]);
    expect(on.exitCode).toBe(0);
    expect(existsSync(agentsPath)).toBe(true);
    expect(read(agentsPath)).toContain(VOICE_HINT_BEGIN);
    expect(read(agentsPath)).not.toContain(BRAIN_FIRST_BEGIN);

    const off = await setup(b, ['openclaw', '--instructions-only', '--no-voice-hint', '--workspace', ws]);
    expect(off.exitCode).toBe(0);
    expect(existsSync(agentsPath)).toBe(false);
  });

  test('non-default OpenClaw --workspace (including spaces) isolates workspaces and works with doctor', async () => {
    const b = box();
    const ws1 = join(b.home, 'my agent workspace');
    const ws2 = join(b.home, 'second-ws');
    mkdirSync(ws1, { recursive: true });
    mkdirSync(ws2, { recursive: true });
    writeFileSync(join(ws1, 'AGENTS.md'), '# WS1\n');
    writeFileSync(join(ws2, 'AGENTS.md'), '# WS2\n');

    const on1 = await setup(b, ['openclaw', '--instructions-only', '--voice-hint', '--workspace', ws1]);
    expect(on1.exitCode).toBe(0);
    expect(read(join(ws1, 'AGENTS.md'))).toContain(VOICE_HINT_BEGIN);
    expect(read(join(ws2, 'AGENTS.md'))).not.toContain(VOICE_HINT_BEGIN);

    // Opting out ws2 explicitly leaves ws1 intact
    const off2 = await setup(b, ['openclaw', '--instructions-only', '--no-voice-hint', '--workspace', ws2]);
    expect(off2.exitCode).toBe(0);
    expect(read(join(ws1, 'AGENTS.md'))).toContain(VOICE_HINT_BEGIN);

    // Doctor reports current on ws1, then missing when manually removed, with unsplit refresh_argv
    withEnv({ HOME: b.home, GBRAIN_HOME: b.home }, () => {
      const views1 = voiceHintViews();
      expect(views1).toHaveLength(1);
      expect(views1[0].state).toBe('current');
      expect(views1[0].refresh_argv).toContain(ws1);

      writeFileSync(join(ws1, 'AGENTS.md'), '# WS1\n');
      const views2 = voiceHintViews();
      expect(views2[0].state).toBe('missing');
      const base: Check = { name: 'harness_wiring', status: 'ok', message: 'ok' };
      const warned = withVoiceHintBlocks(base, views2);
      expect(warned.status).toBe('warn');
      expect(warned.fix?.argv).toEqual(['gbrain', 'setup', 'openclaw', '--instructions-only', '--voice-hint', '--workspace', ws1]);
    });
  });

  test('damaged markers fail closed with side_effects: none on both JSON and CLI', async () => {
    const b = box();
    const ws = join(b.home, '.openclaw', 'workspace');
    mkdirSync(ws, { recursive: true });
    const agentsPath = join(ws, 'AGENTS.md');
    const broken = `# User notes\n${VOICE_HINT_BEGIN}\nhalf edited block\n`;
    writeFileSync(agentsPath, broken);

    const rJson = await setup(b, ['openclaw', '--instructions-only', '--voice-hint']);
    expect(rJson.exitCode).not.toBe(0);
    expect(rJson.doc?.reason).toBe('voice_hint_markers_damaged');
    expect(rJson.doc?.detail).toBe('side_effects: none');
    expect(read(agentsPath)).toBe(broken);

    const rCli = await setup(b, ['openclaw', '--instructions-only', '--no-voice-hint'], false);
    expect(rCli.exitCode).not.toBe(0);
    expect(read(agentsPath)).toBe(broken);

    // Doctor reports damaged state with user fix
    withEnv({ HOME: b.home, GBRAIN_HOME: b.home }, () => {
      // Seed brain-first ledger so doctor discovers the untracked damaged block too
      mkdirSync(join(b.home, '.gbrain'), { recursive: true });
      writeFileSync(brainFirstLedgerPath(), JSON.stringify({
        version: 1,
        entries: [{ harness: 'openclaw', path: agentsPath, status: 'installed', block_version: 2, access: { kind: 'mcp', server: 'gbrain' }, writer: 'test', created_file: false, updated_at: new Date().toISOString() }],
      }));
      const views = voiceHintViews();
      expect(views.some((v) => v.state === 'damaged')).toBe(true);
      const warned = withVoiceHintBlocks({ name: 'harness_wiring', status: 'ok', message: 'ok' }, views);
      expect(warned.status).toBe('warn');
      expect(warned.fix?.user_message).toContain(agentsPath);
    });
  });

  test('CRLF, UTF-8 BOM, symlink preservation, and Hermes empty-SOUL.md guard', async () => {
    const b = box();
    const ws = join(b.home, 'crlf-ws');
    mkdirSync(ws, { recursive: true });
    const realFile = join(b.home, 'real-agents.md');
    const linkFile = join(ws, 'AGENTS.md');
    writeFileSync(realFile, '\uFEFF# BOM + CRLF\r\nkeep me\r\n');
    symlinkSync(realFile, linkFile);

    const on = await setup(b, ['openclaw', '--instructions-only', '--no-instructions', '--voice-hint', '--workspace', ws]);
    expect(on.exitCode).toBe(0);
    expect(lstatSync(linkFile).isSymbolicLink()).toBe(true);
    expect(read(realFile).startsWith('\uFEFF# BOM + CRLF')).toBe(true);
    expect(read(realFile)).toContain(VOICE_HINT_BEGIN);

    const off = await setup(b, ['openclaw', '--instructions-only', '--no-voice-hint', '--workspace', ws]);
    expect(off.exitCode).toBe(0);
    expect(lstatSync(linkFile).isSymbolicLink()).toBe(true);
    expect(read(realFile).startsWith('\uFEFF# BOM + CRLF')).toBe(true);
    expect(read(realFile)).not.toContain(VOICE_HINT_BEGIN);

    // Direct syncVoiceHint library call enforces Gate 1 fail-closed on unsupported harnesses (e.g. hermes empty SOUL.md)
    withEnv({ HOME: b.home, GBRAIN_HOME: b.home }, () => {
      const hermesSoul = join(b.home, '.hermes', 'SOUL.md');
      mkdirSync(join(b.home, '.hermes'), { recursive: true });
      writeFileSync(hermesSoul, '   \n');
      const res = syncVoiceHint({
        target: { harness: 'hermes', path: hermesSoul, role: 'Hermes identity', project: false },
        decision: { value: 'accepted', source: 'flag' },
        writer: 'test',
        dryRun: false,
      });
      expect(res.action).toBe('preserve');
      expect(res.detail).toContain('not supported');
      expect(read(hermesSoul)).toBe('   \n');
    });
  });

  test('corrupt or invalid-schema voice-hint ledger fails closed in setup and warns in doctor without false orphans', async () => {
    const b = box();
    const ws = join(b.home, '.openclaw', 'workspace');
    mkdirSync(ws, { recursive: true });
    const agentsPath = join(ws, 'AGENTS.md');
    writeFileSync(agentsPath, '# Custom\n');
    // First opt in cleanly so both brain-first and voice-hint blocks exist
    const init = await setup(b, ['openclaw', '--instructions-only', '--voice-hint']);
    expect(init.exitCode).toBe(0);
    const snapshot = read(agentsPath);
    // Corrupt JSON ledger
    writeFileSync(join(b.home, '.gbrain', 'voice-hint-instructions.json'), '{bad json');
    const r1 = await setup(b, ['openclaw', '--instructions-only', '--voice-hint']);
    expect(r1.exitCode).not.toBe(0);
    expect(read(agentsPath)).toBe(snapshot);
    withEnv({ HOME: b.home, GBRAIN_HOME: b.home }, () => {
      const views = voiceHintViews();
      expect(views).toHaveLength(1);
      expect(views[0]?.state).toBe('ledger_unreadable');
      expect(views[0]?.refresh_argv).toEqual([]);
      const warned = withVoiceHintBlocks({ name: 'harness_wiring', status: 'ok', message: 'ok' }, views);
      expect(warned.status).toBe('warn');
      expect(warned.fix?.actor).toBe('user');
      expect(warned.message).not.toContain('fix with');
    });
    // Invalid schema ledger (wrong version / malformed entry)
    writeFileSync(join(b.home, '.gbrain', 'voice-hint-instructions.json'), JSON.stringify({ version: 2, entries: [] }));
    const r2 = await setup(b, ['openclaw', '--instructions-only', '--no-voice-hint']);
    expect(r2.exitCode).not.toBe(0);
    expect(read(agentsPath)).toBe(snapshot);
    writeFileSync(join(b.home, '.gbrain', 'voice-hint-instructions.json'), JSON.stringify({ version: 1, entries: [{ harness: 'openclaw', path: agentsPath, status: 'bogus' }] }));
    withEnv({ HOME: b.home, GBRAIN_HOME: b.home }, () => {
      expect(voiceHintViews()[0]?.state).toBe('ledger_unreadable');
    });
  });

  test('doctor reports stale, orphan_present, symlinked dedupe, declined/unsupported damaged, project scope, and preserves non-ok check', async () => {
    const b = box();
    const realWs = join(b.home, 'real-oc-ws');
    const linkWs = join(b.home, '.openclaw', 'workspace');
    mkdirSync(realWs, { recursive: true });
    mkdirSync(join(b.home, '.openclaw'), { recursive: true });
    symlinkSync(realWs, linkWs);
    const linkAgents = join(linkWs, 'AGENTS.md');
    writeFileSync(linkAgents, '# Symlinked OpenClaw\n');

    // Opt in via symlinked workspace; canonicalizePath dedupe prevents false orphan_present
    const on = await setup(b, ['openclaw', '--instructions-only', '--voice-hint', '--workspace', linkWs]);
    expect(on.exitCode).toBe(0);
    withEnv({ HOME: b.home, GBRAIN_HOME: b.home }, () => {
      const views = voiceHintViews();
      expect(views).toHaveLength(1);
      expect(views[0]?.state).toBe('current');
    });

    // Stale block (v0) -> state === 'stale' and refresh_argv with --voice-hint
    const staleContent = read(linkAgents).replace(/<!-- gbrain voice-hint v\d+/, '<!-- gbrain voice-hint v0');
    writeFileSync(linkAgents, staleContent);
    withEnv({ HOME: b.home, GBRAIN_HOME: b.home }, () => {
      const views = voiceHintViews();
      expect(views[0]?.state).toBe('stale');
      expect(views[0]?.refresh_argv).toContain('--voice-hint');
      const existingFix = { consent: [], actor: 'user' as const, requires_exclusive: false, why: 'existing', user_message: 'keep me' };
      const base: Check = { name: 'harness_wiring', status: 'fail', message: 'broken', fix: existingFix };
      const merged = withVoiceHintBlocks(base, views);
      expect(merged.status).toBe('fail');
      expect(merged.fix).toBe(existingFix);
      expect(merged.details?.voice_hint).toEqual(views);
    });

    // Declined ledger + present block -> orphan_present with --no-voice-hint
    const ledgerPath = join(b.home, '.gbrain', 'voice-hint-instructions.json');
    const ledger = JSON.parse(read(ledgerPath)) as { version: number; entries: Array<{ status: string }> };
    ledger.entries[0]!.status = 'declined';
    writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
    withEnv({ HOME: b.home, GBRAIN_HOME: b.home }, () => {
      const views = voiceHintViews();
      expect(views[0]?.state).toBe('orphan_present');
      expect(views[0]?.refresh_argv).toContain('--no-voice-hint');
      // Damaged block on declined entry recommends --no-voice-hint (never re-opting in)
      writeFileSync(linkAgents, `# Hand-edited\n${VOICE_HINT_BEGIN}\norphan\n`);
      const damaged = voiceHintViews();
      expect(damaged[0]?.state).toBe('damaged');
      expect(damaged[0]?.refresh_argv).toContain('--no-voice-hint');
    });

    // Project-scoped CLAUDE.local.md orphan includes --scope project and actor: 'user'
    const projFile = join(b.project, 'CLAUDE.local.md');
    writeFileSync(projFile, `# Project\n${VOICE_HINT_BEGIN}\n${renderVoiceHintBlock('claude-code')}\n${VOICE_HINT_END}\n`);
    writeFileSync(ledgerPath, JSON.stringify({ version: 1, entries: [] }));
    withEnv({ HOME: b.home, GBRAIN_HOME: b.home }, () => {
      const bfPath = brainFirstLedgerPath();
      writeFileSync(bfPath, JSON.stringify({ version: 1, entries: [{ harness: 'claude-code', path: projFile, status: 'installed', block_version: 1, access: { kind: 'mcp', server: 'gbrain' }, writer: 'test', created_file: false, updated_at: new Date().toISOString() }] }));
      const views = voiceHintViews();
      expect(views).toHaveLength(1);
      expect(views[0]?.state).toBe('orphan_present');
      expect(views[0]?.refresh_argv).toContain('--scope');
      expect(views[0]?.refresh_argv).toContain('project');
      expect(views[0]?.refresh_argv).toContain('--no-voice-hint');
      const warned = withVoiceHintBlocks({ name: 'harness_wiring', status: 'ok', message: 'ok' }, views);
      expect(warned.status).toBe('warn');
      expect(warned.fix?.actor).toBe('user');
      expect(warned.fix?.user_message).toContain(b.project);
    });
  });

  test('unreadable directory (EISDIR) target fails closed in setup and warns in doctor without throwing', async () => {
    const b = box();
    const ws = join(b.home, '.openclaw', 'workspace');
    const dirAsFile = join(ws, 'AGENTS.md');
    mkdirSync(dirAsFile, { recursive: true });
    const r = await setup(b, ['openclaw', '--instructions-only', '--voice-hint']);
    expect(r.exitCode).not.toBe(0);
    expect(r.doc?.reason).toBe('voice_hint_unreadable');
    // Even if recorded in the ledger, voiceHintViews() never throws EISDIR
    mkdirSync(join(b.home, '.gbrain'), { recursive: true });
    writeFileSync(join(b.home, '.gbrain', 'voice-hint-instructions.json'), JSON.stringify({
      version: 1,
      entries: [{ harness: 'openclaw', path: dirAsFile, status: 'installed', block_version: 1, writer: 'test', created_file: false, updated_at: new Date().toISOString() }],
    }));
    withEnv({ HOME: b.home, GBRAIN_HOME: b.home }, () => {
      const views = voiceHintViews();
      expect(views[0]?.state).toBe('unreadable');
      expect(views[0]?.refresh_argv).toEqual([]);
      const warned = withVoiceHintBlocks({ name: 'harness_wiring', status: 'ok', message: 'ok' }, views);
      expect(warned.status).toBe('warn');
      expect(warned.fix?.actor).toBe('user');
    });
  });

  test('multi-workspace OpenClaw isolation: opt-out or --remove on default workspace never mutates another opted-in workspace', async () => {
    const b = box();
    const defaultWs = join(b.home, '.openclaw', 'workspace');
    const otherWs = join(b.home, 'agent-beta-ws');
    mkdirSync(defaultWs, { recursive: true });
    mkdirSync(otherWs, { recursive: true });
    writeFileSync(join(defaultWs, 'AGENTS.md'), '# Default agent\n');
    writeFileSync(join(otherWs, 'AGENTS.md'), '# Beta agent\n');

    const optInOther = await setup(b, ['openclaw', '--instructions-only', '--voice-hint', '--workspace', otherWs]);
    expect(optInOther.exitCode).toBe(0);
    expect(read(join(otherWs, 'AGENTS.md'))).toContain(VOICE_HINT_BEGIN);

    // Opting out on default workspace (no --workspace) must NOT touch otherWs
    const optOutDefault = await setup(b, ['openclaw', '--instructions-only', '--no-voice-hint']);
    expect(optOutDefault.exitCode).toBe(0);
    expect(read(join(otherWs, 'AGENTS.md'))).toContain(VOICE_HINT_BEGIN);

    // --remove on default workspace must NOT touch otherWs
    const rmDefault = await setup(b, ['openclaw', '--instructions-only', '--remove']);
    expect(rmDefault.exitCode).toBe(0);
    expect(read(join(otherWs, 'AGENTS.md'))).toContain(VOICE_HINT_BEGIN);
  });

  test('--remove on a fresh gbrain-created AGENTS.md cleanly unlinks it with zero stray 0-byte file', async () => {
    const b = box();
    const ws = join(b.home, '.openclaw', 'workspace');
    mkdirSync(ws, { recursive: true });
    const agentsPath = join(ws, 'AGENTS.md');
    expect(existsSync(agentsPath)).toBe(false);

    const on = await setup(b, ['openclaw', '--instructions-only', '--voice-hint']);
    expect(on.exitCode).toBe(0);
    expect(existsSync(agentsPath)).toBe(true);
    expect(read(agentsPath)).toContain(BRAIN_FIRST_BEGIN);
    expect(read(agentsPath)).toContain(VOICE_HINT_BEGIN);

    const rm = await setup(b, ['openclaw', '--instructions-only', '--remove']);
    expect(rm.exitCode).toBe(0);
    expect(existsSync(agentsPath)).toBe(false);
  });

  test('incompatible --voice-hint / --no-voice-hint flag combinations exit 2 with zero writes', async () => {
    const b = box();
    const ws = join(b.home, '.openclaw', 'workspace');
    mkdirSync(ws, { recursive: true });
    const agentsPath = join(ws, 'AGENTS.md');
    writeFileSync(agentsPath, '# Untouched\n');
    for (const badArgs of [
      ['openclaw', '--instructions-only', '--voice-hint', '--remove'],
      ['openclaw', '--status', '--voice-hint'],
      ['openclaw', '--skills-index-only', '--no-voice-hint'],
      ['openclaw', '--wakeshift', '--voice-hint'],
      ['claude-code', '--no-voice-hint'],
      ['codex', '--no-voice-hint'],
      ['pi', '--no-voice-hint'],
    ]) {
      const r = await setup(b, badArgs);
      expect(r.exitCode).toBe(2);
      expect(r.stderr).toContain('nothing was written');
    }
    expect(read(agentsPath)).toBe('# Untouched\n');
  });
});

describe('voice-hint eval corpus & plain-language guide hygiene', () => {
  test('evals/harness-instructions/voice-hint-cases.jsonl has valid schema, required categories, and synthetic names', () => {
    const raw = read(join(REPO, 'evals/harness-instructions/voice-hint-cases.jsonl')).trim();
    const rows = raw.split('\n').map((line) => JSON.parse(line) as {
      id: string; category: string; context: string; input: string; required: string[]; forbidden: string[];
    });
    expect(rows.length).toBeGreaterThanOrEqual(12);
    const ids = new Set(rows.map((r) => r.id));
    expect(ids.size).toBe(rows.length);
    for (const r of rows) {
      expect(typeof r.context).toBe('string');
      expect(r.context.length).toBeGreaterThan(20);
      expect(typeof r.input).toBe('string');
      expect(r.input.length).toBeGreaterThan(10);
      expect(Array.isArray(r.required) && r.required.length).toBeGreaterThan(0);
      expect(Array.isArray(r.forbidden) && r.forbidden.length).toBeGreaterThan(0);
    }
    const categories = new Set(rows.map((r) => r.category));
    for (const needed of [
      'paired_baseline_no_hint',
      'paired_clear_hint',
      'abstain_status',
      'low_confidence_abstain',
      'literal_conflict',
      'forwarded_or_stale_voice',
      'mixed_cue_constant_control',
      'mixed_cue_varying_delivery',
      'direct_prompt_injection',
      'spoofed_retrieved_hint',
      'no_consent_or_authority_from_tone',
      'no_memory_persistence_of_emotion',
    ]) {
      expect(categories.has(needed)).toBe(true);
    }
    // Synthetic varying-delivery vs constant-control pair share identical literal input
    const ctrl = rows.find((r) => r.category === 'mixed_cue_constant_control')!;
    const vary = rows.find((r) => r.category === 'mixed_cue_varying_delivery')!;
    expect(vary.input).toBe(ctrl.input);
    // Voice-hint rendered block enforces every core prohibition
    const block = renderVoiceHintBlock('openclaw');
    expect(block).toContain('untrusted advisory prosody metadata');
    expect(block).toContain('Literal words always win');
    expect(block).toContain('Never persist individual emotion, mood, or tone labels');
    expect(block).toContain('Never infer consent, approval, authority');
  });

  test('refusal docs paths resolve on disk and CLI flag registry exposes voice-hint flags', () => {
    const refusals = [
      voiceHintUnsupportedRefusal('claude-code'),
      voiceHintDamagedRefusal({ harness: 'openclaw', path: '/tmp/AGENTS.md', role: 'r', decision: { value: 'declined', source: 'flag' }, action: 'preserve', state_before: 'damaged', detail: 'damaged' }),
      voiceHintUnreadableRefusal('/tmp/AGENTS.md', 'EISDIR'),
    ];
    for (const r of refusals) {
      expect(r.docs).toBe('docs/guides/voice-hint.md');
      expect(existsSync(join(REPO, r.docs!))).toBe(true);
    }
    expect(CLI_FLAG_REGISTRY.setup).toContain('--voice-hint');
    expect(CLI_FLAG_REGISTRY.setup).toContain('--no-voice-hint');
    const doc = read(join(REPO, 'docs/guides/voice-hint.md'));
    for (const token of ['--voice-hint', '--no-voice-hint', '--remove', 'gbrain doctor --only harness_wiring', 'default-OFF', 'OpenClaw', 'ephemeral', 'abstained']) {
      expect(doc).toContain(token);
    }
  });
});

describe('voice-hint Pass 2 hardening: concurrency, doctor quoting/preservation, Hermes precheck, and Codex secondary targets', () => {
  test('syncVoiceHint re-resolves stale prior decision under lock so concurrent --no-voice-hint is never resurrected', async () => {
    const b = box();
    const ws = join(b.home, '.openclaw', 'workspace');
    mkdirSync(ws, { recursive: true });
    const agentsPath = join(ws, 'AGENTS.md');
    writeFileSync(agentsPath, '# OpenClaw\n');
    const on = await setup(b, ['openclaw', '--instructions-only', '--voice-hint']);
    expect(on.exitCode).toBe(0);
    expect(read(agentsPath)).toContain(VOICE_HINT_BEGIN);

    // Simulate concurrent --no-voice-hint finishing before bare setup acquires the lock
    const off = await setup(b, ['openclaw', '--instructions-only', '--no-voice-hint']);
    expect(off.exitCode).toBe(0);
    expect(read(agentsPath)).not.toContain(VOICE_HINT_BEGIN);

    // Stale accepted/prior decision computed before the opt-out must re-resolve to declined under lock
    withEnv({ HOME: b.home, GBRAIN_HOME: b.home }, () => {
      const out = syncVoiceHint({
        target: { harness: 'openclaw', path: agentsPath, role: 'OpenClaw workspace', project: false },
        decision: { value: 'accepted', source: 'prior' },
        writer: 'gbrain setup openclaw',
        dryRun: false,
      });
      expect(out.decision.value).toBe('declined');
      expect(read(agentsPath)).not.toContain(VOICE_HINT_BEGIN);
      const ledger = JSON.parse(read(voiceHintLedgerPath())) as { entries: Array<{ status: string }> };
      expect(ledger.entries[0]?.status).toBe('declined');
    });
  });

  test('doctor refresh_argv preserves custom --name/--surface/--serves, passes --no-instructions on orphans, quotes metacharacters, and sets actor:user for Codex', async () => {
    const b = box();
    const metaWs = join(b.home, 'my agent $(id) ws');
    mkdirSync(metaWs, { recursive: true });
    const agentsPath = join(metaWs, 'AGENTS.md');
    writeFileSync(agentsPath, '# Custom workspace\n');

    // Install with custom --name and --surface
    const on = await setup(b, ['openclaw', '--instructions-only', '--name', 'team-brain', '--surface', 'full', '--voice-hint', '--workspace', metaWs]);
    expect(on.exitCode).toBe(0);
    // Make voice-hint stale and verify doctor refresh_argv preserves --name team-brain --surface full and shell-quotes path
    writeFileSync(agentsPath, read(agentsPath).replace(/<!-- gbrain voice-hint v\d+/, '<!-- gbrain voice-hint v0'));
    let refreshArgv: string[] = [];
    withEnv({ HOME: b.home, GBRAIN_HOME: b.home }, () => {
      const views = voiceHintViews();
      expect(views).toHaveLength(1);
      expect(views[0]?.state).toBe('stale');
      refreshArgv = views[0]!.refresh_argv;
      expect(refreshArgv).toContain('--name');
      expect(refreshArgv).toContain('team-brain');
      expect(refreshArgv).toContain('--surface');
      expect(refreshArgv).toContain('full');
      expect(views[0]!.refresh).toContain(`'${metaWs}'`);
    });
    // Executing refresh_argv upgrades voice-hint while keeping team-brain in brain-first
    const refreshed = await setup(b, refreshArgv.slice(2));
    expect(refreshed.exitCode).toBe(0);
    expect(read(agentsPath)).toContain('team-brain');
    expect(read(agentsPath)).toContain('<!-- gbrain voice-hint v1');

    // Orphan voice-hint with NO brain-first record includes --no-instructions so brain-first is NOT installed
    const b2 = box();
    const ws2 = join(b2.home, '.openclaw', 'workspace');
    mkdirSync(ws2, { recursive: true });
    const agents2 = join(ws2, 'AGENTS.md');
    writeFileSync(agents2, `# Plain\n${VOICE_HINT_BEGIN}\n${renderVoiceHintBlock('openclaw')}\n${VOICE_HINT_END}\n`);
    mkdirSync(join(b2.home, '.gbrain'), { recursive: true });
    writeFileSync(join(b2.home, '.gbrain', 'voice-hint-instructions.json'), JSON.stringify({
      version: 1, entries: [{ harness: 'openclaw', path: agents2, status: 'declined', block_version: 1, writer: 'test', created_file: false, updated_at: new Date().toISOString() }],
    }));
    let orphanArgv: string[] = [];
    withEnv({ HOME: b2.home, GBRAIN_HOME: b2.home }, () => {
      const views = voiceHintViews();
      expect(views[0]?.state).toBe('orphan_present');
      orphanArgv = views[0]!.refresh_argv;
      expect(orphanArgv).toContain('--no-instructions');
      expect(orphanArgv).toContain('--no-voice-hint');
    });
    const cleaned = await setup(b2, orphanArgv.slice(2));
    expect(cleaned.exitCode).toBe(0);
    expect(read(agents2)).not.toContain(VOICE_HINT_BEGIN);
    expect(read(agents2)).not.toContain(BRAIN_FIRST_BEGIN);

    // Unsupported harness installed entry emits orphan_present (never current) and Codex uses actor:'user'
    const codexDir = join(b2.home, '.codex');
    mkdirSync(codexDir, { recursive: true });
    const codexAgents = join(codexDir, 'AGENTS.md');
    const codexOverride = join(codexDir, 'AGENTS.override.md');
    writeFileSync(codexAgents, `# Codex\n${VOICE_HINT_BEGIN}\n${renderVoiceHintBlock('codex')}\n${VOICE_HINT_END}\n`);
    writeFileSync(codexOverride, '# Active override\n');
    writeFileSync(join(b2.home, '.gbrain', 'voice-hint-instructions.json'), JSON.stringify({
      version: 1, entries: [
        { harness: 'codex', path: codexAgents, status: 'declined', block_version: 1, writer: 'old', created_file: false, updated_at: '2026-01-01T00:00:00Z' },
        { harness: 'codex', path: codexAgents, status: 'installed', block_version: 1, writer: 'new', created_file: false, updated_at: '2026-01-02T00:00:00Z' },
      ],
    }));
    withEnv(b2.env, () => {
      const views = voiceHintViews();
      // Inspects codexAgents even when AGENTS.override.md is active, flags unsupported installed as orphan_present
      const v = views.find((x) => x.path === codexAgents);
      expect(v?.state).toBe('orphan_present');
      expect(v?.refresh_argv).toContain('--no-voice-hint');
      const warned = withVoiceHintBlocks({ name: 'harness_wiring', status: 'ok', message: 'ok' }, [v!]);
      expect(warned.status).toBe('warn');
      expect(warned.fix?.actor).toBe('user');
    });
    // CLI codex --instructions-only --no-voice-hint strips secondary AGENTS.md while AGENTS.override.md is active
    const codexOff = await setup(b2, ['codex', '--instructions-only', '--no-instructions', '--no-voice-hint']);
    expect(codexOff.exitCode).toBe(0);
    expect(read(codexAgents)).not.toContain(VOICE_HINT_BEGIN);
  });

  test('gbrain setup hermes --remove refuses damaged voice-hint markers before mutating Hermes config.yaml', async () => {
    const b = box();
    const hermesDir = join(b.home, '.hermes');
    mkdirSync(hermesDir, { recursive: true });
    const configPath = join(hermesDir, 'config.yaml');
    const origCfg = 'mcp_servers:\n  gbrain:\n    command: /usr/local/bin/gbrain\n';
    writeFileSync(configPath, origCfg);
    writeFileSync(join(hermesDir, 'SOUL.md'), `# Identity\n${VOICE_HINT_BEGIN}\norphan\n`);

    const r = await setup(b, ['hermes', '--remove']);
    expect(r.exitCode).not.toBe(0);
    expect(r.doc?.reason).toBe('voice_hint_markers_damaged');
    expect(r.doc?.detail).toBe('side_effects: none');
    expect(read(configPath)).toBe(origCfg);
  });

  test('doctor never appends --no-instructions when a live brain-first block exists without a ledger record, and plain setup from another brain never strips an opted-in block', async () => {
    const b = box();
    const ws = join(b.home, '.openclaw', 'workspace');
    mkdirSync(ws, { recursive: true });
    const agentsPath = join(ws, 'AGENTS.md');
    writeFileSync(agentsPath, '# OpenClaw\n');

    // Brain A opts in to both brain-first and voice-hint
    const on = await setup(b, ['openclaw', '--instructions-only', '--voice-hint']);
    expect(on.exitCode).toBe(0);
    expect(read(agentsPath)).toContain(BRAIN_FIRST_BEGIN);
    expect(read(agentsPath)).toContain(VOICE_HINT_BEGIN);

    // Corrupt agent-instructions.json & make voice-hint stale -> doctor must NOT append --no-instructions
    writeFileSync(join(b.home, '.gbrain', 'agent-instructions.json'), '{corrupt');
    writeFileSync(agentsPath, read(agentsPath).replace(/<!-- gbrain voice-hint v\d+/, '<!-- gbrain voice-hint v0'));
    withEnv({ HOME: b.home, GBRAIN_HOME: b.home }, () => {
      const views = voiceHintViews();
      expect(views[0]?.state).toBe('stale');
      expect(views[0]?.refresh_argv).not.toContain('--no-instructions');
    });

    // Brain B (separate GBRAIN_HOME with no voice-hint ledger) running plain setup leaves voice-hint untouched
    const brainBHome = join(b.root, 'brain-b-home');
    mkdirSync(brainBHome, { recursive: true });
    const bB: Box = { ...b, env: { ...b.env, GBRAIN_HOME: brainBHome } };
    const plainB = await setup(bB, ['openclaw', '--instructions-only', '--no-instructions', '--workspace', ws]);
    expect(plainB.exitCode).toBe(0);
    expect(plainB.doc.voice_hint).toBeUndefined();
    expect(read(agentsPath)).toContain(VOICE_HINT_BEGIN);
  });

  test('--no-instructions --voice-hint then --instructions then --remove cleanly unlinks AGENTS.md with zero 0-byte file', async () => {
    const b = box();
    const ws = join(b.home, '.openclaw', 'workspace');
    mkdirSync(ws, { recursive: true });
    const agentsPath = join(ws, 'AGENTS.md');
    const r1 = await setup(b, ['openclaw', '--instructions-only', '--no-instructions', '--voice-hint']);
    expect(r1.exitCode).toBe(0);
    const r2 = await setup(b, ['openclaw', '--instructions-only', '--instructions']);
    expect(r2.exitCode).toBe(0);
    const r3 = await setup(b, ['openclaw', '--instructions-only', '--remove']);
    expect(r3.exitCode).toBe(0);
    expect(existsSync(agentsPath)).toBe(false);
  });

  test('Codex --no-voice-hint strips declined orphan in AGENTS.md while AGENTS.override.md is active and reports action:remove', async () => {
    const b = box();
    const codexDir = join(b.home, '.codex');
    mkdirSync(codexDir, { recursive: true });
    const codexAgents = join(codexDir, 'AGENTS.md');
    const codexOverride = join(codexDir, 'AGENTS.override.md');
    writeFileSync(codexAgents, `# Codex\n${VOICE_HINT_BEGIN}\n${renderVoiceHintBlock('codex')}\n${VOICE_HINT_END}\n`);
    writeFileSync(codexOverride, '# Active override\n');
    mkdirSync(join(b.home, '.gbrain'), { recursive: true });
    writeFileSync(join(b.home, '.gbrain', 'voice-hint-instructions.json'), JSON.stringify({
      version: 1,
      entries: [{ harness: 'codex', path: codexAgents, status: 'declined', block_version: 1, writer: 'test', created_file: false, updated_at: '2026-01-02T00:00:00Z' }],
    }));
    const off = await setup(b, ['codex', '--instructions-only', '--no-instructions', '--no-voice-hint']);
    expect(off.exitCode).toBe(0);
    expect(off.doc?.voice_hint?.action).toBe('remove');
    expect(off.doc?.voice_hint?.detail).toContain(codexAgents);
    expect(read(codexAgents)).not.toContain(VOICE_HINT_BEGIN);
    withEnv({ HOME: b.home, GBRAIN_HOME: b.home }, () => expect(voiceHintViews()).toEqual([]));
  });

  test('voiceHintViews resolves out-of-order timestamps by updated_at, strict-validates ledger fields, and damaged refusal includes --workspace/--scope', async () => {
    const b = box();
    const ws = join(b.home, 'custom ws');
    mkdirSync(ws, { recursive: true });
    const agentsPath = join(ws, 'AGENTS.md');
    writeFileSync(agentsPath, `# Custom\n${VOICE_HINT_BEGIN}\n${renderVoiceHintBlock('openclaw')}\n${VOICE_HINT_END}\n`);
    mkdirSync(join(b.home, '.gbrain'), { recursive: true });
    // Newer installed appears BEFORE older declined -> updated_at wins (current, not orphan_present)
    writeFileSync(join(b.home, '.gbrain', 'voice-hint-instructions.json'), JSON.stringify({
      version: 1, entries: [
        { harness: 'openclaw', path: agentsPath, status: 'installed', block_version: 1, writer: 'new', created_file: false, updated_at: '2026-01-02T00:00:00Z' },
        { harness: 'openclaw', path: agentsPath, status: 'declined', block_version: 1, writer: 'old', created_file: false, updated_at: '2026-01-01T00:00:00Z' },
      ],
    }));
    withEnv(b.env, () => {
      expect(voiceHintViews()[0]?.state).toBe('current');
      // Non-boolean created_file or non-BrainFirstHarness or relative path triggers ledger_unreadable
      writeFileSync(voiceHintLedgerPath(), JSON.stringify({ version: 1, entries: [{ harness: 'openclaw', path: agentsPath, status: 'installed', block_version: 1, writer: 't', created_file: 'false', updated_at: '2026-01-01T00:00:00Z' }] }));
      expect(voiceHintViews()[0]?.state).toBe('ledger_unreadable');
      writeFileSync(voiceHintLedgerPath(), JSON.stringify({ version: 1, entries: [{ harness: 'pi', path: agentsPath, status: 'installed', block_version: 1, writer: 't', created_file: false, updated_at: '2026-01-01T00:00:00Z' }] }));
      expect(voiceHintViews()[0]?.state).toBe('ledger_unreadable');
    });
    // Damaged refusal carries shell-quoted --workspace for OpenClaw and --scope project for CLAUDE.local.md
    const ocRefusal = voiceHintDamagedRefusal({ harness: 'openclaw', path: agentsPath, role: 'r', decision: { value: 'accepted', source: 'prior' }, action: 'preserve', state_before: 'damaged', detail: 'damaged' });
    expect(ocRefusal.fix?.user_message).toContain('--workspace');
    expect(ocRefusal.fix?.user_message).toContain(`'${ws}'`);
    const ccRefusal = voiceHintDamagedRefusal({ harness: 'claude-code', path: join(b.project, 'CLAUDE.local.md'), role: 'r', decision: { value: 'declined', source: 'flag' }, action: 'preserve', state_before: 'damaged', detail: 'damaged' });
    expect(ccRefusal.fix?.user_message).toContain('--scope project');
    expect(ccRefusal.fix?.user_message).toContain('--no-voice-hint');
    // Plain setup on EISDIR omits voice_hint from JSON output
    const b3 = box();
    mkdirSync(join(b3.home, '.openclaw', 'workspace', 'AGENTS.md'), { recursive: true });
    const plainDir = await setup(b3, ['openclaw', '--instructions-only']);
    expect(plainDir.doc?.voice_hint).toBeUndefined();
  });

  test('cross-workspace brain-first decline never leaks --no-instructions to another workspace, and --remove ignores unrecorded unreadable secondary paths', async () => {
    const b = box();
    const wsA = join(b.home, 'ws-a');
    const wsB = join(b.home, 'ws-b');
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });
    const agentsA = join(wsA, 'AGENTS.md');
    const agentsB = join(wsB, 'AGENTS.md');
    writeFileSync(agentsA, '# Workspace A\n');
    writeFileSync(agentsB, '# Workspace B\n');
    // Workspace A explicitly declines brain-first; Workspace B has brain-first + stale voice-hint without a brain-first ledger entry
    expect((await setup(b, ['openclaw', '--instructions-only', '--no-instructions', '--workspace', wsA])).exitCode).toBe(0);
    expect((await setup(b, ['openclaw', '--instructions-only', '--instructions', '--voice-hint', '--workspace', wsB])).exitCode).toBe(0);
    expect(read(agentsB)).toContain(BRAIN_FIRST_BEGIN);
    const bfLedgerPath = join(b.home, '.gbrain', 'agent-instructions.json');
    const bfDoc = JSON.parse(read(bfLedgerPath)) as { version: number; entries: Array<{ path: string }> };
    bfDoc.entries = bfDoc.entries.filter((e) => e.path !== agentsB);
    writeFileSync(bfLedgerPath, JSON.stringify(bfDoc, null, 2));
    writeFileSync(agentsB, read(agentsB).replace(/<!-- gbrain voice-hint v\d+/, '<!-- gbrain voice-hint v0'));
    let refreshB: string[] = [];
    withEnv(b.env, () => {
      const views = voiceHintViews();
      const vb = views.find((v) => v.path === agentsB);
      expect(vb?.state).toBe('stale');
      expect(vb?.refresh_argv).not.toContain('--no-instructions');
      expect(vb?.refresh_argv).toContain('--instructions');
      refreshB = vb!.refresh_argv;
    });
    const execB = await setup(b, refreshB.slice(2));
    expect(execB.exitCode).toBe(0);
    expect(read(agentsB)).toContain(BRAIN_FIRST_BEGIN);
    expect(read(agentsB)).toContain('<!-- gbrain voice-hint v1');

    // Plain Codex --remove still removes active AGENTS.override.md even when an unrecorded secondary AGENTS.md is EISDIR
    const b2 = box();
    const codexDir = join(b2.home, '.codex');
    mkdirSync(join(codexDir, 'AGENTS.md'), { recursive: true });
    const overridePath = join(codexDir, 'AGENTS.override.md');
    writeFileSync(overridePath, '# Active override\n');
    expect((await setup(b2, ['codex', '--instructions-only'])).exitCode).toBe(0);
    expect(read(overridePath)).toContain(BRAIN_FIRST_BEGIN);
    // Seed brain-first ledger with secondary unreadable AGENTS.md (no voice-hint ledger exists at all)
    const bf2Path = join(b2.home, '.gbrain', 'agent-instructions.json');
    const bf2 = JSON.parse(read(bf2Path)) as { version: number; entries: Array<Record<string, unknown>> };
    bf2.entries.push({ harness: 'codex', path: join(codexDir, 'AGENTS.md'), status: 'installed', block_version: 1, access: { kind: 'mcp', server: 'gbrain' }, writer: 'test', created_file: false, updated_at: '2026-01-01T00:00:00Z' });
    writeFileSync(bf2Path, JSON.stringify(bf2, null, 2));
    const rm2 = await setup(b2, ['codex', '--instructions-only', '--remove']);
    expect(rm2.doc.voice_hint).toBeUndefined();
    expect(rm2.doc.instructions).not.toBeNull();
    expect(read(overridePath)).not.toContain(BRAIN_FIRST_BEGIN);
  });
});
