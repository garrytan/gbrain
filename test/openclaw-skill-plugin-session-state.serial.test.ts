/**
 * GBRA-435: session classes and the session-start brief of the generated
 * gbrain-skill-resolver OpenClaw plugin, part 2 of 2 (part 1 is
 * openclaw-skill-plugin-session-classes.serial.test.ts; the rest of the plugin
 * is openclaw-skill-plugin.serial.test.ts; fixture:
 * test/helpers/openclaw-skill-plugin-fixture.ts).
 *
 * Protects: pin refreshes, agent-off runs and concurrent setups take the
 * state lock, never break a live holder's lock and never lose another run's
 * change (GST-4004, GST-4068); a turn log past the read cap is read from its
 * end; a retried briefed turn carries the brief once and the brief ledger
 * compacts; conversation pins wait for a refresh after a catalog rebuild, and
 * a rebuild inside the refresh cooldown gets one trailing refresh; sandboxed
 * and workspace-only agents read no host path; an owner block is withdrawn on
 * a later conversation turn; and --owner-skill keeps a skill out of
 * conversations by name.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';
import { OPENCLAW_LOG_READ_CAP, openclawAgentPolicy, readOpenclawLogTail } from '../src/core/setup/openclaw-skill-plugin.ts';
import { OPENCLAW_SKILL_PLUGIN_CODE_VERSION } from '../src/core/setup/openclaw-skill-plugin-code.ts';
import { NODE, cleanupBoxes, skill, box, setup, expectExit, calls, gbrainHome, statePath, pluginDir, readState, holdStateLock, takeStateLock, holdOpenclaw, OWNER, WITHDRAWN, CONVERSATION, drive, logLines, ownerSkill, pin, tempRoot } from './helpers/openclaw-skill-plugin-fixture.ts';

setDefaultTimeout(120_000);
afterAll(cleanupBoxes);

describe.skipIf(!NODE)('session classes and the session-start brief', () => {
  test('GST-4004: a pin refresh and turning one agent off both take the state lock: a held lock writes nothing and says so, and a dead run\'s lock is free', async () => {
    const b = box();
    const ops = join(b.state, 'workspace-ops');
    skill(join(ops, 'skills'), 'ops-runbook', 'Use when you run the ops runbook');
    writeFileSync(join(b.state, 'openclaw.json'), JSON.stringify({ agents: { list: [{ id: 'main', workspace: join(b.state, 'workspace') }, { id: 'ops', workspace: ops }] } }));
    const ws = ['--workspace', join(b.state, 'workspace')];
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--all-agents', ...ws]), 0);
    const before = readFileSync(statePath(b), 'utf8');
    const holder = await holdStateLock(b, 'held');
    const pin = await runCli(['skills', 'pin', 'add', 'deploy-service', '--catalog', 'openclaw-main', '--json'], { env: b.env, timeoutMs: 110_000 });
    expect(pin.exitCode, pin.stdout + pin.stderr).toBe(0);
    const pinDoc = JSON.parse(pin.stdout);
    expect(pinDoc.openclaw_refresh_pending.user_message).toContain('gbrain setup openclaw --skills-index-only');
    expect(pinDoc.openclaw_agents_updated).toBeUndefined();
    expect(readFileSync(statePath(b), 'utf8')).toBe(before);
    const off = await setup(b, ['--skill-loading', 'off', '--agent', 'ops', ...ws]);
    expect(off.exitCode, off.stdout + off.stderr).not.toBe(0);
    expect(off.stdout + off.stderr).toContain('.lock for more than 10 seconds');
    expect(readFileSync(statePath(b), 'utf8')).toBe(before);
    holder.proc.kill('SIGKILL');
    await holder.proc.exited;
    const pin2 = await runCli(['skills', 'pin', 'add', 'deploy-service', '--catalog', 'openclaw-main', '--json'], { env: b.env, timeoutMs: 110_000 });
    expect(pin2.exitCode, pin2.stdout + pin2.stderr).toBe(0);
    expect(JSON.parse(pin2.stdout).openclaw_agents_updated).toContain('main');
    expect(readState(b).agents.main.pinned_ids).toEqual(['deploy-service']);
    const dead = await holdStateLock(b, 'dead');
    dead.proc.kill('SIGKILL');
    await dead.proc.exited;
    expectExit(await setup(b, ['--skill-loading', 'off', '--agent', 'ops', ...ws]), 0);
    expect(readState(b).agents.ops.mode).toBe('off');
    expect(readState(b).agents.main.mode).toBe('live');
  }, 240_000);

  test('GST-4068: a run never breaks the state lock of a live holder, however old its lock file is, and refuses after 10 seconds instead', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const paused = await holdStateLock(b, 'paused');
    const lock = statePath(b) + '.lock';
    utimesSync(lock, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
    expect(takeStateLock(b)).toBe('null');
    expect(await paused.release()).toBe('"held"');
    expect(takeStateLock(b)).toBe('"entered"');
  });

  test('GST-4068: a pin added while setup probes the host is kept: setup renders the pins from config.json under the state lock, not before it', async () => {
    const b = box();
    const ops = join(b.state, 'workspace-ops');
    skill(join(ops, 'skills'), 'ops-runbook', 'Use when you run the ops runbook');
    writeFileSync(join(b.state, 'openclaw.json'), JSON.stringify({ agents: { list: [{ id: 'main', workspace: join(b.state, 'workspace') }, { id: 'ops', workspace: ops }] } }));
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--all-agents', '--workspace', join(b.state, 'workspace')]), 0);
    expect(readState(b).agents.main.pinned_ids).toEqual([]);
    const hold = holdOpenclaw(b, '"agentId":"ops"', 'pins');
    const refresh = runCli(['setup', 'openclaw', '--skills-index-only', '--json'], { env: { ...b.env, ...hold.env }, timeoutMs: 110_000 });
    await hold.reached(refresh);
    const pin = await runCli(['skills', 'pin', 'add', 'deploy-service', '--catalog', 'openclaw-main', '--json'], { env: b.env, timeoutMs: 110_000 });
    expect(pin.exitCode, pin.stdout + pin.stderr).toBe(0);
    expect(readState(b).agents.main.pinned_ids).toEqual(['deploy-service']);
    hold.go();
    const r = await refresh;
    expect(r.exitCode, r.stdout + r.stderr).toBe(0);
    expect(readState(b).agents.main).toMatchObject({ pinned_ids: ['deploy-service'] });
    expect(readState(b).agents.main.pinned_block).toContain('deploy-service');
  }, 240_000);

  test('GST-4068: two --owner-skill runs at once keep both restrictions: each run applies its own additions and removals to the newest list under the state lock', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const hold = holdOpenclaw(b, 'skills.status', 'owner');
    const first = setup(b, ['--skill-loading', 'resolve', '--owner-skill', 'email-triage'], hold.env);
    await hold.reached(first);
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--owner-skill', 'calendar-sync']), 0);
    expect(readState(b).agents.main.owner_skill_ids).toEqual(['calendar-sync']);
    hold.go();
    expectExit(await first, 0);
    expect(readState(b).agents.main.owner_skill_ids).toEqual(['calendar-sync', 'email-triage']);
    const removal = holdOpenclaw(b, 'skills.status', 'owner-removal');
    const remove = setup(b, ['--skill-loading', 'resolve', '--no-owner-skill', 'email-triage'], removal.env);
    await removal.reached(remove);
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--owner-skill', 'deploy-service']), 0);
    removal.go();
    expectExit(await remove, 0);
    expect(readState(b).agents.main.owner_skill_ids).toEqual(['calendar-sync', 'deploy-service']);
  }, 240_000);

  test('GST-4068: turning the last agent off while another setup turns a second agent on never loses that agent: the off run decides and uninstalls under the state lock, and the other run installs the plugin again', async () => {
    const b = box();
    const ops = join(b.state, 'workspace-ops');
    skill(join(ops, 'skills'), 'ops-runbook', 'Use when you run the ops runbook');
    writeFileSync(join(b.state, 'openclaw.json'), JSON.stringify({ agents: { list: [{ id: 'main', workspace: join(b.state, 'workspace') }, { id: 'ops', workspace: ops }] } }));
    const ws = ['--workspace', join(b.state, 'workspace')];
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--agent', 'main', ...ws]), 0);
    expect(Object.keys(readState(b).agents)).toEqual(['main']);
    const hold = holdOpenclaw(b, 'plugins uninstall', 'teardown');
    const off = setup(b, ['--skill-loading', 'off', '--agent', 'main', ...ws], hold.env);
    await hold.reached(off);
    const on = setup(b, ['--skill-loading', 'resolve', '--agent', 'ops', ...ws]);
    await Promise.race([on, Bun.sleep(3000)]);
    hold.go();
    expectExit(await off, 0);
    expectExit(await on, 0);
    const st = readState(b);
    expect(st.agents.ops.mode).toBe('live');
    expect(st.agents.main?.mode ?? 'off').toBe('off');
    expect(existsSync(join(pluginDir(b), 'index.js'))).toBe(true);
    const log = calls(b);
    expect(log.findLastIndex((l) => l.startsWith('plugins install'))).toBeGreaterThan(log.findLastIndex((l) => l.startsWith('plugins uninstall')));
  }, 240_000);

  test('GST-4004: a daily turn log past the read cap is read from its end, so the newest turn still counts', () => {
    const dir = tempRoot('gbrain-openclaw-tail-');
    const file = join(dir, 'openclaw-2026-01-01.jsonl');
    const last = JSON.stringify({ at: new Date().toISOString(), agent: 'main', plugin: '9', outcome: 'no_match' }) + '\n';
    writeFileSync(file, 'x'.repeat(OPENCLAW_LOG_READ_CAP + 1000) + '\n' + last);
    const tail = readOpenclawLogTail(file);
    expect(Buffer.byteLength(tail)).toBe(OPENCLAW_LOG_READ_CAP);
    expect(tail.endsWith(last)).toBe(true);
  });

  test('GST-4004: a multi-agent run that gives settings but skips a live agent for a failed catalog fails closed and names the agent, and the other agent still gets them', async () => {
    const b = box();
    const ops = join(b.state, 'workspace-ops');
    skill(join(ops, 'skills'), 'ops-runbook', 'Use when you run the ops runbook');
    const cfg = join(b.state, 'openclaw.json');
    writeFileSync(cfg, JSON.stringify({ agents: { list: [{ id: 'main', workspace: join(b.state, 'workspace') }, { id: 'ops', workspace: ops }] } }));
    const ws = ['--workspace', join(b.state, 'workspace')];
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--all-agents', ...ws]), 0);
    expect(readState(b).agents.ops.mode).toBe('live');
    rmSync(join(ops, 'skills'), { recursive: true, force: true });
    const r = await setup(b, ['--skill-loading', 'resolve', '--all-agents', '--require-owner-sender', ...ws]);
    expect(r.exitCode, r.stdout + r.stderr).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('skill_resolver_setup_incomplete');
    expect(r.stdout + r.stderr).toContain('agent ops');
    expect(readState(b).agents.main.require_owner_sender).toBe(true);
    expect(readState(b).agents.ops.require_owner_sender).toBeUndefined();
    expectExit(await runCli(['setup', 'openclaw', '--skills-index-only', '--json'], { env: b.env, timeoutMs: 110_000 }), 0);
  });

  test('GST-4377: a multi-agent run that asks for the send guard but skips an agent with no skill directory fails closed and names it', async () => {
    const b = box();
    const ops = join(b.state, 'workspace-ops');
    mkdirSync(ops, { recursive: true });
    writeFileSync(join(b.state, 'openclaw.json'), JSON.stringify({ agents: { list: [{ id: 'main', workspace: join(b.state, 'workspace') }, { id: 'ops', workspace: ops }] } }));
    const r = await setup(b, ['--skill-loading', 'resolve', '--all-agents', '--send-guard', 'ask', '--workspace', join(b.state, 'workspace')]);
    expect(r.exitCode, r.stdout + r.stderr).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('skill_resolver_setup_incomplete');
    expect(r.stdout + r.stderr).toContain('the send guard included, were not applied to ops.');
    expect(readState(b).agents.main.send_guard).toBe('ask');
    expect(readState(b).agents.ops).toBeUndefined();
  });

  test('GST-4004: doctor does not let a memory audience logged before OpenClaw\'s config last changed clear the owner warning', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const dir = join(gbrainHome(b), 'skill-index', 'logs');
    mkdirSync(dir, { recursive: true });
    const now = Date.now();
    const at = new Date(now - 3600_000).toISOString();
    const file = join(dir, 'openclaw-' + new Date(now).toISOString().slice(0, 10) + '.jsonl');
    writeFileSync(file, JSON.stringify({ at, plugin: String(OPENCLAW_SKILL_PLUGIN_CODE_VERSION), agent: 'main', outcome: 'no_match', session_class: 'owner', audience: 'host' }) + '\n');
    const cfg = join(b.state, 'openclaw.json');
    utimesSync(cfg, new Date(now - 7200_000), new Date(now - 7200_000));
    const doctor = async () => JSON.parse((await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: b.env })).stdout).checks.find((c: any) => c.name === 'skill_resolver');
    expect((await doctor()).status).toBe('ok');
    utimesSync(cfg, new Date(now - 60_000), new Date(now - 60_000));
    expect((await doctor()).details.code).toBe('skill_resolver_owner_unverified');
    writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), plugin: String(OPENCLAW_SKILL_PLUGIN_CODE_VERSION), agent: 'main', outcome: 'no_match', session_class: 'owner', audience: 'host' }) + '\n', { flag: 'a' });
    expect((await doctor()).status).toBe('ok');
  });

  test('a briefed first turn that times out is resolved on its retry, which carries the brief once', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--pins-route', 'first_turn']), 0);
    await pin(b, 'deploy-service');
    const st = readState(b);
    const real = join(gbrainHome(b), 'lib', st.library_sha256 + '.mjs');
    const slow = 'import * as real from ' + JSON.stringify('file://' + real) + ';\nlet n = 0;\nexport const GBRAIN_VERSION = real.GBRAIN_VERSION;\nexport async function resolveSkills(input, opts) { if (n++ === 0) await new Promise((r) => setTimeout(r, 2600)); return real.resolveSkills(input, opts); }\nexport const commitSessionAsync = real.commitSessionAsync;\nexport const buildSkillIndex = real.buildSkillIndex;\n';
    const sha = createHash('sha256').update(slow).digest('hex');
    writeFileSync(join(gbrainHome(b), 'lib', sha + '.mjs'), slow, { mode: 0o644 });
    st.library_sha256 = sha;
    writeFileSync(statePath(b), JSON.stringify(st));
    const ctx = { ...OWNER, sessionId: 'sess-t' };
    const out = drive(b, [
      ['turn', { text: 'triage the email inbox', run: 'r1', ctx }],
      ['sleep', { ms: 1000 }],
      ['turn', { text: 'triage the email inbox', run: 'r1', ctx }],
    ], undefined, { DRIVE_LOG_LINES: '2' });
    expect(out[0].appendContext).toContain('<pinned_skills>');
    expect(out[0].appendContext).not.toContain('<relevant_skills>');
    expect(out[2].appendContext).toContain('email-triage');
    expect((out[2].appendContext.match(/<pinned_skills>/g) ?? []).length).toBe(1);
    const lines = logLines(b);
    expect(lines.map((l) => l.code ?? l.outcome)).toEqual(['skill_resolve_timeout', 'suggested']);
  });

  test('the brief ledger compacts across gateway restarts: lines from earlier runs count toward the rewrite', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--pins-route', 'first_turn']), 0);
    await pin(b, 'deploy-service');
    const ledger = join(gbrainHome(b), 'openclaw-session-briefs.jsonl');
    writeFileSync(ledger, (JSON.stringify({ k: 'main\0old' }) + '\n').repeat(4999), { mode: 0o600 });
    const out = drive(b, [['turn', { text: 'sync the calendar', ctx: { ...OWNER, sessionId: 'sess-new' } }]], undefined, { DRIVE_LOG_LINES: '1' });
    expect(out[0].appendContext).toContain('<pinned_skills>');
    const keys = readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l).k);
    expect(keys).toEqual(['main\0old', 'main\0sess-new']);
  });

  test('pin add --line keeps the classes a pin already has; --class owner sets them back', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    await pin(b, 'calendar-sync', '--class', 'conversation');
    await pin(b, 'calendar-sync', '--line', 'When the calendar drifts');
    expect(readState(b).agents.main).toMatchObject({ pinned_ids: [], conversation_pinned_ids: ['calendar-sync'] });
    const list = await runCli(['skills', 'pin', 'list', '--catalog', 'openclaw-main', '--json'], { env: b.env });
    expect(JSON.parse(list.stdout).pins).toEqual([{ name: 'calendar-sync', line: 'When the calendar drifts', classes: ['conversation'] }]);
    await pin(b, 'calendar-sync', '--class', 'owner');
    expect(readState(b).agents.main).toMatchObject({ pinned_ids: ['calendar-sync'], conversation_pinned_ids: [] });
  });

  test('after a catalog rebuild, conversation pins are withheld until a refresh renders them again, so a pin later marked audience: owner never reaches a group; a failed refresh is retried', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    await pin(b, 'calendar-sync', '--class', 'conversation');
    await pin(b, 'email-triage', '--class', 'conversation');
    const group = { session: 'agent:main:telegram:group:-5', ctx: CONVERSATION('agent:main:telegram:group:-5') };
    const first = drive(b, [['turn', { text: 'deploy the service', ...group }]], undefined, { DRIVE_LOG_LINES: '1' });
    expect(first[0].appendSystemContext).toContain('"calendar-sync"');
    const dir = join(b.state, 'workspace', 'skills');
    writeFileSync(join(dir, 'calendar-sync', 'SKILL.md'), '---\nname: calendar-sync\ndescription: Use when you sync the calendar\naudience: owner\n---\nSteps.\n');
    expect((await runCli(['skills', 'index', 'build', '--catalog', 'openclaw-main', '--dir', dir, '--harness', 'openclaw'], { env: b.env })).exitCode).toBe(0);
    const bin = readFileSync(b.bin, 'utf8');
    writeFileSync(b.bin, '#!/bin/sh\nexit 1\n');
    const stale = drive(b, [
      ['turn', { text: 'deploy the service', ...group }],
      ['sleep', { ms: 1500 }],
      ['turn', { text: 'deploy the service now', ...group }],
    ], undefined, { GBRAIN_TEST_OPENCLAW_SKILL_REFRESH_MS: '1000', DRIVE_LOG_LINES: '5' });
    expect(JSON.stringify(stale[0] ?? {})).not.toContain('calendar-sync');
    expect(JSON.stringify(stale[2] ?? {})).not.toContain('calendar-sync');
    const lines = logLines(b).slice(1);
    expect(lines.filter((l) => l.pins_stale).length).toBe(2);
    expect(lines.filter((l) => l.outcome === 'refreshed').map((l) => l.code)).toEqual(['skill_resolver_refresh_failed', 'skill_resolver_refresh_failed']);
    writeFileSync(b.bin, bin);
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    expect(readState(b).agents.main.conversation_pinned_ids).toEqual(['email-triage']);
    const after = drive(b, [['turn', { text: 'deploy the service', ...group }]], undefined, { DRIVE_LOG_LINES: '6' });
    expect(after[0].appendSystemContext).toContain('"email-triage"');
    expect(after[0].appendSystemContext).not.toContain('calendar-sync');
    expect(logLines(b).at(-1).pins_stale).toBeUndefined();
  });

  test('a pinned skill OpenClaw hides from the agent is left out of the block and setup names it', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    await pin(b, 'email-triage');
    const f = join(b.root, 'list.json');
    writeFileSync(f, JSON.stringify({ workspaceDir: join(b.state, 'workspace'), skills: ['deploy-service', 'email-triage', 'calendar-sync'].map((name) => ({ name, modelVisible: name !== 'email-triage' })) }));
    const r = await setup(b, ['--skill-loading', 'resolve'], { SKILLS_LIST_JSON: f });
    expectExit(r, 0);
    expect(readState(b).agents.main).toMatchObject({ pinned_ids: [], pinned_block: '' });
    expect(r.resolver.notes.join('\n')).toContain('email-triage (skill_resolver_pin_withheld)');
  });

  test('a sandboxed agent (sandbox.mode) reads no host path: suggestions and pins lead with skills_read', async () => {
    const b = box();
    writeFileSync(join(b.state, 'openclaw.json'), JSON.stringify({ agents: { defaults: { sandbox: { mode: 'all' } } } }));
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    expect(readState(b).agents.main.path_reads).toBe('none');
    await pin(b, 'deploy-service');
    expect(readState(b).agents.main.pinned_block).toContain('To use one, load it with skills_read({name})');
    const out = drive(b, [['turn', { text: 'triage the email inbox', ctx: OWNER }]]);
    expect(out[0].appendContext).toContain('To use one, load it with skills_read({name})');
    expect(out[0].appendContext).not.toContain('read the SKILL.md at its path');
  });

  test('a non-main agent kept to its workspace with no workspace entry reads only OpenClaw\'s default workspace for it, never any path', async () => {
    const b = box();
    writeFileSync(join(b.state, 'openclaw.json'), JSON.stringify({ agents: { list: [{ id: 'main', workspace: join(b.state, 'workspace') }, { id: 'ops' }] }, tools: { fs: { workspaceOnly: true } } }));
    await withEnv({ OPENCLAW_STATE_DIR: b.state, OPENCLAW_CONFIG_PATH: undefined, HOME: b.home }, () => {
      expect(openclawAgentPolicy('ops')).toMatchObject({ path_reads: 'workspace', workspace: join(b.state, 'workspace-ops') });
    });
  });

  test('after the worker rebuilds a catalog the plugin refreshes the state, so a skill OpenClaw now hides stops being suggested', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    expect(readState(b).agents.main.exclude_ids).toEqual([]);
    const f = join(b.root, 'list.json');
    writeFileSync(f, JSON.stringify({ workspaceDir: join(b.state, 'workspace'), skills: ['deploy-service', 'email-triage', 'calendar-sync'].map((name) => ({ name, modelVisible: name !== 'calendar-sync' })) }));
    const env = { OPENCLAW_STATE_DIR: b.state, OPENCLAW_CALLS: b.calls, SKILLS_LIST_JSON: f, GBRAIN_HOME: b.home };
    drive(b, [['changed', {}], ['sleep', { ms: 200 }]], undefined, { ...env, DRIVE_LOG_LINES: '2' });
    const lines = logLines(b);
    expect(lines.map((l) => l.outcome)).toEqual(['rebuilt', 'refreshed']);
    expect(lines[1].code).toBeNull();
    expect(readState(b).agents.main.exclude_ids).toEqual(['calendar-sync']);
  });

  test('a second rebuild inside the refresh cooldown is not dropped: one trailing refresh runs after it', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const cooldownMs = 10_000;
    const env = { OPENCLAW_STATE_DIR: b.state, OPENCLAW_CALLS: b.calls, GBRAIN_HOME: b.home, GBRAIN_TEST_OPENCLAW_SKILL_REFRESH_MS: String(cooldownMs), GBRAIN_TEST_OPENCLAW_SKILL_REBUILD_MS: '1' };
    // The second rebuild waits for the first refresh to finish (its log line), not for a fixed sleep a slow refresh outlasts.
    drive(b, [['changed', {}], ['logs', { lines: 2 }], ['changed', {}]], undefined, { ...env, DRIVE_LOG_LINES: '4' });
    const lines = logLines(b);
    expect(lines.map((l) => l.outcome)).toEqual(['rebuilt', 'refreshed', 'rebuilt', 'refreshed']);
    const at = lines.map((l) => Date.parse(l.at));
    // The second rebuild landed inside the cooldown the first refresh started, and its refresh waited for the cooldown to end.
    expect(at[2]! - at[0]!).toBeLessThan(cooldownMs);
    expect(at[3]! - at[0]!).toBeGreaterThanOrEqual(cooldownMs);
  });

  test('a shared main session: after an owner turn, another person\'s turn sends a replacing system context that withdraws the owner\'s rule, pins and brief and carries none of them; the owner\'s next turn gets them back (GST-4030)', async () => {
    const b = box();
    ownerSkill(b);
    const rule = 'Ask before you send, spend, delete or publish.';
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--owner-sender', 'owner-sender-1', '--operator-rule', rule]), 0);
    await pin(b, 'deploy-service');
    await pin(b, 'email-triage', '--brief');
    const turn = (sender: string, text: string) => ['turn', { text, sender, session: 'agent:main:main', ctx: { sessionId: 'sess-shared' } }];
    const out = drive(b, [turn('owner-sender-1', 'review the private household ledger'), turn('guest-sender-2', 'what is on the agenda today'), turn('owner-sender-1', 'triage the email inbox for the ledger')], undefined, { DRIVE_LOG_LINES: '3' });
    expect(out[0].appendSystemContext).toContain('<operator_rule>');
    expect(out[0].appendSystemContext).toContain('"deploy-service"');
    expect(out[0].appendContext).toContain('<session_brief>');
    expect(out[1]).not.toBeNull();
    expect(out[1].appendSystemContext).toBe(WITHDRAWN);
    for (const leak of ['operator_rule>', rule, 'pinned_skills>', 'deploy-service', 'session_brief>', 'email-triage', 'private-ledger']) {
      expect(out[1].appendSystemContext.replace(WITHDRAWN, '')).not.toContain(leak);
      expect(out[1]?.appendContext ?? '').not.toContain(leak);
    }
    expect(out[2].appendSystemContext).toBe(out[0].appendSystemContext);
    expect(out[2].appendSystemContext).not.toContain('owner_context_withdrawn');
    expect(out[2].appendContext).toContain('<session_brief>');
    expect(out[2].appendContext).toContain('email-triage');
    expect(logLines(b).map((l) => [l.session_class, l.outcome, !!l.withdrawn, !!l.brief])).toEqual([['owner', 'suggested', false, true], ['direct', 'skipped_sender', true, false], ['owner', 'suggested', false, true]]);
  });

  test('the withdrawal goes ahead of a conversation\'s own rule and pins, only while live, and never on the owner\'s own silent turns (heartbeat, cron, relay)', async () => {
    const b = box();
    const talkRule = 'Ask the owner before you share anything private.';
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--require-owner-sender', '--operator-rule', 'Ask first.', '--conversation-operator-rule', talkRule]), 0);
    await pin(b, 'calendar-sync', '--class', 'conversation');
    const out = drive(b, [
      ['turn', { text: 'sync the calendar', session: 'agent:main:main' }],
      ['turn', { text: 'sync the calendar', session: 'agent:main:main', ctx: { trigger: 'heartbeat' } }],
      ['turn', { text: 'sync the calendar', session: 'agent:main:relay-alice-example' }],
    ], undefined, { DRIVE_LOG_LINES: '3' });
    expect(out[0].appendSystemContext.startsWith(WITHDRAWN + '\n\n<operator_rule>\n' + talkRule + '\n</operator_rule>\n\n<pinned_skills>')).toBe(true);
    expect(out[0].appendSystemContext).toContain('"calendar-sync"');
    expect(out[1]).toBeNull();
    expect(out[2]).toBeNull();
    expectExit(await setup(b, ['--skill-loading', 'shadow']), 0);
    expect(drive(b, [['turn', { text: 'sync the calendar', session: 'agent:main:main' }]], undefined, { DRIVE_LOG_LINES: '4' })[0]).toBeNull();
  });

  test('--owner-skill keeps a host-local copy with no audience: owner front matter out of conversations by name, adds across runs, shows in the output and the state, and --no-owner-skill removes it (GST-4030)', async () => {
    const b = box();
    const first = await setup(b, ['--skill-loading', 'resolve', '--owner-skill', 'email-triage', '--owner-skill', 'not-installed-yet']);
    expectExit(first, 0);
    expect(first.resolver.agents[0].owner_skills).toEqual(['email-triage', 'not-installed-yet']);
    expect(first.resolver.notes.join('\n')).toContain('owner-only skill name(s) not in openclaw-main, kept so they stay owner-only once installed: not-installed-yet');
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--owner-skill', 'calendar-sync', '--no-owner-skill', 'not-installed-yet']), 0);
    expect(readState(b).agents.main.owner_skill_ids).toEqual(['calendar-sync', 'email-triage']);
    expect(readFileSync(join(b.state, 'workspace', 'skills', 'email-triage', 'SKILL.md'), 'utf8')).not.toContain('audience');
    await pin(b, 'email-triage', '--class', 'owner,conversation');
    expect(readState(b).agents.main.pinned_ids).toEqual(['email-triage']);
    expect(readState(b).agents.main.conversation_pinned_ids).toEqual([]);
    const group = 'agent:main:telegram:group:-7';
    const text = 'triage the email inbox';
    const out = drive(b, [
      ['turn', { text, ctx: OWNER }],
      ['turn', { text, session: group, ctx: CONVERSATION(group) }],
    ], undefined, { DRIVE_LOG_LINES: '2' });
    expect(out[0].appendSystemContext).toContain('"email-triage"');
    expect(JSON.stringify(out[1] ?? {})).not.toContain('email-triage');
    expect(logLines(b)[1]).toMatchObject({ session_class: 'group' });
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--no-owner-skill', 'email-triage']), 0);
    expect(readState(b).agents.main.owner_skill_ids).toEqual(['calendar-sync']);
    expect(readState(b).agents.main.conversation_pinned_ids).toEqual(['email-triage']);
    const after = drive(b, [['turn', { text, session: group + '0', ctx: CONVERSATION(group + '0') }]], undefined, { DRIVE_LOG_LINES: '3' });
    expect(after[0].appendSystemContext).toContain('"email-triage"');
    for (const bad of [['--owner-skill', 'bad<name>'], ['--owner-skill', ''], ['--owner-skill', 'x', '--no-owner-skill', 'x']]) expect((await setup(b, ['--skill-loading', 'resolve', ...bad])).exitCode).toBe(2);
    expect((await runCli(['setup', 'codex', '--instructions-only', '--owner-skill', 'email-triage'], { env: b.env })).exitCode).toBe(2);
    expect(readState(b).agents.main.owner_skill_ids).toEqual(['calendar-sync']);
  });

  test('--owner-skill by bare name also keeps a plugin-namespaced copy (acme-tools:ledger-review) out of conversations, in suggestions and pins, when OpenClaw lists no skills (GST-4030)', async () => {
    const b = box();
    const plugin = join(b.state, 'workspace', 'skills', 'acme-tools');
    skill(plugin, 'ledger-review', 'Use when you review the household ledger');
    mkdirSync(join(plugin, '.claude-plugin'), { recursive: true });
    writeFileSync(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'acme-tools' }));
    const r = await setup(b, ['--skill-loading', 'resolve', '--owner-skill', 'ledger-review']);
    expectExit(r, 0);
    expect(r.resolver.notes.join('\n')).not.toContain('owner-only skill name(s) not in');
    await pin(b, 'acme-tools:ledger-review', '--class', 'owner,conversation');
    expect(readState(b).agents.main.pinned_ids).toEqual(['acme-tools:ledger-review']);
    expect(readState(b).agents.main.conversation_pinned_ids).toEqual([]);
    const group = 'agent:main:telegram:group:-9';
    const text = 'review the household ledger';
    const out = drive(b, [
      ['turn', { text, ctx: OWNER }],
      ['turn', { text, session: group, ctx: CONVERSATION(group) }],
    ], undefined, { DRIVE_LOG_LINES: '2' });
    expect(JSON.stringify(out[0])).toContain('acme-tools:ledger-review');
    expect(JSON.stringify(out[1] ?? {})).not.toContain('ledger-review');
  });

  test('--owner-skill keeps a suggested skill out of conversations by name: a conversation turn never gets it, the owner still does', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--owner-skill', 'email-triage']), 0);
    const group = 'agent:main:telegram:group:-8';
    const text = 'triage the email inbox';
    const out = drive(b, [
      ['turn', { text, ctx: OWNER }],
      ['turn', { text, session: group, ctx: CONVERSATION(group) }],
    ], undefined, { DRIVE_LOG_LINES: '2' });
    expect(out[0].appendContext).toContain('email-triage');
    expect(out[1]?.appendContext ?? '').not.toContain('email-triage');
    expect(logLines(b).map((l) => l.suggested ?? [])).toEqual([['email-triage'], []]);
  });
});
